/**
 * Історія фандингу USDⓈ-M перпетуалів.
 * Основне джерело — REST GET /fapi/v1/fundingRate (зберігаємо в локальний CSV),
 * запасне — місячні архіви fundingRate на data.binance.vision.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Config } from '../config.js';
import type { FundingRate } from '../types.js';
import { log } from '../util/log.js';
import { monthsBetween, toMs } from '../util/time.js';
import { downloadFundingArchive } from './download.js';

export const FAPI_BASE = 'https://fapi.binance.com';

export function fundingFile(dataDir: string, symbol: string): string {
  return join(dataDir, 'futures', 'fundingRate', `${symbol}.csv`);
}

export async function fetchFundingRest(symbol: string, startTime: number, endTime = Date.now()): Promise<FundingRate[]> {
  const out: FundingRate[] = [];
  let from = startTime;
  for (;;) {
    const url = `${FAPI_BASE}/fapi/v1/fundingRate?symbol=${symbol}&startTime=${from}&endTime=${endTime}&limit=1000`;
    const res = await fetch(url);
    if (res.status === 429 || res.status === 418) {
      await new Promise((r) => setTimeout(r, 60_000));
      continue;
    }
    if (!res.ok) throw new Error(`fundingRate ${symbol}: HTTP ${res.status}`);
    const rows = (await res.json()) as Array<{ fundingTime: number; fundingRate: string }>;
    for (const r of rows) out.push({ time: toMs(Number(r.fundingTime)), rate: Number(r.fundingRate) });
    if (rows.length < 1000) break;
    from = (rows[rows.length - 1] as { fundingTime: number }).fundingTime + 1;
    await new Promise((r) => setTimeout(r, 250)); // ліміт ваги API
  }
  return out;
}

export function writeFunding(file: string, rates: FundingRate[]): void {
  mkdirSync(dirname(file), { recursive: true });
  const uniq = new Map<number, number>();
  for (const r of rates) uniq.set(r.time, r.rate);
  const lines = [...uniq.entries()].sort((a, b) => a[0] - b[0]).map(([t, r]) => `${t},${r}`);
  writeFileSync(file, `time,rate\n${lines.join('\n')}\n`);
}

export function readFunding(file: string): FundingRate[] {
  if (!existsSync(file)) return [];
  const out: FundingRate[] = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const [t, r] = line.split(',');
    if (!t || !/^\d+$/.test(t) || r === undefined) continue;
    out.push({ time: toMs(Number(t)), rate: Number(r) });
  }
  return out.sort((a, b) => a.time - b.time);
}

export async function downloadFunding(cfg: Config, symbols: string[], endMonth: string): Promise<void> {
  const start = Date.parse(`${cfg.data.startMonth}-01T00:00:00Z`);
  for (const symbol of symbols) {
    const file = fundingFile(cfg.data.dir, symbol);
    const existing = readFunding(file);
    const from = existing.length ? (existing[existing.length - 1] as FundingRate).time + 1 : start;
    let fresh: FundingRate[] = [];
    try {
      fresh = await fetchFundingRest(symbol, from);
    } catch (e) {
      log.warn(`REST фандинг ${symbol} недоступний (${(e as Error).message}), беру архів`);
      const rows = await downloadFundingArchive(cfg, symbol, monthsBetween(cfg.data.startMonth, endMonth));
      fresh = rows.map((l) => {
        const [t, r] = l.split(',');
        return { time: toMs(Number(t)), rate: Number(r) };
      });
    }
    writeFunding(file, [...existing, ...fresh]);
    log.info(`фандинг ${symbol}: +${fresh.length}`);
  }
}

/** Сума фандингу для позиції за період (from, to]. Додатне значення = позиція ПЛАТИТЬ. */
export function fundingPaid(rates: FundingRate[], side: 'long' | 'short', notional: number, from: number, to: number): number {
  let paid = 0;
  for (const r of rates) {
    if (r.time <= from) continue;
    if (r.time > to) break;
    // при додатній ставці лонг платить шорту
    paid += side === 'long' ? notional * r.rate : -notional * r.rate;
  }
  return paid;
}

/** Остання відома ставка на момент t (без зазирання в майбутнє) */
export function lastFundingAt(rates: FundingRate[], t: number): FundingRate | undefined {
  let lo = 0;
  let hi = rates.length - 1;
  let ans: FundingRate | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = rates[mid] as FundingRate;
    if (r.time <= t) {
      ans = r;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}
