/**
 * Індикатори. Кожна функція приймає `day` і бере ЛИШЕ свічки з openTime <= day,
 * тобто дані до кінця дня `day` включно.
 */
import { historyUpTo } from './data/load.js';
import type { Candle, Series } from './types.js';
import { DAY_MS } from './util/time.js';

export const BETA_MIN = 0;
export const BETA_MAX = 2.5;

/** Середній денний обіг у $ (quote volume) за n днів до кінця дня `day`. */
export function avgQuoteVolume(s: Series, day: number, n: number): number {
  const h = historyUpTo(s, day, n).filter((c) => c.openTime > day - n * DAY_MS);
  if (!h.length) return 0;
  return h.reduce((a, c) => a + c.quoteVolume, 0) / n; // відсутні дні = 0 обігу
}

/** ATR% — середній справжній денний діапазон за n днів у % від ціни закриття. */
export function atrPct(s: Series, day: number, n: number): number | null {
  const h = historyUpTo(s, day, n + 1);
  if (h.length < n + 1) return null;
  let sum = 0;
  for (let i = 1; i < h.length; i++) {
    const c = h[i] as Candle;
    const pc = (h[i - 1] as Candle).close;
    const tr = Math.max(c.high - c.low, Math.abs(c.high - pc), Math.abs(c.low - pc));
    sum += (tr / c.close) * 100;
  }
  return sum / n;
}

export function sma(s: Series, day: number, n: number): number | null {
  const h = historyUpTo(s, day, n);
  if (h.length < n) return null;
  return h.reduce((a, c) => a + c.close, 0) / n;
}

/**
 * β альткоїна до BTC за денними прибутковостями останніх `lookback` днів (лише минулі дані).
 * Беремо тільки дні, які є в обох рядах. Обмежуємо [0; 2.5], щоб шум не давав абсурдний хедж.
 */
export function beta(alt: Series, btc: Series, day: number, lookback: number): number | null {
  const a = historyUpTo(alt, day, lookback + 1);
  const b = historyUpTo(btc, day, lookback + 1);
  const bMap = new Map(b.map((c) => [c.openTime, c.close]));
  const ra: number[] = [];
  const rb: number[] = [];
  for (let i = 1; i < a.length; i++) {
    const c = a[i] as Candle;
    const p = a[i - 1] as Candle;
    if (c.openTime - p.openTime !== DAY_MS) continue;
    const bc = bMap.get(c.openTime);
    const bp = bMap.get(p.openTime);
    if (bc === undefined || bp === undefined) continue;
    ra.push(c.close / p.close - 1);
    rb.push(bc / bp - 1);
  }
  if (ra.length < Math.floor(lookback * 0.8)) return null;
  const ma = ra.reduce((x, y) => x + y, 0) / ra.length;
  const mb = rb.reduce((x, y) => x + y, 0) / rb.length;
  let cov = 0;
  let varB = 0;
  for (let i = 0; i < ra.length; i++) {
    cov += ((ra[i] as number) - ma) * ((rb[i] as number) - mb);
    varB += ((rb[i] as number) - mb) ** 2;
  }
  if (varB === 0) return null;
  return Math.min(BETA_MAX, Math.max(BETA_MIN, cov / varB));
}

/** Кількість днів історії монети до кінця дня `day`. */
export function historyDays(s: Series, day: number): number {
  const first = s.candles[0];
  if (!first || first.openTime > day) return 0;
  return Math.floor((day - first.openTime) / DAY_MS) + 1;
}
