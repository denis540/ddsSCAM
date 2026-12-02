/**
 * Обов'язкові тести на «майбутнє»: на день t сигнал, β, набір монет і ATR беруть лише дані до кінця дня t.
 */
import { describe, expect, it } from 'vitest';
import { auditTrend, auditUnlock } from '../src/backtest/lookahead.js';
import { truncateSeries } from '../src/data/load.js';
import { atrPct, beta } from '../src/indicators.js';
import { modelStates, selectUniverse, universeAsOf, targetWeights } from '../src/strategies/trend.js';
import type { Series, UnlockEvent } from '../src/types.js';
import { DAY_MS } from '../src/util/time.js';
import { D0, randomWalk } from './helpers.js';
import { loadConfig } from '../src/config.js';

const cfg = loadConfig('config.yaml');
const N = 500;
const spot = new Map<string, Series>();
for (let i = 0; i < 30; i++) {
  const s = randomWalk(`C${i}USDT`, N - (i % 7) * 20, 100 + i, (i % 5) * 0.001, 0.04, D0 + (i % 7) * 20 * DAY_MS);
  spot.set(s.symbol, s);
}
const btc = randomWalk('BTCUSDT', N, 7, 0.001, 0.03, D0, 5e9);
spot.set('BTCUSDT', btc);
const days = [150, 210, 300, 365, 420, 480].map((d) => D0 + d * DAY_MS);

describe('тест на «майбутнє»: B', () => {
  it('стан моделі пробою каузальний (префікс не змінюється при додаванні даних)', () => {
    const s = spot.get('C3USDT')!;
    for (const n of [10, 20, 50, 100]) {
      const full = modelStates(s.candles, n);
      for (const cut of [120, 250, 400]) {
        const part = modelStates(s.candles.slice(0, cut), n);
        expect([...part]).toEqual([...full.slice(0, cut)]);
      }
    }
  });
  it('набір монет, ATR і цільові частки однакові на повних і обрізаних даних', () => {
    expect(auditTrend(spot, btc, { ...cfg.strategies.trend, btcFilter: true }, days)).toEqual([]);
  });
  it('аудит ловить витік: сигнал з даними після t відрізняється', () => {
    const t = days[2]!;
    const cut = new Map([...spot].map(([k, s]) => [k, truncateSeries(s, t + 5 * DAY_MS)]));
    const u = selectUniverse(spot, universeAsOf(t), cfg.strategies.trend);
    // «шахрайський» сигнал на t+5 має відрізнятися від сигналу на t хоча б для однієї монети
    const a = targetWeights({ t, universe: u, series: spot, btc, params: cfg.strategies.trend, currentWeights: new Map() });
    const b = targetWeights({ t: t + 5 * DAY_MS, universe: u, series: cut, btc, params: cfg.strategies.trend, currentWeights: new Map() });
    expect([...a.entries()]).not.toEqual([...b.entries()]);
  });
  it('ATR на день t не змінюється від майбутніх свічок', () => {
    const s = spot.get('C5USDT')!;
    for (const t of days) expect(atrPct(s, t, 20)).toBe(atrPct(truncateSeries(s, t), t, 20));
  });
});

describe('тест на «майбутнє»: A', () => {
  const perps = new Map<string, Series>();
  for (let i = 0; i < 8; i++) {
    const s = randomWalk(`U${i}USDT`, N, 300 + i, -0.001, 0.05, D0, 40e6);
    perps.set(s.symbol, s);
  }
  perps.set('BTCUSDT', btc);
  const funding = new Map([...perps.keys()].map((k) => [k, Array.from({ length: N * 3 }, (_, j) => ({ time: D0 + j * 8 * 3600_000, rate: ((j % 11) - 5) * 0.0001 }))]));
  const events: UnlockEvent[] = Array.from({ length: 24 }, (_, j) => ({
    token: `T${j}`,
    symbol: `U${j % 8}USDT`,
    time: D0 + (90 + j * 15) * DAY_MS + 12 * 3600_000,
    amountUsd: 1e7,
    pctOfCirculating: 1 + (j % 3),
    category: j % 4 === 0 ? 'ecosystem' : 'investors',
  }));
  it('сигнал і β однакові на повних і обрізаних даних', () => {
    expect(auditUnlock(events, { perps, btc, funding }, cfg.strategies.unlock, 4000)).toEqual([]);
  });
  it('β на день t не залежить від майбутнього', () => {
    const a = perps.get('U1USDT')!;
    for (const t of days) expect(beta(a, btc, t, 60)).toBe(beta(truncateSeries(a, t), truncateSeries(btc, t), t, 60));
  });
});
