/**
 * Перевірка на «майбутнє»: сигнал, β, набір монет і ATR на день t мають залежати лише від даних
 * до кінця дня t. Рахуємо їх на повних даних і на даних, обрізаних по кінцю дня t, — результати
 * мусять збігтися. Якщо ні — бектест недійсний.
 */
import { truncateSeries } from '../data/load.js';
import { atrPct, beta } from '../indicators.js';
import { selectEntries, entryFillDay, type UnlockMarket, type UnlockParams } from '../strategies/unlock.js';
import { selectUniverse, targetWeights, universeAsOf, type TrendParams } from '../strategies/trend.js';
import type { Series, UnlockEvent } from '../types.js';
import { DAY_MS, isoDay } from '../util/time.js';

function truncAll(m: Map<string, Series>, t: number): Map<string, Series> {
  const out = new Map<string, Series>();
  for (const [k, s] of m) out.set(k, truncateSeries(s, t));
  return out;
}

const close = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

export function auditTrend(spot: Map<string, Series>, btc: Series, p: TrendParams, days: number[]): string[] {
  const errors: string[] = [];
  for (const t of days) {
    const cut = truncAll(spot, t);
    const cutBtc = truncateSeries(btc, t);
    const uFull = selectUniverse(spot, universeAsOf(t), p);
    const uCut = selectUniverse(cut, universeAsOf(t), p);
    if (uFull.join() !== uCut.join()) errors.push(`${isoDay(t)}: набір монет залежить від майбутнього`);
    const wFull = targetWeights({ t, universe: uFull, series: spot, btc, params: p, currentWeights: new Map() });
    const wCut = targetWeights({ t, universe: uFull, series: cut, btc: cutBtc, params: p, currentWeights: new Map() });
    for (const [s, w] of wFull) {
      if (!close(w, wCut.get(s) ?? NaN)) errors.push(`${isoDay(t)} ${s}: сигнал/частка залежить від майбутнього`);
    }
    for (const s of uFull) {
      const a = atrPct(spot.get(s)!, t, p.atrDays);
      const b = atrPct(cut.get(s)!, t, p.atrDays);
      if (a !== b && !(a !== null && b !== null && close(a, b))) errors.push(`${isoDay(t)} ${s}: ATR залежить від майбутнього`);
    }
  }
  return errors;
}

export function auditUnlock(events: UnlockEvent[], market: UnlockMarket, p: UnlockParams, capital: number): string[] {
  const errors: string[] = [];
  const days = [...new Set(events.map((e) => entryFillDay(e, p) - DAY_MS))];
  for (const t of days) {
    const cut: UnlockMarket = {
      perps: truncAll(market.perps, t),
      btc: truncateSeries(market.btc, t),
      funding: new Map([...market.funding].map(([k, v]) => [k, v.filter((r) => r.time < t + DAY_MS)])),
    };
    const args = { t, fillDay: t + DAY_MS, events, params: p, capital, openSymbols: new Set<string>(), openCount: 0 };
    const a = selectEntries({ ...args, market });
    const b = selectEntries({ ...args, market: cut });
    const fmt = (r: typeof a) =>
      JSON.stringify([r.intents.map((i) => [i.symbol, i.beta.toFixed(10), i.shortNotional]), r.rejected.map((x) => [x.event.symbol, x.reason])]);
    if (fmt(a) !== fmt(b)) errors.push(`${isoDay(t)}: сигнал або β залежить від майбутнього`);
    for (const ev of events.filter((e) => entryFillDay(e, p) - DAY_MS === t)) {
      const s = market.perps.get(ev.symbol);
      const sc = cut.perps.get(ev.symbol);
      if (!s || !sc) continue;
      const b1 = beta(s, market.btc, t, p.betaLookbackDays);
      const b2 = beta(sc, cut.btc, t, p.betaLookbackDays);
      if (b1 !== b2) errors.push(`${isoDay(t)} ${ev.symbol}: β залежить від майбутнього`);
    }
  }
  return errors;
}
