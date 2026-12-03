import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { simulateTrend, simulateUnlock, buyAndHold } from '../src/backtest/engine.js';
import { computeMetrics, netWithoutTopTrades, netWithoutBestSymbol, maxDrawdown } from '../src/backtest/report.js';
import type { FundingRate, Series, UnlockEvent } from '../src/types.js';
import { DAY_MS } from '../src/util/time.js';
import { D0, rng, seriesFromCloses } from './helpers.js';

const cfg = loadConfig('config.yaml');
const u = cfg.strategies.unlock;
// режим стопу з первинного ТЗ: +15% на ціні альта
const uAlt = { ...u, stopMode: "alt" as const };

/** BTC: випадковий рух 90 днів, далі рівно. Альт: β=1 до дня 90, далі — задані ціни. */
function scenario(altTail: (day: number, base: number) => number, days = 140) {
  const r = rng(42);
  const btc: number[] = [];
  let p = 100;
  for (let i = 0; i < days; i++) {
    if (i < 90) p *= 1 + (r() - 0.5) * 0.04;
    btc.push(p);
  }
  const alt = btc.map((b, i) => (i < 90 ? (10 * b) / 100 : altTail(i, (10 * (btc[89] as number)) / 100)));
  const btcS = seriesFromCloses('BTCUSDT', btc, D0, { quoteVolume: 1e10 });
  const altS = seriesFromCloses('ALTUSDT', alt, D0, { quoteVolume: 50e6 });
  return { btc: btcS, alt: altS, perps: new Map<string, Series>([['ALTUSDT', altS], ['BTCUSDT', btcS]]) };
}

const event: UnlockEvent = { token: 'A', symbol: 'ALTUSDT', time: D0 + 110 * DAY_MS, amountUsd: 1e8, pctOfCirculating: 3, category: 'investors' };
const run = (perps: Map<string, Series>, btc: Series, opts = {}, funding = new Map<string, FundingRate[]>(), params: typeof u = uAlt) =>
  simulateUnlock({ events: [event], market: { perps, btc, funding }, params, costs: u.costs, capital: 4000, from: D0 + 95 * DAY_MS, to: D0 + 115 * DAY_MS, opts });

describe('бектест A', () => {
  it('шорт за 7 днів, вихід через 1 день після; результат = валовий − комісії − фандинг', () => {
    const { perps, btc, alt } = scenario((i, b) => (i < 103 ? b : b * 0.9));
    const res = run(perps, btc);
    expect(res.trades).toHaveLength(1);
    const t = res.trades[0]!;
    expect(t.entryTime).toBe(D0 + 103 * DAY_MS);
    expect(t.exitTime).toBe(D0 + 111 * DAY_MS);
    expect(t.exitReason).toBe('rule');
    expect(t.net).toBeCloseTo(t.gross - t.fees - t.funding, 9);
    // ціна входу = відкриття дня 103 мінус проковзування 0,10%
    const open103 = alt.candles[103]!.open;
    expect(t.entryPrice).toBeCloseTo(open103 * (1 - 0.001), 9);
    expect(t.net).toBeGreaterThan(0);
    // комісії 0,05% на кожен бік обох ніг
    const altQty = t.notional / open103;
    const btcQty = (t.beta! * t.notional) / btc.candles[103]!.open;
    const expectedFees = 0.0005 * (altQty * t.entryPrice + altQty * t.exitPrice + btcQty * btc.candles[103]!.open * 1.0003 + btcQty * btc.candles[111]!.open * 0.9997);
    expect(t.fees).toBeCloseTo(expectedFees, 6);
  });

  it('стоп +15%: збиток ≈ ризик 1% + витрати', () => {
    const { perps, btc } = scenario((i, b) => (i < 105 ? b : b * 1.2));
    const t = run(perps, btc).trades[0]!;
    expect(t.exitReason).toBe('stop');
    // гепу немає: open дня 105 = b (закриття попереднього), high = 1.2b*1.01 → стоп по ціні стопу
    expect(t.net).toBeLessThan(-40);
    expect(t.net).toBeGreaterThan(-45);
  });

  it('геп вище стопу: виконання по відкриттю, збиток більший за ризик', () => {
    const { perps, btc } = scenario((i, b) => (i < 105 ? b : b * 1.3));
    const s = perps.get('ALTUSDT')!;
    // день 105 відкривається одразу на 1.3b (геп через стоп)
    const c = s.candles[105]!;
    c.open = c.close;
    c.low = c.close * 0.99;
    const t = run(perps, btc).trades[0]!;
    expect(t.exitReason).toBe('stop');
    expect(t.exitPrice).toBeGreaterThanOrEqual(s.candles[105]!.open);
    expect(t.net).toBeLessThan(-75);
  });

  it('стоп і вихід за правилом в одній свічці → стоп', () => {
    const { perps, btc } = scenario((i, b) => (i < 111 ? b : b * 1.2));
    const t = run(perps, btc).trades[0]!;
    expect(t.exitTime).toBeGreaterThanOrEqual(D0 + 111 * DAY_MS);
    expect(t.exitReason).toBe('stop');
  });

  it('фандинг: при додатній ставці шорт отримує; BTC-лонг платить', () => {
    const { perps, btc } = scenario((_, b) => b);
    const rates = (rate: number) => Array.from({ length: 140 * 3 }, (_, j) => ({ time: D0 + j * 8 * 3600_000, rate }));
    const onlyAlt = run(perps, btc, {}, new Map([['ALTUSDT', rates(0.0001)]])).trades[0]!;
    expect(onlyAlt.funding).toBeLessThan(0);
    const onlyBtc = run(perps, btc, {}, new Map([['BTCUSDT', rates(0.0001)]])).trades[0]!;
    expect(onlyBtc.funding).toBeGreaterThan(0);
    // ≈ 8 днів × 3 виплати × 0,01% × розмір
    expect(Math.abs(onlyAlt.funding)).toBeCloseTo(266.67 * 0.0001 * 24, 0);
  });

  it('затримка входу на день: вхід на t+2', () => {
    const { perps, btc } = scenario((_, b) => b);
    expect(run(perps, btc, { entryDelayDays: 1 }).trades[0]!.entryTime).toBe(D0 + 104 * DAY_MS);
  });

  it('подвійне проковзування погіршує результат', () => {
    const { perps, btc } = scenario((i, b) => (i < 103 ? b : b * 0.95));
    expect(run(perps, btc, { slippageMult: 2 }).trades[0]!.net).toBeLessThan(run(perps, btc).trades[0]!.net);
  });

  it('на пропуску свічки входу не робимо', () => {
    const { btc, alt } = scenario((_, b) => b);
    const holed = { ...alt, candles: alt.candles.filter((c) => c.openTime !== D0 + 103 * DAY_MS) };
    holed.index = new Map(holed.candles.map((c, i) => [c.openTime, i]));
    const res = run(new Map([['ALTUSDT', holed], ['BTCUSDT', btc]]), btc);
    expect(res.trades).toHaveLength(0);
    expect(res.notes.join()).toContain('пропуск');
  });
});

describe('бектест B', () => {
  const t = cfg.strategies.trend;
  const params = { ...t, windows: [5, 10, 20], universeSize: 3, universeLookbackDays: 10, atrDays: 5 };
  const up = (n: number, k: number) => Array.from({ length: n }, (_, i) => 100 * (1 + k) ** i);

  it('купує трендову монету на відкритті наступного дня і продає на виході', () => {
    const closes = [...Array(40).fill(100), ...up(30, 0.01).map((x) => x * 1), ...Array.from({ length: 30 }, (_, i) => 134 * 0.98 ** (i + 1))];
    const coin = seriesFromCloses('UPUSDT', closes, D0, { range: 0.03, quoteVolume: 1e8 });
    const btc = seriesFromCloses('BTCUSDT', Array(100).fill(100), D0, { range: 0.01, quoteVolume: 1e7 });
    const spot = new Map([['UPUSDT', coin], ['BTCUSDT', btc]]);
    const r = simulateTrend({ spot, btc, params, costs: t.costs, capital: 4000, from: D0 + 31 * DAY_MS, to: D0 + 99 * DAY_MS });
    expect(r.trades.length).toBeGreaterThanOrEqual(1);
    const first = r.trades[0]!;
    expect(first.symbol).toBe('UPUSDT');
    expect(first.entryTime).toBe(D0 + 42 * DAY_MS); // пробій на закритті 41-го (101 > 100) → купівля на відкритті 42-го
    expect(r.feesTotal).toBeGreaterThan(0);
    // без плеча: капітал ніколи не стає від'ємним
    for (const p of r.equity) expect(p.equity).toBeGreaterThan(0);
  });

  it('аварійний стоп −20% від входу', () => {
    const closes = [...Array(40).fill(100), ...up(20, 0.01), 60, 60, 60, 60];
    const coin = seriesFromCloses('UPUSDT', closes, D0, { range: 0.01, quoteVolume: 1e8 });
    const btc = seriesFromCloses('BTCUSDT', Array(64).fill(100), D0, { range: 0.01, quoteVolume: 1e7 });
    const r = simulateTrend({ spot: new Map([['UPUSDT', coin], ['BTCUSDT', btc]]), btc, params, costs: t.costs, capital: 4000, from: D0 + 31 * DAY_MS, to: D0 + 63 * DAY_MS });
    expect(r.trades.some((x) => x.exitReason === 'emergency-stop')).toBe(true);
  });

  it('купівля й утримання BTC та метрики', () => {
    const btc = seriesFromCloses('BTCUSDT', [100, 120, 90, 130], D0);
    const bh = buyAndHold(btc, 1000, D0, D0 + 3 * DAY_MS, 0, 0);
    expect(bh[1]!.equity).toBeCloseTo(1200);
    expect(maxDrawdown(bh).pct).toBeCloseTo(25);
  });
});

describe('звіт', () => {
  it('без 3 найкращих угод і без найкращої монети', () => {
    const tr = [5, 4, 3, -1, -2].map((net, i) => ({ net, symbol: `S${i}` }) as never);
    expect(netWithoutTopTrades(tr, 3)).toBe(-3);
    expect(netWithoutBestSymbol({ pnlBySymbol: new Map([['A', 10], ['B', -2], ['C', 1]]) } as never)).toBe(-1);
  });
  it('метрики рахуються', () => {
    const { perps, btc } = scenario((i, b) => (i < 103 ? b : b * 0.9));
    const m = computeMetrics(run(perps, btc));
    expect(m.trades).toBe(1);
    expect(m.winRatePct).toBe(100);
    expect(m.byYear['2021']?.trades).toBe(1);
  });
});

describe('бектест A: стоп пари, фандинг, вихід до події', () => {
  const uSpread = { ...u, stopMode: 'spread' as const, spreadStopPct: 15, emergencyStopPct: 20 };

  /** BTC і альт з окремими «хвостами» після дня 90 */
  function scenario2(btcTail: (i: number, b: number) => number, altTail: (i: number, a: number) => number, days = 140) {
    const r = rng(42);
    const btc: number[] = [];
    let p = 100;
    for (let i = 0; i < days; i++) {
      if (i < 90) p *= 1 + (r() - 0.5) * 0.04;
      btc.push(i < 90 ? p : btcTail(i, btc[89] as number));
    }
    const a89 = (10 * (btc[89] as number)) / 100;
    const alt = btc.map((b, i) => (i < 90 ? (10 * b) / 100 : altTail(i, a89)));
    const btcS = seriesFromCloses('BTCUSDT', btc, D0, { quoteVolume: 1e10 });
    const altS = seriesFromCloses('ALTUSDT', alt, D0, { quoteVolume: 50e6 });
    return { btc: btcS, perps: new Map<string, Series>([['ALTUSDT', altS], ['BTCUSDT', btcS]]) };
  }

  it('стоп пари: альт виріс на 17% проти рівного BTC → вихід наступного дня', () => {
    const { perps, btc } = scenario2((_, b) => b, (i, a) => (i < 106 ? a : a * 1.17));
    const t = run(perps, btc, {}, new Map(), uSpread).trades[0]!;
    expect(t.exitReason).toBe('spread-stop');
    expect(t.exitTime).toBe(D0 + 107 * DAY_MS);
  });

  it('ринок виріс разом (альт і BTC +15%): стоп на альті вибиває, стоп пари — ні', () => {
    const { perps, btc } = scenario2((i, b) => (i < 104 ? b : b * 1.15), (i, a) => (i < 104 ? a : a * 1.15));
    expect(run(perps, btc, {}, new Map(), uAlt).trades[0]!.exitReason).toBe('stop');
    const t = run(perps, btc, {}, new Map(), uSpread).trades[0]!;
    expect(t.exitReason).toBe('rule');
    expect(Math.abs(t.gross)).toBeLessThan(10); // хедж компенсував рух
  });

  it('аварійний стоп на біржі при гепі +25%', () => {
    const { perps, btc } = scenario2((_, b) => b, (i, a) => (i < 105 ? a : a * 1.25));
    const c = perps.get('ALTUSDT')!.candles[105]!;
    c.open = c.close;
    expect(run(perps, btc, {}, new Map(), uSpread).trades[0]!.exitReason).toBe('emergency-stop');
  });

  it('фандинг проти шорту понад поріг під час утримання → вихід', () => {
    const { perps, btc } = scenario2((_, b) => b, (_, a) => a);
    const rates = [{ time: D0 + 105 * DAY_MS + 8 * 3600_000, rate: -0.002 }];
    const t = run(perps, btc, {}, new Map([['ALTUSDT', rates]]), uSpread).trades[0]!;
    expect(t.exitReason).toBe('funding');
    expect(t.exitTime).toBe(D0 + 106 * DAY_MS);
    expect(t.funding).toBeGreaterThan(0); // шорт заплатив
  });

  it('вихід за день ДО розблокування (exitDaysAfter = −1)', () => {
    const { perps, btc } = scenario2((_, b) => b, (_, a) => a);
    const t = run(perps, btc, {}, new Map(), { ...uSpread, exitDaysAfter: -1 }).trades[0]!;
    expect(t.exitReason).toBe('rule');
    expect(t.exitTime).toBe(D0 + 109 * DAY_MS);
  });

  it('розмір позиції в режимі spread рахується від spreadStopPct', () => {
    const { perps, btc } = scenario2((_, b) => b, (_, a) => a);
    expect(run(perps, btc, {}, new Map(), { ...uSpread, spreadStopPct: 10 }).trades[0]!.notional).toBeCloseTo(400, 6);
  });
});
