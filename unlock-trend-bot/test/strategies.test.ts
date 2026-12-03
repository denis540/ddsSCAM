import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import {
  entryFillDay,
  exchangeStopPct,
  exitFillDay,
  holdCheck,
  liquidationOk,
  liquidationPriceShort,
  positionSize,
  qualifies,
  selectEntries,
} from '../src/strategies/unlock.js';
import { modelStates, needsRebalance, scoreAt, targetWeights } from '../src/strategies/trend.js';
import type { Series, UnlockEvent } from '../src/types.js';
import { DAY_MS } from '../src/util/time.js';
import { D0, randomWalk, seriesFromCloses } from './helpers.js';

const cfg = loadConfig('config.yaml');
const u = cfg.strategies.unlock;

const ev = (over: Partial<UnlockEvent> = {}): UnlockEvent => ({
  token: 'T',
  symbol: 'ALTUSDT',
  time: D0 + 100 * DAY_MS + 6 * 3600_000,
  amountUsd: 1e8,
  pctOfCirculating: 2,
  category: 'team',
  ...over,
});

describe('A: правила', () => {
  it('фільтр події: ≥1% і лише команда/інвестори', () => {
    expect(qualifies(ev(), u)).toBe(true);
    expect(qualifies(ev({ pctOfCirculating: 0.9 }), u)).toBe(false);
    expect(qualifies(ev({ category: 'ecosystem' }), u)).toBe(false);
  });
  it('вхід за 7 днів до події, вихід через 1 день після', () => {
    expect(entryFillDay(ev(), u)).toBe(D0 + 93 * DAY_MS);
    // подія 06:00 + 1 доба → перше відкриття після цього — через 2 дні від початку дня події
    expect(exitFillDay(ev(), u)).toBe(D0 + 102 * DAY_MS);
    expect(exitFillDay(ev({ time: D0 + 100 * DAY_MS }), u)).toBe(D0 + 101 * DAY_MS);
  });
  it('розмір: 1% від $4 000 при стопі 15% ≈ $267', () => {
    expect(positionSize(4000, u)).toBeCloseTo(266.67, 2);
    expect(positionSize(4000, { ...u, stopMode: 'alt', stopPct: 10 })).toBeCloseTo(400, 6);
  });
  it('біржовий стоп: у режимі spread — аварійний, у режимі alt — стоп ТЗ', () => {
    expect(exchangeStopPct(u)).toBe(u.emergencyStopPct);
    expect(exchangeStopPct({ ...u, stopMode: 'alt' })).toBe(u.stopPct);
  });
  it('перевірка пари: збиток пари, а не ціни альта', () => {
    const base = { entry: 10, qty: 30, btcEntry: 100, btcQty: 3, fundingToday: [], params: u };
    // альт +15%, BTC +15%: пара в нулі → тримаємо
    expect(holdCheck({ ...base, altClose: 11.5, btcClose: 115 })).toBeNull();
    // альт +16% проти рівного BTC → стоп пари (15%)
    expect(holdCheck({ ...base, altClose: 11.6, btcClose: 100 })).toBe('spread-stop');
    // фандинг: шорт платить 0,2% за виплату
    expect(holdCheck({ ...base, altClose: 10, btcClose: 100, fundingToday: [{ time: 0, rate: -0.002 }] })).toBe('funding');
    expect(holdCheck({ ...base, altClose: 10, btcClose: 100, fundingToday: [{ time: 0, rate: 0.002 }] })).toBeNull();
  });
  it('вихід до події: exitDaysAfter < 0', () => {
    expect(exitFillDay(ev(), { exitDaysAfter: -1 })).toBe(D0 + 99 * DAY_MS);
  });
  it('ліквідація при 2x не ближча за 2× стоп', () => {
    expect(liquidationOk(100, 15, liquidationPriceShort(100, 2))).toBe(true);
    expect(liquidationOk(100, 30, liquidationPriceShort(100, 2))).toBe(false);
  });

  const btc = randomWalk('BTCUSDT', 200, 1, 0, 0.02, D0, 1e10);
  const mk = (sym: string, seed: number, vol = 40e6) => randomWalk(sym, 200, seed, 0, 0.04, D0, vol);
  const perps = new Map<string, Series>([
    ['ALTUSDT', mk('ALTUSDT', 2)],
    ['B1USDT', mk('B1USDT', 3)],
    ['B2USDT', mk('B2USDT', 4)],
    ['B3USDT', mk('B3USDT', 5)],
    ['LOWUSDT', mk('LOWUSDT', 6, 5e6)],
    ['BTCUSDT', btc],
  ]);
  const t = D0 + 92 * DAY_MS;
  const base = { t, fillDay: t + DAY_MS, market: { perps, btc, funding: new Map() }, params: u, capital: 4000, openSymbols: new Set<string>(), openCount: 0 };

  it('відхиляє: малий обіг, короткa історія, дорогий фандинг для шорту', () => {
    const young = seriesFromCloses('NEWUSDT', Array(30).fill(1), D0 + 63 * DAY_MS);
    perps.set('NEWUSDT', young);
    const funding = new Map([['ALTUSDT', [{ time: t, rate: -0.0006 }]]]);
    const r = selectEntries({
      ...base,
      market: { perps, btc, funding },
      events: [ev(), ev({ symbol: 'LOWUSDT' }), ev({ symbol: 'NEWUSDT' }), ev({ symbol: 'NOPERPUSDT' })],
    });
    expect(r.intents).toHaveLength(0);
    expect(Object.fromEntries(r.rejected.map((x) => [x.event.symbol, x.reason]))).toEqual({
      ALTUSDT: 'funding-against-short',
      LOWUSDT: 'low-volume',
      NEWUSDT: 'short-history',
      NOPERPUSDT: 'no-perp',
    });
  });
  it('не більше 3 позицій і одна на монету; хедж = β × шорт', () => {
    const r = selectEntries({
      ...base,
      openSymbols: new Set(['B3USDT']),
      openCount: 1,
      events: [ev({ pctOfCirculating: 5 }), ev({ symbol: 'B1USDT', pctOfCirculating: 4 }), ev({ symbol: 'B2USDT', pctOfCirculating: 3 }), ev({ symbol: 'B3USDT' })],
    });
    expect(r.intents.map((i) => i.symbol)).toEqual(['ALTUSDT', 'B1USDT']);
    expect(r.rejected.map((x) => x.reason).sort()).toEqual(['already-open', 'max-concurrent']);
    for (const i of r.intents) expect(i.hedgeNotional).toBeCloseTo(i.beta * i.shortNotional, 9);
  });
});

describe('B: правила', () => {
  it('модель вмикається на пробої максимуму N днів і вимикається нижче мінімуму N/2', () => {
    const closes = [10, 10, 10, 10, 11, 12, 12, 12, 11.5, 13];
    const s = seriesFromCloses('X', closes);
    expect([...modelStates(s.candles, 4)]).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 0, 1]);
  });
  it('вихід як у SFI (midTrail): трейлінг від середини каналу тримає довше, ніж мінімум N/2', () => {
    const s = seriesFromCloses('X', [10, 10, 10, 10, 11, 12, 13, 12.4, 12]);
    expect([...modelStates(s.candles, 4, 'close', 'midTrail')]).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 1]);
    expect([...modelStates(s.candles, 4, 'close', 'lowHalf')]).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 0]);
    const s2 = seriesFromCloses('Y', [10, 10, 10, 10, 11, 12, 13, 12.4, 11]);
    expect([...modelStates(s2.candles, 4, 'close', 'midTrail')]).toEqual([0, 0, 0, 0, 1, 1, 1, 1, 0]);
  });
  it('оцінка = частка увімкнених моделей', () => {
    const up = seriesFromCloses('UP', Array.from({ length: 150 }, (_, i) => 100 + i));
    expect(scoreAt(up, D0 + 149 * DAY_MS, cfg.strategies.trend)).toBe(1);
  });
  it('частка = оцінка × 0,5% ÷ ATR%, ліміт 20% на монету і 100% разом', () => {
    const mk = (sym: string, range: number) => seriesFromCloses(sym, Array.from({ length: 150 }, (_, i) => 100 + i * 0.01), D0, { range });
    const series = new Map<string, Series>();
    const syms: string[] = [];
    for (let i = 0; i < 8; i++) {
      series.set(`L${i}USDT`, mk(`L${i}USDT`, 0.001)); // дуже низька волатильність → упирається в 20%
      syms.push(`L${i}USDT`);
    }
    series.set('HUSDT', mk('HUSDT', 0.05));
    syms.push('HUSDT');
    const btc = mk('BTCUSDT', 0.02);
    const w = targetWeights({ t: D0 + 149 * DAY_MS, universe: syms, series, btc, params: cfg.strategies.trend, currentWeights: new Map() });
    const total = [...w.values()].reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(1 + 1e-12);
    for (const v of w.values()) expect(v).toBeLessThanOrEqual(0.2 + 1e-12);
    expect(w.get('HUSDT')!).toBeLessThan(w.get('L0USDT')!);
  });
  it('фільтр BTC забороняє збільшення частки, але не продаж', () => {
    const series = new Map([['UPUSDT', seriesFromCloses('UPUSDT', Array.from({ length: 150 }, (_, i) => 100 + i))]]);
    const btcDown = seriesFromCloses('BTCUSDT', Array.from({ length: 150 }, (_, i) => 1000 - i));
    const w = targetWeights({
      t: D0 + 149 * DAY_MS,
      universe: ['UPUSDT'],
      series,
      btc: btcDown,
      params: { ...cfg.strategies.trend, btcFilter: true },
      currentWeights: new Map([['UPUSDT', 0.05]]),
    });
    expect(w.get('UPUSDT')).toBe(0.05);
  });
  it('перебалансування: >25% і ≥$50; повний вихід завжди', () => {
    expect(needsRebalance(1000, 1200, 25, 50)).toBe(false);
    expect(needsRebalance(1000, 1300, 25, 50)).toBe(true);
    expect(needsRebalance(100, 140, 25, 50)).toBe(false); // < $50
    expect(needsRebalance(0, 60, 25, 50)).toBe(true);
    expect(needsRebalance(0, 40, 25, 50)).toBe(false);
    expect(needsRebalance(30, 0, 25, 50)).toBe(true);
  });
});
