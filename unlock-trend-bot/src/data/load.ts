/**
 * Читання й вирівнювання за часом.
 *  - усі часи → UTC мс (нові спот-архіви в мікросекундах);
 *  - дублі прибираємо, пропуски логуємо; на днях-пропусках угод не робимо.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Category } from '../config.js';
import type { Candle, Series, UnlockEvent } from '../types.js';
import { log } from '../util/log.js';
import { DAY_MS, dayStart, parseDate, toMs } from '../util/time.js';
import { localKlineDir, type Market } from './download.js';

export function parseKlineCsv(text: string): Candle[] {
  const out: Candle[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line || !/^\d/.test(line)) continue; // заголовок у нових ф'ючерсних файлах
    const c = line.split(',');
    if (c.length < 8) continue;
    out.push({
      openTime: toMs(Number(c[0])),
      open: Number(c[1]),
      high: Number(c[2]),
      low: Number(c[3]),
      close: Number(c[4]),
      volume: Number(c[5]),
      quoteVolume: Number(c[7]),
    });
  }
  return out;
}

export interface BuildStats {
  duplicates: number;
  gaps: number[];
}

/** Сортує, прибирає дублі, нормалізує openTime до початку доби, рахує пропуски. */
export function buildSeries(symbol: string, raw: Candle[]): Series & { stats: BuildStats } {
  const byDay = new Map<number, Candle>();
  let duplicates = 0;
  for (const c of raw) {
    if (![c.open, c.high, c.low, c.close].every((v) => Number.isFinite(v) && v > 0)) continue;
    const d = dayStart(c.openTime);
    if (byDay.has(d)) duplicates++;
    byDay.set(d, { ...c, openTime: d });
  }
  const candles = [...byDay.values()].sort((a, b) => a.openTime - b.openTime);
  const gaps: number[] = [];
  for (let i = 1; i < candles.length; i++) {
    const prev = (candles[i - 1] as Candle).openTime;
    const cur = (candles[i] as Candle).openTime;
    for (let t = prev + DAY_MS; t < cur; t += DAY_MS) gaps.push(t);
  }
  const index = new Map<number, number>();
  candles.forEach((c, i) => index.set(c.openTime, i));
  return { symbol, candles, index, gaps, stats: { duplicates, gaps } };
}

export function loadSeries(dataDir: string, market: Market, symbol: string): Series | null {
  const dir = localKlineDir(dataDir, market, symbol);
  if (!existsSync(dir)) return null;
  const raw: Candle[] = [];
  for (const f of readdirSync(dir).filter((f) => f.endsWith('.csv')).sort()) {
    raw.push(...parseKlineCsv(readFileSync(join(dir, f), 'utf8')));
  }
  if (!raw.length) return null;
  const s = buildSeries(symbol, raw);
  if (s.stats.duplicates) log.warn(`${market}/${symbol}: дублів свічок ${s.stats.duplicates}`);
  if (s.stats.gaps.length) log.warn(`${market}/${symbol}: пропусків днів ${s.stats.gaps.length}`);
  return s;
}

export function loadAll(dataDir: string, market: Market, symbols: string[]): Map<string, Series> {
  const out = new Map<string, Series>();
  for (const s of symbols) {
    const series = loadSeries(dataDir, market, s);
    if (series) out.set(s, series);
  }
  return out;
}

/** Свічка за днем або undefined, якщо день — пропуск. */
export function candleAt(s: Series, day: number): Candle | undefined {
  const i = s.index.get(day);
  return i === undefined ? undefined : s.candles[i];
}

/**
 * Останні n свічок, що ЗАКРИЛИСЯ не пізніше кінця дня `day` (включно з day).
 * Це єдиний спосіб для стратегій отримувати історію — так зазирнути в майбутнє неможливо.
 */
export function historyUpTo(s: Series, day: number, n: number): Candle[] {
  const idx = lastIndexAtOrBefore(s, day);
  if (idx < 0) return [];
  return s.candles.slice(Math.max(0, idx - n + 1), idx + 1);
}

export function lastIndexAtOrBefore(s: Series, day: number): number {
  let lo = 0;
  let hi = s.candles.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if ((s.candles[mid] as Candle).openTime <= day) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/** Обрізає ряд так, ніби ми живемо в кінці дня `day` (для тестів на «майбутнє»). */
export function truncateSeries(s: Series, day: number): Series {
  const idx = lastIndexAtOrBefore(s, day);
  const candles = s.candles.slice(0, idx + 1);
  const index = new Map<number, number>();
  candles.forEach((c, i) => index.set(c.openTime, i));
  return { symbol: s.symbol, candles, index, gaps: s.gaps.filter((g) => g <= day) };
}

// ---------------- unlocks.csv ----------------

const CATEGORY_ALIASES: Record<string, Category> = {
  team: 'team',
  'core contributors': 'team',
  founders: 'team',
  advisors: 'team',
  investors: 'investors',
  investor: 'investors',
  'private sale': 'investors',
  'seed': 'investors',
  ecosystem: 'ecosystem',
  community: 'ecosystem',
  treasury: 'ecosystem',
  foundation: 'ecosystem',
};

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (const ch of line) {
    if (ch === '"') q = !q;
    else if (ch === ',' && !q) {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out.map((s) => s.trim());
}

/**
 * Формат: token,symbol,time_utc,amount_usd,pct_circulating,category
 * time_utc — ISO 8601 (2025-03-16T12:00:00Z) або мс. pct_circulating у відсотках.
 * Рядки, що починаються з '#', — коментарі.
 */
export function parseUnlocksCsv(text: string): UnlockEvent[] {
  const lines = text.split(/\r?\n/).filter((l) => l.trim() && !l.trim().startsWith('#'));
  if (!lines.length) return [];
  const header = splitCsvLine(lines[0] as string).map((h) => h.toLowerCase());
  const col = (name: string): number => {
    const i = header.indexOf(name);
    if (i < 0) throw new Error(`unlocks.csv: немає колонки ${name}`);
    return i;
  };
  const iT = col('token');
  const iS = col('symbol');
  const iTime = col('time_utc');
  const iAmt = col('amount_usd');
  const iPct = col('pct_circulating');
  const iCat = col('category');
  const out: UnlockEvent[] = [];
  lines.slice(1).forEach((line, n) => {
    const c = splitCsvLine(line);
    const catRaw = (c[iCat] ?? '').toLowerCase();
    const category = CATEGORY_ALIASES[catRaw];
    if (!category) throw new Error(`unlocks.csv рядок ${n + 2}: невідома категорія "${c[iCat]}"`);
    const timeRaw = c[iTime] ?? '';
    const time = /^\d+$/.test(timeRaw) ? toMs(Number(timeRaw)) : parseDate(timeRaw);
    let symbol = (c[iS] ?? '').toUpperCase();
    if (!symbol.endsWith('USDT')) symbol = `${symbol}USDT`;
    out.push({
      token: c[iT] ?? '',
      symbol,
      time,
      amountUsd: Number(c[iAmt]),
      pctOfCirculating: Number(c[iPct]),
      category,
    });
  });
  return out.sort((a, b) => a.time - b.time);
}

export function loadUnlocks(dataDir: string): UnlockEvent[] {
  const f = join(dataDir, 'unlocks.csv');
  if (!existsSync(f)) return [];
  return parseUnlocksCsv(readFileSync(f, 'utf8'));
}
