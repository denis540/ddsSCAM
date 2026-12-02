import { buildSeries } from '../src/data/load.js';
import type { Candle, Series } from '../src/types.js';
import { DAY_MS } from '../src/util/time.js';

export const D0 = Date.UTC(2021, 0, 1);

/** Детермінований генератор псевдовипадкових чисел */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** Ряд зі заданих цін закриття (open = попереднє закриття) */
export function seriesFromCloses(symbol: string, closes: number[], start = D0, opts: { range?: number; quoteVolume?: number } = {}): Series {
  const r = opts.range ?? 0.02;
  const candles: Candle[] = closes.map((c, i) => {
    const o = i === 0 ? c : (closes[i - 1] as number);
    return {
      openTime: start + i * DAY_MS,
      open: o,
      high: Math.max(o, c) * (1 + r / 2),
      low: Math.min(o, c) * (1 - r / 2),
      close: c,
      volume: 1000,
      quoteVolume: opts.quoteVolume ?? 50_000_000,
    };
  });
  return buildSeries(symbol, candles);
}

export function randomWalk(symbol: string, n: number, seed: number, drift = 0, vol = 0.03, start = D0, quoteVolume?: number): Series {
  const rand = rng(seed);
  const closes: number[] = [];
  let p = 100;
  for (let i = 0; i < n; i++) {
    p *= 1 + drift + (rand() - 0.5) * 2 * vol;
    closes.push(p);
  }
  return seriesFromCloses(symbol, closes, start, { quoteVolume: quoteVolume ?? 1e6 * (1 + (seed % 50)) });
}

export function candles(s: Series): Candle[] {
  return s.candles;
}
