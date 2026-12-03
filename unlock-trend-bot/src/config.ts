import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { z } from 'zod';

const category = z.enum(['team', 'investors', 'ecosystem']);
const pct = z.number().nonnegative();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const range = z.object({ from: date, to: date });

export const UnlockConfigSchema = z.object({
  enabled: z.boolean(),
  capital: z.number().positive(),
  liveCapital: z.number().positive(),
  riskPerTradePct: z.number().positive().max(5),
  minUnlockPctOfSupply: pct,
  categories: z.array(category).min(1),
  entryDaysBefore: z.number().int().positive(),
  /** від'ємне значення = вихід ДО події */
  exitDaysAfter: z.number().int().min(-14).max(30),
  /** alt — стоп на ціні альта (як у ТЗ); spread — стоп за результатом пари + аварійний стоп на біржі */
  stopMode: z.enum(['alt', 'spread']),
  stopPct: z.number().positive().max(50),
  spreadStopPct: z.number().positive().max(50),
  emergencyStopPct: z.number().positive().max(50),
  /** вихід, якщо під час утримання шорт платить фандинг вище цього порогу за одну виплату, % */
  maxFundingDuringHoldPct: z.number().positive(),
  betaLookbackDays: z.number().int().min(10),
  minHistoryDays: z.number().int().nonnegative(),
  minAvgDailyQuoteVolume: z.number().nonnegative(),
  volumeLookbackDays: z.number().int().positive(),
  maxFundingAgainstShortPct: z.number(),
  maxConcurrent: z.number().int().positive(),
  leverage: z.number().min(1).max(2),
  hedgeSymbol: z.string(),
  hedgeRetries: z.number().int().min(1).max(10),
  costs: z.object({ feePct: pct, altSlippagePct: pct, btcSlippagePct: pct }),
  grid: z.object({
    minUnlockPctOfSupply: z.array(pct).min(1).optional(),
    entryDaysBefore: z.array(z.number().int().positive()).min(1).optional(),
    exitDaysAfter: z.array(z.number().int().min(-14)).min(1).optional(),
    stopPct: z.array(z.number().positive()).min(1).optional(),
    spreadStopPct: z.array(z.number().positive()).min(1).optional(),
    categories: z.array(z.array(category).min(1)).min(1).optional(),
  }),
});

export const TrendConfigSchema = z.object({
  enabled: z.boolean(),
  capital: z.number().positive(),
  liveCapital: z.number().positive(),
  windows: z.array(z.number().int().min(2)).min(1),
  riskPerAtrPct: z.number().positive(),
  maxPerCoinPct: z.number().positive().max(100),
  maxTotalPct: z.number().positive().max(100), // без плеча: не більше 100%
  atrDays: z.number().int().positive(),
  universeSize: z.number().int().positive(),
  universeLookbackDays: z.number().int().positive(),
  rebalanceMinChangePct: pct,
  /** мінімальна угода, % капіталу стратегії ($50 при $4 000 = 1,25%) */
  rebalanceMinPctOfCapital: pct,
  /** lowHalf — вихід нижче мінімуму N/2 днів (ТЗ); midTrail — трейлінг від середини каналу (як у SFI) */
  exitRule: z.enum(['lowHalf', 'midTrail']),
  emergencyStopPct: z.number().positive().max(90),
  btcFilter: z.boolean(),
  btcFilterSma: z.number().int().positive(),
  breakoutSource: z.enum(['close', 'highlow']),
  costs: z.object({ feePct: pct, slippagePct: pct }),
  grid: z.object({
    windows: z.array(z.array(z.number().int().min(2)).min(1)).min(1).optional(),
    riskPerAtrPct: z.array(z.number().positive()).min(1).optional(),
    maxPerCoinPct: z.array(z.number().positive()).min(1).optional(),
    btcFilter: z.array(z.boolean()).min(1).optional(),
    exitRule: z.array(z.enum(['lowHalf', 'midTrail'])).min(1).optional(),
  }),
});

export const ConfigSchema = z.object({
  mode: z.enum(['backtest', 'paper', 'testnet', 'live']),
  data: z.object({
    dir: z.string(),
    archiveBaseUrls: z.array(z.string().url()).min(1),
    startMonth: z.string().regex(/^\d{4}-\d{2}$/),
    quoteAsset: z.string(),
    excludeBases: z.array(z.string()),
  }),
  reports: z.object({ dir: z.string() }),
  strategies: z.object({ unlock: UnlockConfigSchema, trend: TrendConfigSchema }),
  periods: z.object({
    trend: z.object({ train: range, validation: range, holdout: range }),
    unlock: z.object({
      trainFraction: z.number().gt(0).lt(1),
      validationFraction: z.number().gt(0).lt(1),
    }),
  }),
  live: z.object({
    runMinutesAfterMidnight: z.number().int().min(1).max(120),
    priceMaxAgeSec: z.number().int().positive().max(60),
    pollSec: z.number().int().positive(),
  }),
});

export type Config = z.infer<typeof ConfigSchema>;
export type UnlockConfig = z.infer<typeof UnlockConfigSchema>;
export type TrendConfig = z.infer<typeof TrendConfigSchema>;
export type Category = z.infer<typeof category>;

export function parseConfig(raw: unknown): Config {
  const res = ConfigSchema.safeParse(raw);
  if (!res.success) {
    const msg = res.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`config.yaml невалідний:\n${msg}`);
  }
  const cfg = res.data;
  const u = cfg.strategies.unlock;
  if (u.leverage > 1 && !liquidationFits(u.leverage, u.stopMode === 'alt' ? u.stopPct : u.emergencyStopPct)) {
    throw new Error('config.yaml: при такому плечі ліквідація ближча за 2× біржовий стоп');
  }
  const p = cfg.periods.unlock;
  if (p.trainFraction + p.validationFraction >= 1) {
    throw new Error('config.yaml: trainFraction + validationFraction має бути < 1 (решта — holdout)');
  }
  return cfg;
}

/** ліквідація ізольованого шорту ≈ +(1/плече − 1%) має бути не ближче за 2× стоп */
function liquidationFits(leverage: number, stopPct: number): boolean {
  return (1 / leverage - 0.01) * 100 >= 2 * stopPct;
}

export function loadConfig(path = 'config.yaml'): Config {
  return parseConfig(parse(readFileSync(path, 'utf8')));
}
