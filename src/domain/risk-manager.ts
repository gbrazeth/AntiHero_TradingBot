import type { FastifyBaseLogger } from 'fastify';
import { prisma } from '../infra/prisma.js';
import { env } from '../config/env.js';

export interface RiskParams {
    symbol: string;
    side: 'LONG' | 'SHORT';
    entryPrice: number;
    wma250?: number;
}

export interface RiskResult {
    allowed: boolean;
    reason?: string;
    qty: number;
    slPrice: number;
}

/**
 * RiskManager — Domain layer (Setup Pedro v4.2)
 *
 * Responsibilities:
 *  - Daily max loss kill switch (DAILY_MAX_LOSS_USDT, updated on every close/TP)
 *  - 4-hour post-Stop-Loss cooldown (SL_COOLDOWN_HOURS)
 *  - WMA 250 filter (2% distance check)
 *  - Position size calculation (fixed_usdt mode)
 *  - Stop loss price calculation (-10% ROI via SL_ROI / LEVERAGE)
 */
export class RiskManager {
    constructor(private readonly logger: FastifyBaseLogger) { }

    /**
     * Evaluates whether a new trade is allowed and returns sizing + SL.
     */
    async checkEntry(params: RiskParams): Promise<RiskResult> {
        // 1. Kill switch — check daily realized loss in USDT
        const today = this.todayStr();
        const dailyPnl = await prisma.dailyPnl.findUnique({ where: { date: today } });

        if (dailyPnl?.isKillSwitchActive) {
            this.logger.warn({ date: today, realizedPnl: dailyPnl.realizedPnl }, 'Kill switch active — entry blocked');
            return { allowed: false, reason: `Kill switch active for today (PnL: $${dailyPnl.realizedPnl.toFixed(2)})`, qty: 0, slPrice: 0 };
        }

        if (dailyPnl && dailyPnl.realizedPnl <= -env.DAILY_MAX_LOSS_USDT) {
            this.logger.warn(
                { realizedPnl: dailyPnl.realizedPnl, limit: env.DAILY_MAX_LOSS_USDT },
                'Daily max loss limit hit — activating kill switch'
            );
            await prisma.dailyPnl.update({
                where: { date: today },
                data: { isKillSwitchActive: true },
            });
            return {
                allowed: false,
                reason: `Daily max loss reached ($${dailyPnl.realizedPnl.toFixed(2)} <= -$${env.DAILY_MAX_LOSS_USDT})`,
                qty: 0,
                slPrice: 0,
            };
        }

        // 2. Post-Stop-Loss Cooldown check (default 4 hours)
        if (env.SL_COOLDOWN_HOURS > 0) {
            const cooldownMs = env.SL_COOLDOWN_HOURS * 60 * 60 * 1000;
            const cooldownSince = new Date(Date.now() - cooldownMs);

            const recentSlHit = await prisma.tradeLog.findFirst({
                where: {
                    symbol: params.symbol,
                    event: 'CLOSED',
                    roiPct: { lte: -5 }, // Real SL hit (ignores BE / +3% profit stops)
                    createdAt: { gte: cooldownSince },
                },
                orderBy: { createdAt: 'desc' },
            });

            if (recentSlHit) {
                const elapsedMin = Math.round((Date.now() - recentSlHit.createdAt.getTime()) / 60000);
                const remainingMin = Math.max(1, env.SL_COOLDOWN_HOURS * 60 - elapsedMin);
                this.logger.warn(
                    { symbol: params.symbol, lastSlAt: recentSlHit.createdAt, remainingMin },
                    'Post-SL cooldown active — entry blocked'
                );
                return {
                    allowed: false,
                    reason: `Post-SL cooldown active (${remainingMin} min remaining of ${env.SL_COOLDOWN_HOURS}h)`,
                    qty: 0,
                    slPrice: 0,
                };
            }
        }

        // 3. WMA 250 Filter Check (Dynamic WMA_FILTER_PCT, e.g. 2%)
        if (params.wma250) {
            const wmaPct = env.WMA_FILTER_PCT;
            if (params.side === 'LONG' && params.entryPrice > params.wma250 * (1 + wmaPct)) {
                this.logger.info(
                    { entryPrice: params.entryPrice, wma250: params.wma250, pct: wmaPct },
                    `LONG entry blocked by WMA(250) filter: price is >${wmaPct * 100}% above WMA(250)`,
                );
                return {
                    allowed: false,
                    reason: `LONG blocked: entry price (${params.entryPrice}) > ${wmaPct * 100}% above WMA250 (${params.wma250})`,
                    qty: 0,
                    slPrice: 0,
                };
            } else if (params.side === 'SHORT' && params.entryPrice < params.wma250 * (1 - wmaPct)) {
                this.logger.info(
                    { entryPrice: params.entryPrice, wma250: params.wma250, pct: wmaPct },
                    `SHORT entry blocked by WMA(250) filter: price is >${wmaPct * 100}% below WMA(250)`,
                );
                return {
                    allowed: false,
                    reason: `SHORT blocked: entry price (${params.entryPrice}) > ${wmaPct * 100}% below WMA250 (${params.wma250})`,
                    qty: 0,
                    slPrice: 0,
                };
            }
        }

        // 4. Calculate qty & SL (-10% ROI)
        const qty = this.calcQty(env.QTY_VALUE_USDT, params.entryPrice);
        const slPrice = this.calcSl(params.side, params.entryPrice);

        this.logger.info(
            { symbol: params.symbol, side: params.side, qty, slPrice, slRoiPct: env.SL_ROI * 100 },
            'Risk check passed — entry allowed',
        );

        return { allowed: true, qty, slPrice };
    }

    /**
     * Records realized PnL (in USDT) into today's DailyPnl row and activates the
     * Kill Switch immediately if the daily max loss limit is breached.
     *
     * @returns true if this update newly triggered the Kill Switch
     */
    async recordDailyPnl(pnlDeltaUsdt: number): Promise<{ killSwitchTriggered: boolean; dailyRealizedPnl: number }> {
        const today = this.todayStr();
        const current = await prisma.dailyPnl.upsert({
            where: { date: today },
            update: { realizedPnl: { increment: pnlDeltaUsdt } },
            create: { date: today, realizedPnl: pnlDeltaUsdt },
        });

        const shouldActivate = !current.isKillSwitchActive && current.realizedPnl <= -env.DAILY_MAX_LOSS_USDT;
        if (shouldActivate) {
            await prisma.dailyPnl.update({
                where: { date: today },
                data: { isKillSwitchActive: true },
            });
            this.logger.warn(
                { date: today, dailyRealizedPnl: current.realizedPnl, limit: env.DAILY_MAX_LOSS_USDT },
                '🚨 Daily max loss limit breached — Kill Switch ACTIVATED for today'
            );
        }

        return {
            killSwitchTriggered: shouldActivate,
            dailyRealizedPnl: current.realizedPnl,
        };
    }

    /**
     * Ensure today's DailyPnl row exists (upsert).
     */
    async ensureDailyPnlRow(): Promise<void> {
        const today = this.todayStr();
        await prisma.dailyPnl.upsert({
            where: { date: today },
            update: {},
            create: { date: today },
        });
    }

    // ── Private helpers ──────────────────────────────────────────────────

    /**
     * Qty in base asset for fixed-USDT mode.
     * e.g. 2000 USDT notional at 1600 ETH = 1.250 ETH
     */
    private calcQty(usdtAmount: number, price: number): number {
        return parseFloat((usdtAmount / price).toFixed(3));
    }

    /**
     * Stop-loss price based on SL_ROI and LEVERAGE (Setup v4.2: -10% ROI = 0.5% price move at 20x).
     * LONG SL = entry * (1 - slPricePct)
     * SHORT SL = entry * (1 + slPricePct)
     */
    private calcSl(side: 'LONG' | 'SHORT', entryPrice: number): number {
        const slPricePct = env.SL_ROI / (env.LEVERAGE || 20);
        const slDelta = entryPrice * slPricePct;
        return side === 'LONG'
            ? parseFloat((entryPrice - slDelta).toFixed(2))
            : parseFloat((entryPrice + slDelta).toFixed(2));
    }

    private todayStr(): string {
        return new Date().toISOString().slice(0, 10); // YYYY-MM-DD
    }
}
