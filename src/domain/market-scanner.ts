import type { FastifyBaseLogger } from 'fastify';
import { BloFinAdapter } from '../infra/blofin-adapter.js';
import { env } from '../config/env.js';
import { prisma } from '../infra/prisma.js';
import { createIdempotencyHash } from '../utils/hash.js';
import type { WebhookPayload } from '../webhook/webhook.schema.js';

export interface ScannerSnapshot {
    enabled: boolean;
    strategyVersion: string;
    confirmBarClose: boolean;
    slRoiPct: number;
    cooldownHours: number;
    dailyMaxLossUsdt: number;
    symbol: string;
    timeframe: string;
    lastCheckAt: string | null;
    currentBarTimestamp: string | null;
    closePrice: number | null;
    sma9: number | null;
    wma250: number | null;
    prevSma9: number | null;
    prevWma250: number | null;
    trend: 'BULLISH (SMA9 > WMA250)' | 'BEARISH (SMA9 < WMA250)' | 'NEUTRAL';
    distanceFromWmaPct: number | null;
    wmaFilterLimitPct: number;
    lastTriggeredBar: string | null;
    lastTriggeredEvent: string | null;
}

/**
 * MarketScanner — Built-in TradingView Replacement Engine (Setup Pedro v4.2)
 *
 * Polls BloFin 1H candles every 15 seconds and evaluates confirmed (closed) bars:
 *  - SMA(9)
 *  - WMA(250)
 *  - Crossover (SMA9 crosses above WMA250 -> SMA_ENTRY_LONG)
 *  - Crossunder (SMA9 crosses below WMA250 -> SMA_ENTRY_SHORT)
 *
 * Only triggers on confirmed closed 1H candles (when SCANNER_CONFIRM_CLOSE=true)
 * to eliminate mid-bar false crossovers in sideways markets.
 */
export class MarketScanner {
    private lastSnapshot: ScannerSnapshot = {
        enabled: env.NATIVE_SCANNER_ENABLED,
        strategyVersion: 'v4.2',
        confirmBarClose: env.SCANNER_CONFIRM_CLOSE,
        slRoiPct: env.SL_ROI * 100,
        cooldownHours: env.SL_COOLDOWN_HOURS,
        dailyMaxLossUsdt: env.DAILY_MAX_LOSS_USDT,
        symbol: env.SCANNER_SYMBOL,
        timeframe: env.SCANNER_TIMEFRAME,
        lastCheckAt: null,
        currentBarTimestamp: null,
        closePrice: null,
        sma9: null,
        wma250: null,
        prevSma9: null,
        prevWma250: null,
        trend: 'NEUTRAL',
        distanceFromWmaPct: null,
        wmaFilterLimitPct: env.WMA_FILTER_PCT * 100,
        lastTriggeredBar: null,
        lastTriggeredEvent: null,
    };

    constructor(
        private readonly logger: FastifyBaseLogger,
        private readonly exchange: BloFinAdapter,
        private readonly onSignal: (payload: WebhookPayload, signalId: number) => Promise<void>
    ) {}

    public getSnapshot(): ScannerSnapshot {
        return this.lastSnapshot;
    }

    /**
     * Evaluates the latest 300 1H candles from BloFin and triggers a signal if a confirmed crossover occurs.
     */
    public async scanOnce(): Promise<ScannerSnapshot> {
        if (!env.NATIVE_SCANNER_ENABLED) {
            return this.lastSnapshot;
        }

        const symbol = env.SCANNER_SYMBOL;
        const bar = env.SCANNER_TIMEFRAME;
        const allCandles = await this.exchange.getCandles(symbol, bar, 300);

        // Live market price from the newest bar (even if still forming)
        const livePrice = allCandles[allCandles.length - 1]?.close ?? null;

        // Setup v4.2: evaluate ONLY confirmed (closed) 1H candles when SCANNER_CONFIRM_CLOSE is true
        const evalCandles = env.SCANNER_CONFIRM_CLOSE
            ? allCandles.filter((c) => c.confirm)
            : allCandles;

        if (evalCandles.length < 252) {
            this.logger.warn({ count: evalCandles.length }, 'Not enough confirmed candles to compute WMA(250)');
            return this.lastSnapshot;
        }

        const closes = evalCandles.map((c) => c.close);
        const currIdx = closes.length - 1;
        const prevIdx = closes.length - 2;

        const currBar = evalCandles[currIdx]!;
        const currBarIso = new Date(currBar.timestamp).toISOString();

        const sma9 = this.computeSma(closes, 9, currIdx);
        const wma250 = this.computeWma(closes, 250, currIdx);

        const prevSma9 = this.computeSma(closes, 9, prevIdx);
        const prevWma250 = this.computeWma(closes, 250, prevIdx);

        const barClosePrice = currBar.close;
        const executionPrice = livePrice ?? barClosePrice;
        const distPct = ((barClosePrice - wma250) / wma250) * 100;

        this.lastSnapshot = {
            enabled: env.NATIVE_SCANNER_ENABLED,
            strategyVersion: 'v4.2',
            confirmBarClose: env.SCANNER_CONFIRM_CLOSE,
            slRoiPct: env.SL_ROI * 100,
            cooldownHours: env.SL_COOLDOWN_HOURS,
            dailyMaxLossUsdt: env.DAILY_MAX_LOSS_USDT,
            symbol,
            timeframe: bar,
            lastCheckAt: new Date().toISOString(),
            currentBarTimestamp: currBarIso,
            closePrice: executionPrice,
            sma9: parseFloat(sma9.toFixed(2)),
            wma250: parseFloat(wma250.toFixed(2)),
            prevSma9: parseFloat(prevSma9.toFixed(2)),
            prevWma250: parseFloat(prevWma250.toFixed(2)),
            trend: sma9 > wma250 ? 'BULLISH (SMA9 > WMA250)' : sma9 < wma250 ? 'BEARISH (SMA9 < WMA250)' : 'NEUTRAL',
            distanceFromWmaPct: parseFloat(distPct.toFixed(2)),
            wmaFilterLimitPct: env.WMA_FILTER_PCT * 100,
            lastTriggeredBar: this.lastSnapshot.lastTriggeredBar,
            lastTriggeredEvent: this.lastSnapshot.lastTriggeredEvent,
        };

        // Pine Script ta.crossover(sma_9, wma_250): prevSma9 <= prevWma250 && sma9 > wma250
        const crossUp = prevSma9 <= prevWma250 && sma9 > wma250;
        // Pine Script ta.crossunder(sma_9, wma_250): prevSma9 >= prevWma250 && sma9 < wma250
        const crossDown = prevSma9 >= prevWma250 && sma9 < wma250;

        if (!crossUp && !crossDown) {
            return this.lastSnapshot;
        }

        // Staleness guard: for confirmed 1H candles, only execute within 30 min after bar close
        // (bar.timestamp is candle open time, so bar closes at timestamp + 60m -> max age 90m)
        if (env.SCANNER_CONFIRM_CLOSE && Date.now() - currBar.timestamp > 90 * 60 * 1000) {
            this.logger.info(
                { bar: currBarIso },
                'Confirmed crossover bar is stale (>30m after close) — skipping'
            );
            return this.lastSnapshot;
        }

        const event = crossUp ? 'SMA_ENTRY_LONG' : 'SMA_ENTRY_SHORT';

        // Check WMA 2% filter (same rule as Pine Script & RiskManager)
        const wmaThreshold = env.WMA_FILTER_PCT;
        const isWmaOkLong = barClosePrice <= wma250 * (1 + wmaThreshold);
        const isWmaOkShort = barClosePrice >= wma250 * (1 - wmaThreshold);

        if ((crossUp && !isWmaOkLong) || (crossDown && !isWmaOkShort)) {
            this.logger.info(
                { event, barClosePrice, wma250, distPct: distPct.toFixed(2) },
                'Native Scanner detected confirmed SMA9xWMA250 crossover, but blocked by WMA distance filter'
            );
            return this.lastSnapshot;
        }

        // Enforce once_per_bar idempotency using the closed candle's opening timestamp
        const hash = createIdempotencyHash(symbol, event, currBarIso);
        const existing = await prisma.signal.findUnique({
            where: { idempotencyHash: hash },
        });

        if (existing) {
            return this.lastSnapshot;
        }

        const payload: WebhookPayload = {
            strategy_id: 'PEDRO_NATIVE_V42',
            exchange: 'BLOFIN',
            symbol,
            timeframe: '60',
            price: executionPrice,
            timestamp: currBarIso,
            bar_close: env.SCANNER_CONFIRM_CLOSE,
            event,
            wma_250: parseFloat(wma250.toFixed(2)),
        };

        const signal = await prisma.signal.create({
            data: {
                strategyId: payload.strategy_id,
                exchange: payload.exchange,
                symbol: payload.symbol,
                timeframe: payload.timeframe,
                price: payload.price,
                signalTimestamp: payload.timestamp,
                barClose: env.SCANNER_CONFIRM_CLOSE,
                event: payload.event,
                idempotencyHash: hash,
            },
        });

        this.lastSnapshot.lastTriggeredBar = currBarIso;
        this.lastSnapshot.lastTriggeredEvent = event;

        this.logger.info(
            { signalId: signal.id, event, executionPrice, sma9, wma250, bar: currBarIso, barClose: env.SCANNER_CONFIRM_CLOSE },
            '🚀 Native MarketScanner (v4.2) triggered confirmed 1H SMA9 x WMA250 signal!'
        );

        try {
            await this.onSignal(payload, signal.id);
        } catch (err) {
            // Delete failed signal record so the scanner can retry once transient/API issue is resolved
            await prisma.signal.delete({ where: { id: signal.id } }).catch(() => {});
            throw err;
        }
        return this.lastSnapshot;
    }

    private computeSma(values: number[], length: number, endIndex: number): number {
        let sum = 0;
        for (let i = 0; i < length; i++) {
            sum += values[endIndex - i]!;
        }
        return sum / length;
    }

    private computeWma(values: number[], length: number, endIndex: number): number {
        let norm = 0;
        let sum = 0;
        for (let i = 0; i < length; i++) {
            const weight = length - i;
            norm += weight;
            sum += values[endIndex - i]! * weight;
        }
        return sum / norm;
    }
}
