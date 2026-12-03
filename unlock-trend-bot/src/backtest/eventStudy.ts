/**
 * Event study: як у середньому рухається альткоїн ВІДНОСНО BTC навколо розблокування.
 *
 * Для кожної події:
 *   β рахується за `betaLookbackDays` днів, що закінчуються ДО початку вікна (день −pre−1), щоб саме вікно
 *   не впливало на β;
 *   надлишкова дохідність дня d: AR_d = r_alt(d) − β · r_btc(d) (close-to-close);
 *   CAR_k = сума AR від дня −pre до дня k (день 0 — доба, в яку відбувається розблокування).
 *
 * Далі середній CAR по групах (категорія, розмір) і t-статистика, а також таблиця
 * «вхід за e днів → вихід на день x»: середній результат шорту пари мінус приблизні витрати.
 * Це дає відповідь «де саме падає ціна» до того, як підбирати параметри сіткою.
 */
import type { UnlockConfig } from '../config.js';
import { candleAt } from '../data/load.js';
import { avgQuoteVolume, beta, historyDays } from '../indicators.js';
import type { UnlockMarket } from '../strategies/unlock.js';
import type { UnlockEvent } from '../types.js';
import { DAY_MS, dayStart } from '../util/time.js';

export interface EventPath {
  event: UnlockEvent;
  beta: number;
  /** car[i] = CAR на день offset = i − pre; car[0] відповідає дню −pre */
  car: number[];
}

export interface StudyOptions {
  pre: number;
  post: number;
  betaLookbackDays: number;
  /** фільтр торгованості на день −pre−1 (як у стратегії) */
  minAvgDailyQuoteVolume: number;
  volumeLookbackDays: number;
  minHistoryDays: number;
}

export interface StudyResult {
  paths: EventPath[];
  dropped: Array<{ event: UnlockEvent; reason: string }>;
  pre: number;
  post: number;
}

export function eventPaths(events: UnlockEvent[], market: UnlockMarket, o: StudyOptions): StudyResult {
  const paths: EventPath[] = [];
  const dropped: StudyResult['dropped'] = [];
  for (const ev of events) {
    const s = market.perps.get(ev.symbol);
    if (!s) {
      dropped.push({ event: ev, reason: 'немає перпетуалу' });
      continue;
    }
    const e0 = dayStart(ev.time);
    const asOf = e0 - (o.pre + 1) * DAY_MS; // останній день перед вікном
    if (historyDays(s, asOf) < o.minHistoryDays) {
      dropped.push({ event: ev, reason: 'коротка історія' });
      continue;
    }
    if (avgQuoteVolume(s, asOf, o.volumeLookbackDays) < o.minAvgDailyQuoteVolume) {
      dropped.push({ event: ev, reason: 'малий обіг' });
      continue;
    }
    const b = beta(s, market.btc, asOf, o.betaLookbackDays);
    if (b === null) {
      dropped.push({ event: ev, reason: 'немає β' });
      continue;
    }
    const car: number[] = [];
    let cum = 0;
    let ok = true;
    for (let k = -o.pre; k <= o.post; k++) {
      const d = e0 + k * DAY_MS;
      const a1 = candleAt(s, d);
      const a0 = candleAt(s, d - DAY_MS);
      const b1 = candleAt(market.btc, d);
      const b0 = candleAt(market.btc, d - DAY_MS);
      if (!a1 || !a0 || !b1 || !b0) {
        ok = false;
        break;
      }
      cum += a1.close / a0.close - 1 - b * (b1.close / b0.close - 1);
      car.push(cum);
    }
    if (!ok) {
      dropped.push({ event: ev, reason: 'пропуск свічок у вікні' });
      continue;
    }
    paths.push({ event: ev, beta: b, car });
  }
  return { paths, dropped, pre: o.pre, post: o.post };
}

export interface Stat {
  n: number;
  mean: number;
  median: number;
  t: number;
  winRate: number;
}

export function stat(xs: number[]): Stat {
  const n = xs.length;
  if (!n) return { n: 0, mean: NaN, median: NaN, t: NaN, winRate: NaN };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  const sd = n > 1 ? Math.sqrt(xs.reduce((a, b) => a + (b - mean) ** 2, 0) / (n - 1)) : NaN;
  const sorted = [...xs].sort((a, b) => a - b);
  const median = n % 2 ? (sorted[(n - 1) / 2] as number) : ((sorted[n / 2 - 1] as number) + (sorted[n / 2] as number)) / 2;
  return { n, mean, median, t: sd > 0 ? mean / (sd / Math.sqrt(n)) : NaN, winRate: xs.filter((x) => x > 0).length / n };
}

/** CAR на день offset (−pre…post); на день −pre−1 CAR = 0 */
export function carAt(p: EventPath, pre: number, offset: number): number {
  if (offset < -pre) return 0;
  return p.car[offset + pre] as number;
}

/**
 * Результат шорту пари (у частках від розміру шорту) для входу на відкритті дня −entry
 * і виходу на відкритті дня виходу стратегії (як exitFillDay):
 *   вхід на відкритті −e ≈ закриття −e−1;
 *   вихід x ≥ 0 (подія всередині доби) → відкриття x+1 ≈ закриття x;
 *   вихід x < 0 → відкриття x ≈ закриття x−1.
 */
export function shortReturn(p: EventPath, pre: number, entry: number, exit: number): number {
  const startOff = -entry - 1;
  const endOff = exit >= 0 ? exit : exit - 1;
  return -(carAt(p, pre, endOff) - carAt(p, pre, startOff));
}

/** Приблизні витрати на коло (обидві ноги, обидва боки), у частках від розміру шорту; без фандингу */
export function roundTripCost(costs: UnlockConfig['costs'], b: number): number {
  const f = costs.feePct / 100;
  return 2 * (f + costs.altSlippagePct / 100) + 2 * b * (f + costs.btcSlippagePct / 100);
}

export type GroupKey = string;

export function groupOf(ev: UnlockEvent): GroupKey[] {
  const size = ev.pctOfCirculating < 1 ? '<1%' : ev.pctOfCirculating < 2 ? '1–2%' : '≥2%';
  return ['усі', `кат:${ev.category}`, `розмір:${size}`];
}

export function summarize(res: StudyResult, offsets: number[]): Map<GroupKey, Map<number, Stat>> {
  const groups = new Map<GroupKey, EventPath[]>();
  for (const p of res.paths) {
    for (const g of groupOf(p.event)) groups.set(g, [...(groups.get(g) ?? []), p]);
  }
  const out = new Map<GroupKey, Map<number, Stat>>();
  for (const [g, ps] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
    out.set(g, new Map(offsets.map((o) => [o, stat(ps.map((p) => carAt(p, res.pre, o)))])));
  }
  return out;
}

export function windowTable(
  res: StudyResult,
  entries: number[],
  exits: number[],
  costs: UnlockConfig['costs'],
  filter: (ev: UnlockEvent) => boolean = () => true,
): Array<{ entry: number; exit: number; gross: Stat; net: Stat }> {
  const ps = res.paths.filter((p) => filter(p.event));
  const rows: Array<{ entry: number; exit: number; gross: Stat; net: Stat }> = [];
  for (const e of entries) {
    if (e > res.pre - 1) continue;
    for (const x of exits) {
      if (x > res.post) continue;
      if ((x < 0 ? x : x + 1) <= -e) continue; // вихід не пізніше входу
      const g = ps.map((p) => shortReturn(p, res.pre, e, x));
      const n = ps.map((p, i) => (g[i] as number) - roundTripCost(costs, p.beta));
      rows.push({ entry: e, exit: x, gross: stat(g), net: stat(n) });
    }
  }
  return rows;
}

const pct = (x: number) => (Number.isFinite(x) ? `${(x * 100).toFixed(2)}%` : '—');
const num = (x: number) => (Number.isFinite(x) ? x.toFixed(2) : '—');

export function formatStudy(
  res: StudyResult,
  offsets: number[],
  table: ReturnType<typeof windowTable>,
  minGroupN = 5,
): string {
  const lines: string[] = [];
  lines.push(`Подій у вибірці: ${res.paths.length}, відкинуто: ${res.dropped.length}`);
  const reasons = new Map<string, number>();
  for (const d of res.dropped) reasons.set(d.reason, (reasons.get(d.reason) ?? 0) + 1);
  if (reasons.size) lines.push(`  причини: ${[...reasons].map(([r, n]) => `${r} ${n}`).join(', ')}`);
  lines.push('');
  lines.push('Середній CAR (альт − β·BTC, наростаючим підсумком від дня −' + res.pre + '); від\'ємне = альт слабший за BTC');
  lines.push(`${'група'.padEnd(18)}${'n'.padStart(5)}  ${offsets.map((o) => `d${o >= 0 ? '+' : ''}${o}`.padStart(9)).join('')}`);
  for (const [g, m] of summarize(res, offsets)) {
    const n = m.get(offsets[0] as number)?.n ?? 0;
    if (n < minGroupN) continue;
    lines.push(`${g.padEnd(18)}${String(n).padStart(5)}  ${offsets.map((o) => pct(m.get(o)!.mean).padStart(9)).join('')}`);
    lines.push(`${'  t-стат'.padEnd(18)}${''.padStart(5)}  ${offsets.map((o) => num(m.get(o)!.t).padStart(9)).join('')}`);
  }
  lines.push('');
  lines.push('Шорт пари: вхід за e днів до події → вихід (x<0 — до події, x≥0 — після). Чисто = мінус комісії й проковзування, БЕЗ фандингу.');
  lines.push(`${'вхід'.padStart(5)}${'вихід'.padStart(7)}${'n'.padStart(5)}${'валово'.padStart(10)}${'чисто'.padStart(10)}${'медіана'.padStart(10)}${'t'.padStart(7)}${'виграш'.padStart(9)}`);
  for (const r of table) {
    lines.push(
      `${String(r.entry).padStart(5)}${String(r.exit).padStart(7)}${String(r.net.n).padStart(5)}${pct(r.gross.mean).padStart(10)}${pct(r.net.mean).padStart(10)}${pct(r.net.median).padStart(10)}${num(r.net.t).padStart(7)}${pct(r.net.winRate).padStart(9)}`,
    );
  }
  lines.push('');
  lines.push(
    `Увага: це ${table.length} варіантів на одних і тих самих подіях. При стількох порівняннях |t| < ~2.5 легко отримати випадково.`,
    'Вибирайте вікно, де ефект стабільний для сусідніх значень, а не найкращий рядок. Підтвердження — лише на validation.',
  );
  return lines.join('\n');
}

export function pathsCsv(res: StudyResult): string {
  const head = ['token', 'symbol', 'event_utc', 'pct_circulating', 'category', 'beta'];
  for (let k = -res.pre; k <= res.post; k++) head.push(`car_d${k}`);
  const rows = res.paths.map((p) =>
    [p.event.token, p.event.symbol, new Date(p.event.time).toISOString(), p.event.pctOfCirculating, p.event.category, p.beta.toFixed(4), ...p.car.map((x) => x.toFixed(6))].join(','),
  );
  return `${head.join(',')}\n${rows.join('\n')}\n`;
}
