import { describe, expect, it } from 'vitest';
import { carAt, eventPaths, roundTripCost, shortReturn, stat, windowTable, formatStudy } from '../src/backtest/eventStudy.js';
import { loadConfig } from '../src/config.js';
import type { Series, UnlockEvent } from '../src/types.js';
import { DAY_MS } from '../src/util/time.js';
import { D0, rng, seriesFromCloses } from './helpers.js';

const cfg = loadConfig('config.yaml');
const opts = { pre: 35, post: 14, betaLookbackDays: 60, minAvgDailyQuoteVolume: 20e6, volumeLookbackDays: 30, minHistoryDays: 60 };

/** Альт падає на 1% на день у дні −10…−1 відносно рівного BTC; подія на дні 120 */
function market() {
  const r = rng(9);
  const btc: number[] = [];
  let p = 100;
  for (let i = 0; i < 150; i++) {
    if (i < 90) p *= 1 + (r() - 0.5) * 0.04;
    btc.push(p);
  }
  const alt: number[] = [];
  for (let i = 0; i < 150; i++) {
    if (i < 110) alt.push((10 * (btc[i] as number)) / 100);
    else if (i < 120) alt.push((alt[i - 1] as number) * 0.99);
    else alt.push(alt[i - 1] as number);
  }
  const btcS = seriesFromCloses('BTCUSDT', btc, D0, { quoteVolume: 1e10 });
  const altS = seriesFromCloses('ALTUSDT', alt, D0, { quoteVolume: 50e6 });
  return { perps: new Map<string, Series>([['ALTUSDT', altS], ['BTCUSDT', btcS]]), btc: btcS, funding: new Map() };
}
const ev = (over: Partial<UnlockEvent> = {}): UnlockEvent => ({
  token: 'A',
  symbol: 'ALTUSDT',
  time: D0 + 120 * DAY_MS + 12 * 3600_000,
  amountUsd: 1,
  pctOfCirculating: 2,
  category: 'team',
  ...over,
});

describe('event study', () => {
  const m = market();
  const res = eventPaths([ev(), ev({ symbol: 'NOPEUSDT' })], m, opts);

  it('надлишковий рух рахується відносно β·BTC, β — за даними ДО вікна', () => {
    expect(res.paths).toHaveLength(1);
    expect(res.dropped[0]?.reason).toBe('немає перпетуалу');
    const p = res.paths[0]!;
    expect(p.beta).toBeCloseTo(1, 6);
    expect(carAt(p, res.pre, -11)).toBeCloseTo(0, 9);
    expect(carAt(p, res.pre, -1)).toBeCloseTo(-0.1, 9);
    expect(carAt(p, res.pre, 5)).toBeCloseTo(-0.1, 9);
  });

  it('результат шорту відповідає дням входу/виходу стратегії', () => {
    const p = res.paths[0]!;
    // вхід за 14 днів, вихід за день до події (відкриття дня −1 ≈ закриття −2) → 9 днів падіння
    expect(shortReturn(p, res.pre, 14, -1)).toBeCloseTo(0.09, 9);
    // вихід після події
    expect(shortReturn(p, res.pre, 14, 1)).toBeCloseTo(0.1, 9);
    // вхід за 3 дні: ловимо лише 3 останні дні
    expect(shortReturn(p, res.pre, 3, 0)).toBeCloseTo(0.03, 9);
  });

  it('таблиця вікон віднімає витрати і не містить виходу раніше входу', () => {
    const rows = windowTable(res, [3, 7], [-3, -1, 0], cfg.strategies.unlock.costs);
    expect(rows.find((r) => r.entry === 3 && r.exit === -3)).toBeUndefined();
    const r = rows.find((x) => x.entry === 7 && x.exit === 0)!;
    expect(r.net.mean).toBeCloseTo(r.gross.mean - roundTripCost(cfg.strategies.unlock.costs, 1), 6);
    expect(formatStudy(res, [-7, 0], rows)).toContain('Шорт пари');
  });

  it('статистика', () => {
    const s = stat([1, 2, 3, 4]);
    expect(s.mean).toBe(2.5);
    expect(s.median).toBe(2.5);
    expect(s.winRate).toBe(1);
    expect(s.t).toBeCloseTo(2.5 / (Math.sqrt(5 / 3) / 2), 9);
  });
});
