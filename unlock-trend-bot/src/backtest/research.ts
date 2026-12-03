/**
 * Підбір параметрів: train → validation → holdout (один раз).
 * Періоди — лише за часом, ніколи випадково.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config.js';
import { ModelCache, type TrendParams } from '../strategies/trend.js';
import type { UnlockParams } from '../strategies/unlock.js';
import type { UnlockEvent } from '../types.js';
import { DAY_MS, dayStart, isoDay, parseDate } from '../util/time.js';
import { buyAndHold, simulateTrend, simulateUnlock, type BacktestResult } from './engine.js';
import type { TrendData, UnlockData } from './datasets.js';
import { auditTrend, auditUnlock } from './lookahead.js';
import {
  computeMetrics,
  maxDrawdown,
  netWithoutBestSymbol,
  netWithoutTopTrades,
  type Check,
} from './report.js';

export type Period = 'train' | 'validation' | 'holdout';
export interface Range {
  from: number;
  to: number;
}

// ---------------- періоди ----------------

export function trendRanges(cfg: Config): Record<Period, Range> {
  const p = cfg.periods.trend;
  const r = (x: { from: string; to: string }) => ({ from: parseDate(x.from), to: parseDate(x.to) });
  return { train: r(p.train), validation: r(p.validation), holdout: r(p.holdout) };
}

/** Для A ділимо ПОДІЇ за датою: перші 50% — train, наступні 25% — validation, решта — holdout. */
export function unlockRanges(events: UnlockEvent[], trainFrac: number, valFrac: number): Record<Period, Range> {
  const times = events.map((e) => e.time).sort((a, b) => a - b);
  if (times.length < 4) throw new Error('Замало подій у unlocks.csv для поділу на періоди');
  const i1 = Math.floor(times.length * trainFrac);
  const i2 = Math.floor(times.length * (trainFrac + valFrac));
  const t = (i: number) => times[i] as number;
  // межа між періодами — день події; дні входу рахуються від дня події
  const b1 = dayStart(t(i1));
  const b2 = dayStart(t(i2));
  return {
    train: { from: dayStart(t(0)) - 30 * DAY_MS, to: b1 - DAY_MS },
    validation: { from: b1, to: b2 - DAY_MS },
    holdout: { from: b2, to: dayStart(t(times.length - 1)) },
  };
}

/** Події, що належать періоду (за часом самої події). */
export function eventsIn(events: UnlockEvent[], r: Range): UnlockEvent[] {
  return events.filter((e) => dayStart(e.time) >= r.from && dayStart(e.time) <= r.to + DAY_MS - 1);
}

// ---------------- сітки ----------------

export type GridPoint = Record<string, unknown>;

export function cartesian(grid: Record<string, unknown[]>): GridPoint[] {
  let out: GridPoint[] = [{}];
  for (const [k, vals] of Object.entries(grid)) {
    const next: GridPoint[] = [];
    for (const o of out) for (const v of vals) next.push({ ...o, [k]: v });
    out = next;
  }
  return out;
}

const key = (v: unknown) => JSON.stringify(v);

/** Сусіди: відрізняються рівно одним параметром на один крок сітки. */
export function neighbors(point: GridPoint, grid: Record<string, unknown[]>): GridPoint[] {
  const out: GridPoint[] = [];
  for (const [k, vals] of Object.entries(grid)) {
    const i = vals.findIndex((v) => key(v) === key(point[k]));
    for (const j of [i - 1, i + 1]) {
      if (i < 0 || j < 0 || j >= vals.length) continue;
      out.push({ ...point, [k]: vals[j] });
    }
  }
  return out;
}

// ---------------- запуск однієї конфігурації ----------------

export function unlockParams(cfg: Config, point: GridPoint = {}): UnlockParams {
  const u = cfg.strategies.unlock;
  return { ...u, ...point } as UnlockParams;
}

export function trendParams(cfg: Config, point: GridPoint = {}) {
  const t = cfg.strategies.trend;
  return { ...t, ...point } as TrendParams & Pick<Config['strategies']['trend'], 'rebalanceMinChangePct' | 'rebalanceMinPctOfCapital' | 'emergencyStopPct'>;
}

export interface Variant {
  slippageMult?: number;
  entryDelayDays?: number;
  fillAt?: 'open' | 'close';
}

export function runUnlock(cfg: Config, data: UnlockData, r: Range, point: GridPoint = {}, v: Variant = {}): BacktestResult {
  const u = cfg.strategies.unlock;
  return simulateUnlock({
    events: eventsIn(data.events, r),
    market: data.market,
    params: unlockParams(cfg, point),
    costs: u.costs,
    capital: u.capital,
    from: r.from - 20 * DAY_MS, // щоб вхід за 14 днів до першої події теж потрапив
    to: r.to,
    opts: v,
  });
}

export function runTrend(cfg: Config, data: TrendData, r: Range, point: GridPoint = {}, v: Variant = {}, cache?: ModelCache): BacktestResult {
  const t = cfg.strategies.trend;
  return simulateTrend({
    spot: data.spot,
    btc: data.btc,
    params: trendParams(cfg, point),
    costs: t.costs,
    capital: t.capital,
    from: r.from,
    to: r.to,
    opts: v,
    cache,
  });
}

/** Порівнювана між періодами міра: A — середня угода, B — річна дохідність %. */
export function score(r: BacktestResult): number {
  const m = computeMetrics(r);
  if (r.strategy === 'unlock') return m.trades ? m.avgTrade : -Infinity;
  const years = Math.max((r.to - r.from) / (365 * DAY_MS), 1 / 12);
  return m.netPct / years;
}

// ---------------- підбір ----------------

export interface Selection {
  strategy: 'unlock' | 'trend';
  params: GridPoint;
  trainScore: number;
  validationScore: number;
  stable: boolean;
  table: Array<{ params: GridPoint; train: number; validation: number }>;
  createdAt: string;
}

export function gridOf(cfg: Config, strategy: 'unlock' | 'trend'): Record<string, unknown[]> {
  return strategy === 'unlock' ? { ...cfg.strategies.unlock.grid } : { ...cfg.strategies.trend.grid };
}

export function selectParams(
  strategy: 'unlock' | 'trend',
  grid: Record<string, unknown[]>,
  run: (p: GridPoint, period: 'train' | 'validation') => BacktestResult,
  onProgress?: (i: number, n: number) => void,
): Selection {
  const points = cartesian(grid);
  const table = points.map((p, i) => {
    onProgress?.(i + 1, points.length);
    return { params: p, train: score(run(p, 'train')), validation: score(run(p, 'validation')) };
  });
  const byKey = new Map(table.map((r) => [key(r.params), r]));
  const isStable = (p: GridPoint) => neighbors(p, grid).every((n) => (byKey.get(key(n))?.validation ?? -Infinity) > 0);
  const candidates = table.filter((r) => r.train > 0);
  const rank = (rows: typeof table) => [...rows].sort((a, b) => Math.min(b.train, b.validation) - Math.min(a.train, a.validation));
  const stable = rank(candidates.filter((r) => r.validation > 0 && isStable(r.params)));
  const best = stable[0] ?? rank(candidates)[0] ?? rank(table)[0]!;
  return {
    strategy,
    params: best.params,
    trainScore: best.train,
    validationScore: best.validation,
    stable: !!stable[0],
    table,
    createdAt: new Date().toISOString(),
  };
}

// ---------------- holdout ----------------

export function holdoutLockFile(stateDir: string, strategy: string): string {
  return join(stateDir, `holdout-${strategy}.json`);
}

export function assertHoldoutUnused(stateDir: string, strategy: string, force: boolean): { burned: boolean } {
  const f = holdoutLockFile(stateDir, strategy);
  if (!existsSync(f)) return { burned: false };
  const info = readFileSync(f, 'utf8');
  if (!force) {
    throw new Error(
      `Holdout для "${strategy}" вже використано (${f}):\n${info}\n` +
        'Повторний прогін нечесний: потрібні нові дані або нова гіпотеза. ' +
        'Якщо все одно хочете подивитися — додайте --force-holdout (результат буде позначено як НЕЧЕСНИЙ).',
    );
  }
  return { burned: true };
}

export function markHoldoutUsed(stateDir: string, strategy: string, params: GridPoint): void {
  mkdirSync(stateDir, { recursive: true });
  const hash = createHash('sha256').update(key(params)).digest('hex').slice(0, 12);
  writeFileSync(holdoutLockFile(stateDir, strategy), JSON.stringify({ usedAt: new Date().toISOString(), params, hash }, null, 2));
}

// ---------------- критерії ----------------

export function unlockChecks(cfg: Config, data: UnlockData, r: Range, params: GridPoint, grid: Record<string, unknown[]>): { checks: Check[]; base: BacktestResult } {
  const base = runUnlock(cfg, data, r, params);
  const m = computeMetrics(base);
  const dbl = computeMetrics(runUnlock(cfg, data, r, params, { slippageMult: 2 }));
  const late = computeMetrics(runUnlock(cfg, data, r, params, { entryDelayDays: 1 }));
  const without3 = netWithoutTopTrades(base.trades, 3);
  const nb = neighbors(params, grid).map((p) => ({ p, net: computeMetrics(runUnlock(cfg, data, r, p)).net }));
  const enough = m.trades >= 30;
  const checks: Check[] = [
    { name: 'Мінімум даних (≥30 угод)', pass: enough, detail: enough ? `${m.trades} угод` : `${m.trades} угод — даних недостатньо` },
    { name: 'Середня угода > 0', pass: m.avgTrade > 0, detail: `$${m.avgTrade.toFixed(2)}` },
    { name: 'Макс. просадка ≤ 15% капіталу', pass: m.maxDrawdownOfCapitalPct <= 15, detail: `${m.maxDrawdownOfCapitalPct.toFixed(2)}%` },
    { name: 'Подвійне проковзування > 0', pass: dbl.net > 0, detail: `$${dbl.net.toFixed(2)}` },
    { name: 'Затримка входу на день > 0', pass: late.net > 0, detail: `$${late.net.toFixed(2)}` },
    { name: 'Без 3 найкращих угод > 0', pass: without3 > 0, detail: `$${without3.toFixed(2)}` },
    {
      name: 'Стабільність (сусіди сітки в плюсі)',
      pass: nb.every((x) => x.net > 0),
      detail: nb.map((x) => `${key(diff(params, x.p))}: $${x.net.toFixed(0)}`).join('; ') || 'немає сусідів',
    },
  ];
  return { checks, base };
}

export function trendChecks(cfg: Config, data: TrendData, r: Range, params: GridPoint, grid: Record<string, unknown[]>): { checks: Check[]; base: BacktestResult } {
  const cache = new ModelCache(cfg.strategies.trend.breakoutSource);
  const base = runTrend(cfg, data, r, params, {}, cache);
  const m = computeMetrics(base);
  const t = cfg.strategies.trend;
  const bh = buyAndHold(data.btc, t.capital, r.from, r.to, t.costs.feePct, t.costs.slippagePct);
  const bhDd = maxDrawdown(bh).pct;
  const dbl = computeMetrics(runTrend(cfg, data, r, params, { slippageMult: 2 }, cache));
  const late = computeMetrics(runTrend(cfg, data, r, params, { entryDelayDays: 1 }, cache));
  const atClose = computeMetrics(runTrend(cfg, data, r, params, { fillAt: 'close' }, cache));
  const noBest = netWithoutBestSymbol(base);
  const nb = neighbors(params, grid).map((p) => ({ p, net: computeMetrics(runTrend(cfg, data, r, p, {}, cache)).net }));
  const cov = dataCoverage(data, trendRanges(cfg).train.from, r.to);
  const checks: Check[] = [
    { name: 'Мінімум даних (≥3 роки без пропусків)', pass: cov.years >= 3 && cov.gaps === 0, detail: `${cov.years.toFixed(1)} р., пропусків BTC: ${cov.gaps}` },
    { name: 'Загальний результат > 0', pass: m.net > 0, detail: `$${m.net.toFixed(2)}` },
    { name: 'Просадка менша, ніж у BTC', pass: m.maxDrawdownPct < bhDd, detail: `${m.maxDrawdownPct.toFixed(2)}% проти ${bhDd.toFixed(2)}%` },
    { name: 'Подвійне проковзування > 0', pass: dbl.net > 0, detail: `$${dbl.net.toFixed(2)}` },
    { name: 'Затримка входу на день > 0', pass: late.net > 0, detail: `$${late.net.toFixed(2)}` },
    { name: 'Виконання за закриттям (довідково)', pass: atClose.net > 0, detail: `$${atClose.net.toFixed(2)}` },
    { name: 'Без найкращої монети > 0', pass: noBest > 0, detail: `$${noBest.toFixed(2)}` },
    {
      name: 'Стабільність (сусіди сітки в плюсі)',
      pass: nb.every((x) => x.net > 0),
      detail: nb.map((x) => `${key(diff(params, x.p))}: $${x.net.toFixed(0)}`).join('; ') || 'немає сусідів',
    },
  ];
  return { checks, base };
}

function diff(a: GridPoint, b: GridPoint): GridPoint {
  return Object.fromEntries(Object.entries(b).filter(([k, v]) => key(a[k]) !== key(v)));
}

export function dataCoverage(data: TrendData, from: number, to: number): { years: number; gaps: number } {
  const c = data.btc.candles;
  const first = Math.max(from, c[0]?.openTime ?? to);
  const last = Math.min(to, c[c.length - 1]?.openTime ?? from);
  const gaps = data.btc.gaps.filter((g) => g >= first && g <= last).length;
  return { years: Math.max(0, (last - first) / (365 * DAY_MS)), gaps };
}

// ---------------- аудит на «майбутнє» ----------------

export function lookaheadAudit(cfg: Config, strategy: 'unlock' | 'trend', data: UnlockData | TrendData, params: GridPoint): string[] {
  if (strategy === 'unlock') {
    const d = data as UnlockData;
    return auditUnlock(d.events, d.market, unlockParams(cfg, params), cfg.strategies.unlock.capital);
  }
  const d = data as TrendData;
  const r = trendRanges(cfg);
  const days: number[] = [];
  // кілька днів у кожному періоді, зокрема на межі місяців
  for (const rr of [r.train, r.validation, r.holdout]) {
    for (let k = 1; k <= 4; k++) days.push(dayStart(rr.from + ((rr.to - rr.from) * k) / 5));
    days.push(dayStart(rr.from));
  }
  const lastBtc = d.btc.candles[d.btc.candles.length - 1]?.openTime ?? 0;
  return auditTrend(d.spot, d.btc, trendParams(cfg, params), days.filter((t) => t < lastBtc));
}

export function describeRanges(r: Record<Period, Range>): string {
  return (Object.entries(r) as Array<[Period, Range]>).map(([k, v]) => `${k}: ${isoDay(v.from)} … ${isoDay(v.to)}`).join('\n');
}
