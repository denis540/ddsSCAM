/**
 * Стратегія B «Тренд» (спот, лише лонг, без плеча).
 * Рахується раз на добу за закриттям свічки (00:00 UTC). Чисті функції — спільні для бектесту й live.
 */
import type { TrendConfig } from '../config.js';
import { candleAt, historyUpTo, lastIndexAtOrBefore } from '../data/load.js';
import { atrPct, avgQuoteVolume, sma } from '../indicators.js';
import type { Candle, Series } from '../types.js';
import { DAY_MS } from '../util/time.js';

export type TrendParams = Pick<
  TrendConfig,
  | 'windows'
  | 'riskPerAtrPct'
  | 'maxPerCoinPct'
  | 'maxTotalPct'
  | 'atrDays'
  | 'universeSize'
  | 'universeLookbackDays'
  | 'btcFilter'
  | 'btcFilterSma'
  | 'breakoutSource'
  | 'exitRule'
>;

/**
 * Стан моделі пробою з вікном N для кожного дня ряду (каузально: state[i] залежить лише від свічок <= i).
 * Вмикається: close_i > max попередніх N днів (без сьогоднішнього).
 * Вимикається:
 *  lowHalf (ТЗ):   close_i < min попередніх floor(N/2) днів;
 *  midTrail (SFI): close_i < трейлінг-стопу, що стартує від середини каналу N днів і лише піднімається.
 */
export function modelStates(
  candles: Candle[],
  n: number,
  source: 'close' | 'highlow' = 'close',
  exitRule: 'lowHalf' | 'midTrail' = 'lowHalf',
): Uint8Array {
  const out = new Uint8Array(candles.length);
  const exitN = Math.max(1, Math.floor(n / 2));
  const hiOf = (x: Candle) => (source === 'close' ? x.close : x.high);
  const loOf = (x: Candle) => (source === 'close' ? x.close : x.low);
  let on = 0;
  let trail = -Infinity;
  for (let i = 0; i < candles.length; i++) {
    const c = candles[i] as Candle;
    if (i >= n) {
      let hi = -Infinity;
      let loN = Infinity;
      for (let j = i - n; j < i; j++) {
        const x = candles[j] as Candle;
        hi = Math.max(hi, hiOf(x));
        loN = Math.min(loN, loOf(x));
      }
      if (exitRule === 'lowHalf') {
        let lo = Infinity;
        for (let j = i - exitN; j < i; j++) lo = Math.min(lo, loOf(candles[j] as Candle));
        if (c.close > hi) on = 1;
        else if (c.close < lo) on = 0;
      } else {
        const mid = (hi + loN) / 2;
        if (on) {
          if (c.close < trail) {
            on = 0;
            trail = -Infinity;
          } else trail = Math.max(trail, mid);
        } else if (c.close > hi) {
          on = 1;
          trail = mid;
        }
      }
    }
    out[i] = on;
  }
  return out;
}

/** Кеш станів моделей для бектесту (ряд -> вікно -> масив станів). */
export class ModelCache {
  private cache = new Map<string, Uint8Array>();
  constructor(private source: 'close' | 'highlow') {}
  states(s: Series, n: number, exitRule: 'lowHalf' | 'midTrail' = 'lowHalf'): Uint8Array {
    const key = `${s.symbol}|${n}|${s.candles.length}|${exitRule}`;
    let v = this.cache.get(key);
    if (!v) {
      v = modelStates(s.candles, n, this.source, exitRule);
      this.cache.set(key, v);
    }
    return v;
  }
}

/** Оцінка монети на кінець дня t = частка увімкнених моделей (0, 1/3, 2/3, 1). */
export function scoreAt(
  s: Series,
  t: number,
  p: Pick<TrendParams, 'windows' | 'breakoutSource'> & { exitRule?: TrendParams['exitRule'] },
  cache?: ModelCache,
): number | null {
  const rule = p.exitRule ?? 'lowHalf';
  const idx = lastIndexAtOrBefore(s, t);
  if (idx < 0 || (s.candles[idx] as Candle).openTime !== t) return null; // пропуск — не торгуємо
  let on = 0;
  for (const n of p.windows) {
    if (idx < n) continue; // недостатньо історії — модель вимкнена
    const st = cache ? cache.states(s, n, rule) : modelStates(historyUpTo(s, t, idx + 1), n, p.breakoutSource, rule);
    on += cache ? (st[idx] as number) : (st[st.length - 1] as number);
  }
  return on / p.windows.length;
}

/**
 * Набір монет на місяць: топ-N за середнім обігом за останні `lookback` днів,
 * рахуючи лише дані до кінця дня `asOf` (останній день попереднього місяця).
 */
export function selectUniverse(all: Map<string, Series>, asOf: number, p: Pick<TrendParams, 'universeSize' | 'universeLookbackDays'>): string[] {
  const ranked: Array<[string, number]> = [];
  for (const [sym, s] of all) {
    // монета має торгуватися на кінець дня asOf
    const last = s.candles[lastIndexAtOrBefore(s, asOf)];
    if (!last || last.openTime < asOf - 3 * DAY_MS) continue;
    ranked.push([sym, avgQuoteVolume(s, asOf, p.universeLookbackDays)]);
  }
  ranked.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return ranked.slice(0, p.universeSize).map(([s]) => s);
}

/** Останній день місяця, що передує місяцю дня t (для вибору набору на цей місяць). */
export function universeAsOf(t: number): number {
  const d = new Date(t);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1) - DAY_MS;
}

export function btcFilterOk(btc: Series, t: number, smaDays: number): boolean {
  const c = candleAt(btc, t);
  const m = sma(btc, t, smaDays);
  return !!c && m !== null && c.close > m;
}

/**
 * Цільові частки капіталу (0..1) на кінець дня t.
 *  частка = оцінка × riskPerAtr% ÷ ATR%; не більше maxPerCoin; разом не більше maxTotal.
 *  Якщо фільтр BTC вимкнув нові входи — частка не може зрости понад поточну.
 *  Монети з пропуском на день t відсутні в результаті (їх не чіпаємо).
 */
export function targetWeights(args: {
  t: number;
  universe: string[];
  series: Map<string, Series>;
  btc: Series;
  params: TrendParams;
  currentWeights: Map<string, number>;
  cache?: ModelCache;
}): Map<string, number> {
  const { t, params: p } = args;
  const raw = new Map<string, number>();
  const allowIncrease = !p.btcFilter || btcFilterOk(args.btc, t, p.btcFilterSma);
  const universe = new Set(args.universe);
  // монети поза набором, але в портфелі — продаємо (ціль 0)
  const symbols = new Set([...args.universe, ...args.currentWeights.keys()]);
  for (const sym of symbols) {
    const s = args.series.get(sym);
    if (!s) continue;
    if (!universe.has(sym)) {
      if (candleAt(s, t)) raw.set(sym, 0);
      continue;
    }
    const score = scoreAt(s, t, p, args.cache);
    if (score === null) continue;
    const atr = atrPct(s, t, p.atrDays);
    if (atr === null || atr <= 0) {
      raw.set(sym, 0);
      continue;
    }
    let w = (score * p.riskPerAtrPct) / atr;
    w = Math.min(w, p.maxPerCoinPct / 100);
    raw.set(sym, w);
  }
  const total = [...raw.values()].reduce((a, b) => a + b, 0);
  const cap = p.maxTotalPct / 100;
  const k = total > cap ? cap / total : 1;
  const out = new Map<string, number>();
  for (const [sym, w] of raw) {
    let x = w * k;
    if (!allowIncrease) x = Math.min(x, args.currentWeights.get(sym) ?? 0);
    out.set(sym, x);
  }
  return out;
}

/**
 * Правило перебалансування: торгуємо, лише якщо ціль змінилася більш ніж на 25% від поточної
 * і зміна не менша за $50. Повний вихід (ціль 0) виконується завжди.
 */
export function needsRebalance(currentUsd: number, targetUsd: number, minChangePct: number, minUsd: number): boolean {
  const delta = targetUsd - currentUsd;
  if (targetUsd <= 0 && currentUsd > 0) return true;
  if (Math.abs(delta) < minUsd) return false;
  if (currentUsd <= 0) return targetUsd >= minUsd;
  return Math.abs(delta) / currentUsd > minChangePct / 100;
}
