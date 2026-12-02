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
  exitDaysAfter: z.number().int().nonnegative(),
  stopPct: z.number().positive().max(50),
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
    minUnlockPctOfSupply: z.array(pct).min(1),
    entryDaysBefore: z.array(z.number().int().positive()).min(1),
    exitDaysAfter: z.array(z.number().int().nonnegative()).min(1),
    stopPct: z.array(z.number().positive()).min(1),
    categories: z.array(z.array(category).min(1)).min(1),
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
  rebalanceMinUsd: pct,
  emergencyStopPct: z.number().positive().max(90),
  btcFilter: z.boolean(),
  btcFilterSma: z.number().int().positive(),
  breakoutSource: z.enum(['close', 'highlow']),
  costs: z.object({ feePct: pct, slippagePct: pct }),
  grid: z.object({
    windows: z.array(z.array(z.number().int().min(2)).min(1)).min(1),
    riskPerAtrPct: z.array(z.number().positive()).min(1),
    maxPerCoinPct: z.array(z.number().positive()).min(1),
    btcFilter: z.array(z.boolean()).min(1),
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
  const p = cfg.periods.unlock;
  if (p.trainFraction + p.validationFraction >= 1) {
    throw new Error('config.yaml: trainFraction + validationFraction має бути < 1 (решта — holdout)');
  }
  return cfg;
}

export function loadConfig(path = 'config.yaml'): Config {
  return parseConfig(parse(readFileSync(path, 'utf8')));
}
