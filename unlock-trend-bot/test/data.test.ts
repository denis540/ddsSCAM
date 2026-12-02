import { describe, expect, it } from 'vitest';
import { buildSeries, parseKlineCsv, parseUnlocksCsv, truncateSeries, historyUpTo } from '../src/data/load.js';
import { filterSymbols, parseChecksum, sha256, verifyChecksum } from '../src/data/download.js';
import { fundingPaid, lastFundingAt } from '../src/data/funding.js';
import { toMs, DAY_MS, monthsBetween, weekStart } from '../src/util/time.js';
import { mask } from '../src/util/log.js';

describe('час', () => {
  it('мікросекунди нових спот-файлів → мс', () => {
    expect(toMs(1740787200000000)).toBe(1740787200000);
    expect(toMs(1704067200000)).toBe(1704067200000);
    expect(toMs(1704067200)).toBe(1704067200000);
  });
  it('місяці та початок тижня', () => {
    expect(monthsBetween('2024-11', '2025-02')).toEqual(['2024-11', '2024-12', '2025-01', '2025-02']);
    expect(new Date(weekStart(Date.UTC(2026, 11, 2, 15))).toISOString()).toBe('2026-11-30T00:00:00.000Z'); // понеділок
  });
});

describe('свічки', () => {
  it('читає CSV з заголовком і в мікросекундах, однаковий результат', () => {
    const futures = 'open_time,open,high,low,close,volume,close_time,quote_volume,count,a,b,c\n1704067200000,1,2,0.5,1.5,10,1704153599999,15,1,0,0,0\n';
    const spot = '1704067200000000,1,2,0.5,1.5,10,1704153599999999,15,1,0,0,0\n';
    expect(parseKlineCsv(futures)).toEqual(parseKlineCsv(spot));
    expect(parseKlineCsv(spot)[0]?.openTime).toBe(1704067200000);
  });
  it('прибирає дублі й рахує пропуски', () => {
    const c = (d: number) => ({ openTime: d * DAY_MS, open: 1, high: 1, low: 1, close: 1, volume: 1, quoteVolume: 1 });
    const s = buildSeries('X', [c(0), c(1), c(1), c(4), c(5)]);
    expect(s.candles.length).toBe(4);
    expect(s.stats.duplicates).toBe(1);
    expect(s.gaps).toEqual([2 * DAY_MS, 3 * DAY_MS]);
  });
  it('historyUpTo і truncateSeries не повертають майбутнього', () => {
    const c = (d: number) => ({ openTime: d * DAY_MS, open: d + 1, high: d + 1, low: d + 1, close: d + 1, volume: 1, quoteVolume: 1 });
    const s = buildSeries('X', [0, 1, 2, 3, 4, 5].map(c));
    expect(historyUpTo(s, 3 * DAY_MS, 10).map((x) => x.close)).toEqual([1, 2, 3, 4]);
    expect(truncateSeries(s, 2 * DAY_MS).candles.length).toBe(3);
  });
});

describe('архіви', () => {
  it('перевірка CHECKSUM', () => {
    const buf = new TextEncoder().encode('hello');
    const ok = `${sha256(buf)}  X-1d-2024-01.zip`;
    expect(verifyChecksum(buf, ok)).toBe(true);
    expect(verifyChecksum(new TextEncoder().encode('hellO'), ok)).toBe(false);
    expect(() => parseChecksum('garbage')).toThrow();
  });
  it('фільтр символів: лише USDT, без стейблів і плечових токенів', () => {
    expect(filterSymbols(['BTCUSDT', 'USDCUSDT', 'BTCUPUSDT', 'ETHBTC', 'ARBUSDT'], 'USDT', ['USDC'])).toEqual(['ARBUSDT', 'BTCUSDT']);
  });
});

describe('фандинг', () => {
  const rates = [
    { time: 100, rate: 0.0001 },
    { time: 200, rate: -0.0002 },
    { time: 300, rate: 0.0003 },
  ];
  it('шорт отримує при додатній ставці, платить при від’ємній', () => {
    expect(fundingPaid(rates, 'short', 1000, 0, 300)).toBeCloseTo(-0.1 + 0.2 - 0.3);
    expect(fundingPaid(rates, 'long', 1000, 150, 300)).toBeCloseTo(-0.2 + 0.3);
  });
  it('остання відома ставка без зазирання вперед', () => {
    expect(lastFundingAt(rates, 250)?.rate).toBe(-0.0002);
    expect(lastFundingAt(rates, 50)).toBeUndefined();
  });
});

describe('unlocks.csv', () => {
  it('читає формат і категорії', () => {
    const ev = parseUnlocksCsv(
      '# коментар\ntoken,symbol,time_utc,amount_usd,pct_circulating,category\nArbitrum,ARB,2025-03-16T00:00:00Z,90000000,2.1,investors\nX,XUSDT,1700000000000,1,0.5,Ecosystem\n',
    );
    expect(ev).toHaveLength(2);
    expect(ev[1]?.symbol).toBe('ARBUSDT');
    expect(ev[0]?.category).toBe('ecosystem');
    expect(() => parseUnlocksCsv('token,symbol,time_utc,amount_usd,pct_circulating,category\nA,A,2025-01-01,1,1,aliens\n')).toThrow();
  });
});

describe('маскування ключів у логах', () => {
  it('ховає значення секретів і підписи', () => {
    process.env.TEST_API_KEY = 'SuperSecretKey123';
    expect(mask('key=SuperSecretKey123 signature=abcdef0123')).not.toContain('SuperSecretKey123');
    expect(mask('signature=abcdef0123')).toBe('signature=***');
    delete process.env.TEST_API_KEY;
  });
});
