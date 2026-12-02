import { describe, expect, it } from 'vitest';
import { atrPct, beta, sma, avgQuoteVolume, historyDays } from '../src/indicators.js';
import { seriesFromCloses, rng, D0 } from './helpers.js';
import { DAY_MS } from '../src/util/time.js';

describe('індикатори', () => {
  it('β альта, що рухається вдвічі сильніше за BTC, ≈ 2', () => {
    const r = rng(1);
    const btc: number[] = [100];
    const alt: number[] = [10];
    for (let i = 1; i < 120; i++) {
      const x = (r() - 0.5) * 0.04;
      btc.push((btc[i - 1] as number) * (1 + x));
      alt.push((alt[i - 1] as number) * (1 + 2 * x));
    }
    const b = beta(seriesFromCloses('ALT', alt), seriesFromCloses('BTC', btc), D0 + 119 * DAY_MS, 60);
    expect(b).toBeCloseTo(2, 6);
  });
  it('β обмежено зверху', () => {
    const r = rng(2);
    const btc: number[] = [100];
    const alt: number[] = [10];
    for (let i = 1; i < 80; i++) {
      const x = (r() - 0.5) * 0.04;
      btc.push((btc[i - 1] as number) * (1 + x));
      alt.push((alt[i - 1] as number) * (1 + 5 * x));
    }
    expect(beta(seriesFromCloses('ALT', alt), seriesFromCloses('BTC', btc), D0 + 79 * DAY_MS, 60)).toBe(2.5);
  });
  it('ATR% і SMA на відомих даних', () => {
    const s = seriesFromCloses('X', Array(30).fill(100), D0, { range: 0.04 });
    expect(atrPct(s, D0 + 29 * DAY_MS, 20)).toBeCloseTo(4, 6);
    expect(sma(s, D0 + 29 * DAY_MS, 20)).toBe(100);
    expect(atrPct(s, D0 + 5 * DAY_MS, 20)).toBeNull();
  });
  it('обіг і довжина історії', () => {
    const s = seriesFromCloses('X', Array(10).fill(1), D0, { quoteVolume: 30e6 });
    expect(avgQuoteVolume(s, D0 + 9 * DAY_MS, 5)).toBe(30e6);
    expect(historyDays(s, D0 + 9 * DAY_MS)).toBe(10);
  });
});
