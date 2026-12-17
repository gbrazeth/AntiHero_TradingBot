import { z } from 'zod';
import 'dotenv/config';

const envSchema = z.object({
    // Server
    PORT: z.coerce.number().default(3000),
    NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),

    // Auth
    WEBHOOK_TOKEN: z.string().min(1, 'WEBHOOK_TOKEN is required'),

    // Database
    DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),

    // Exchange (BloFin / Legacy Binance)
    BLOFIN_API_KEY: z.string().default(''),
    BLOFIN_API_SECRET: z.string().default(''),
    BLOFIN_API_SEC: z.string().default(''),
    BLOFIN_PASSPHRASE: z.string().default(''),
    BLOFIN_BASE_URL: z.string().url().default('https://openapi.blofin.com'),
    BINANCE_API_KEY: z.string().default(''),
    BINANCE_API_SECRET: z.string().default(''),
    BINANCE_BASE_URL: z.string().default('https://fapi.binance.com'),
    MOCK_EXCHANGE: z
        .string()
        .default('false')
        .transform((val) => val === 'true' || val === '1'),

    // Telegram
    TELEGRAM_BOT_TOKEN: z.string().default(''),
    TELEGRAM_CHAT_ID: z.string().default(''),
    TELEGRAM_CHAT_ID_2: z.string().default(''),

    // Native Strategy Scanner (replaces TradingView Webhooks)
    NATIVE_SCANNER_ENABLED: z
        .string()
        .default('true')
        .transform((val) => val === 'true' || val === '1'),
    SCANNER_CONFIRM_CLOSE: z
        .string()
        .default('true')
        .transform((val) => val === 'true' || val === '1'),
    SCANNER_SYMBOL: z.string().default('ETHUSDT'),
    SCANNER_TIMEFRAME: z.string().default('1H'),

    // Trading Parameters (Setup Pedro v4.2)
    SL_ROI: z.coerce.number().default(0.10),             // -10% ROI SL (0.5% price move at 20x)
    SL_PCT: z.coerce.number().default(0.005),            // Legacy fallback
    SL_COOLDOWN_HOURS: z.coerce.number().default(4),     // 4h cooldown after full SL hit
    DAILY_MAX_LOSS_USDT: z.coerce.number().default(20),  // Kill switch after -$20 daily loss (2 stops)
    WMA_FILTER_PCT: z.coerce.number().default(0.02),     // 2% distance filter
    DAILY_DD_LIMIT: z.coerce.number().default(0.04),     // Legacy ratio (superseded by DAILY_MAX_LOSS_USDT)
    CAP_EXPOSURE_PCT: z.coerce.number().default(0.10),
    QTY_MODE: z.enum(['fixed_usdt']).default('fixed_usdt'),
    QTY_VALUE_USDT: z.coerce.number().default(50),
    LEVERAGE: z.coerce.number().default(20),

    // Take Profit Levels v4.2 (ROI fractions)
    TP1_ROI: z.coerce.number().default(0.15),   // +15% ROI -> SL +3%
    TP2_ROI: z.coerce.number().default(0.35),   // +35% ROI -> SL +10%
    TP3_ROI: z.coerce.number().default(0.60),   // +60% ROI -> SL +25%
    TP4_ROI: z.coerce.number().default(1.00),   // +100% ROI -> SL +50%
    TP5_ROI: z.coerce.number().default(2.00),   // +200% ROI -> SL +100%
    TP6_ROI: z.coerce.number().default(3.00),   // +300% ROI -> Full close

    // Take Profit Slice Percentages v4.2 (of original position)
    TP1_SLICE: z.coerce.number().default(0.30),  // 30%
    TP2_SLICE: z.coerce.number().default(0.20),  // 20%
    TP3_SLICE: z.coerce.number().default(0.15),  // 15%
    TP4_SLICE: z.coerce.number().default(0.15),  // 15%
    TP5_SLICE: z.coerce.number().default(0.10),  // 10%
    TP6_SLICE: z.coerce.number().default(0.10),  // 10% (closes remaining)
});

export type Env = z.infer<typeof envSchema>;

function loadEnv(): Env {
    const parsed = envSchema.safeParse(process.env);

    if (!parsed.success) {
        const errors = parsed.error.flatten().fieldErrors;
        const message = Object.entries(errors)
            .map(([key, msgs]) => `  ${key}: ${(msgs ?? []).join(', ')}`)
            .join('\n');

        throw new Error(`❌ Invalid environment variables:\n${message}`);
    }

    return parsed.data;
}

export const env = loadEnv();
