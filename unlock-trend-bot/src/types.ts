import type { Category } from './config.js';

/** Денна свічка. Час завжди UTC у мілісекундах (початок доби). */
export interface Candle {
  openTime: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quoteVolume: number;
}

/** Ряд свічок однієї монети, відсортований за часом, без дублів. */
export interface Series {
  symbol: string;
  candles: Candle[];
  /** openTime -> індекс у candles */
  index: Map<number, number>;
  /** дні (openTime), яких бракує всередині ряду */
  gaps: number[];
}

export interface FundingRate {
  time: number; // мс UTC
  rate: number; // частка, 0.0001 = 0,01%
}

export interface UnlockEvent {
  token: string;
  symbol: string; // напр. ARBUSDT
  time: number; // мс UTC
  amountUsd: number;
  pctOfCirculating: number; // у відсотках, 1 = 1%
  category: Category;
}

export type Side = 'long' | 'short';
