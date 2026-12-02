/**
 * Завантаження й перевірка архівів data.binance.vision.
 *  - денні свічки споту (стратегія B) і USDⓈ-M перпетуалів (стратегія A);
 *  - місячні zip + перевірка .CHECKSUM (SHA-256);
 *  - список символів береться з лістингу S3, тож делістнуті монети теж потрапляють у дані
 *    (інакше тест буде завищений через survivorship bias).
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import type { Config } from '../config.js';
import { log } from '../util/log.js';
import { monthsBetween } from '../util/time.js';

export type Market = 'spot' | 'futures';

const S3_LIST = 'https://s3-ap-northeast-1.amazonaws.com/data.binance.vision';

export function archivePrefix(market: Market): string {
  return market === 'spot' ? 'data/spot' : 'data/futures/um';
}

export function klineKey(market: Market, symbol: string, month: string): string {
  return `${archivePrefix(market)}/monthly/klines/${symbol}/1d/${symbol}-1d-${month}.zip`;
}

export function dailyKlineKey(market: Market, symbol: string, day: string): string {
  return `${archivePrefix(market)}/daily/klines/${symbol}/1d/${symbol}-1d-${day}.zip`;
}

function daysOfMonth(month: string): string[] {
  const [y, m] = month.split('-').map(Number) as [number, number];
  const n = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return Array.from({ length: n }, (_, i) => `${month}-${String(i + 1).padStart(2, '0')}`);
}

export function fundingKey(symbol: string, month: string): string {
  return `data/futures/um/monthly/fundingRate/${symbol}/${symbol}-fundingRate-${month}.zip`;
}

export function localKlineDir(dataDir: string, market: Market, symbol: string): string {
  return join(dataDir, market, 'klines', '1d', symbol);
}

export function sha256(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** Розбирає вміст .CHECKSUM: "<hex>  <filename>" */
export function parseChecksum(text: string): string {
  const hex = text.trim().split(/\s+/)[0] ?? '';
  if (!/^[0-9a-f]{64}$/i.test(hex)) throw new Error(`Некоректний CHECKSUM: ${text.slice(0, 80)}`);
  return hex.toLowerCase();
}

export function verifyChecksum(zip: Uint8Array, checksumText: string): boolean {
  return sha256(zip) === parseChecksum(checksumText);
}

async function fetchWithRetry(url: string, tries = 4): Promise<Response> {
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await fetch(url);
      if (res.status === 404) return res;
      if (res.ok) return res;
      if (res.status === 403) throw new Error(`HTTP 403 ${url}`);
      lastErr = new Error(`HTTP ${res.status} ${url}`);
    } catch (e) {
      lastErr = e;
    }
    await new Promise((r) => setTimeout(r, 500 * 2 ** i));
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

/** Адреси, що вже відмовили в цьому процесі (не витрачаємо час на повтори) */
const deadBases = new Set<string>();

/** Пробує кожну базову адресу по черзі (основний домен, потім дзеркало S3). */
async function fetchArchive(bases: string[], key: string): Promise<Uint8Array | null> {
  let lastErr: unknown;
  const alive = bases.filter((b) => !deadBases.has(b));
  for (const base of alive.length ? alive : bases) {
    try {
      const res = await fetchWithRetry(`${base}/${key}`, alive.length > 1 && base === alive[0] ? 2 : 4);
      if (res.status === 404) return null;
      return new Uint8Array(await res.arrayBuffer());
    } catch (e) {
      lastErr = e;
      if (base !== bases[bases.length - 1] && !deadBases.has(base)) {
        deadBases.add(base);
        log.warn(`${base} недоступний (${(e as Error).message}), перемикаюсь на дзеркало`);
      }
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}

async function fetchText(bases: string[], key: string): Promise<string | null> {
  const buf = await fetchArchive(bases, key);
  return buf ? new TextDecoder().decode(buf) : null;
}

/** Лістинг S3 з пагінацією. Повертає або "папки" (CommonPrefixes), або ключі файлів. */
export async function s3List(prefix: string, kind: 'prefixes' | 'keys'): Promise<string[]> {
  const out: string[] = [];
  let marker = '';
  for (;;) {
    const url = `${S3_LIST}?delimiter=/&prefix=${encodeURIComponent(prefix)}${marker ? `&marker=${encodeURIComponent(marker)}` : ''}`;
    const res = await fetchWithRetry(url);
    if (!res.ok) throw new Error(`S3 лістинг: HTTP ${res.status}`);
    const xml = await res.text();
    const re = kind === 'prefixes' ? /<Prefix>([^<]+)<\/Prefix><\/CommonPrefixes>/g : /<Key>([^<]+)<\/Key>/g;
    for (const m of xml.matchAll(re)) out.push(m[1] as string);
    const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
    if (!truncated) break;
    const next = /<NextMarker>([^<]+)<\/NextMarker>/.exec(xml)?.[1] ?? out[out.length - 1];
    if (!next || next === marker) break;
    marker = next;
  }
  return out;
}

const LEVERAGED = /(UP|DOWN|BULL|BEAR)$/;

export function filterSymbols(symbols: string[], quote: string, excludeBases: string[]): string[] {
  const ex = new Set(excludeBases.map((s) => s.toUpperCase()));
  return symbols
    .filter((s) => s.endsWith(quote))
    .filter((s) => {
      const base = s.slice(0, -quote.length);
      return base.length > 0 && !ex.has(base) && !LEVERAGED.test(base);
    })
    .sort();
}

export async function listArchiveSymbols(market: Market, cfg: Config): Promise<string[]> {
  const prefixes = await s3List(`${archivePrefix(market)}/monthly/klines/`, 'prefixes');
  const syms = prefixes.map((p) => p.split('/').filter(Boolean).pop() as string);
  return filterSymbols(syms, cfg.data.quoteAsset, cfg.data.excludeBases);
}

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const item = items[i++] as T;
      await fn(item);
    }
  });
  await Promise.all(workers);
}

export interface DownloadStats {
  files: number;
  skipped: number;
  checksumFailed: string[];
  missing: number;
}

/** Завантажує один місячний zip, перевіряє CHECKSUM і зберігає CSV. */
export async function downloadVerified(
  bases: string[],
  key: string,
  outFile: string,
  stats: DownloadStats,
): Promise<void> {
  if (existsSync(outFile)) {
    stats.skipped++;
    return;
  }
  const [zip, check] = await Promise.all([fetchArchive(bases, key), fetchText(bases, `${key}.CHECKSUM`)]);
  if (!zip) {
    stats.missing++;
    return;
  }
  if (!check || !verifyChecksum(zip, check)) {
    stats.checksumFailed.push(key);
    log.error(`CHECKSUM не збігся: ${key}`);
    return;
  }
  const files = unzipSync(zip);
  const csv = Object.values(files)[0];
  if (!csv) throw new Error(`Порожній архів: ${key}`);
  writeFileSync(outFile, csv);
  stats.files++;
}

export async function downloadKlines(
  cfg: Config,
  market: Market,
  opts: { symbols?: string[]; endMonth: string; concurrency?: number },
): Promise<DownloadStats> {
  const stats: DownloadStats = { files: 0, skipped: 0, checksumFailed: [], missing: 0 };
  const symbols = opts.symbols ?? (await listArchiveSymbols(market, cfg));
  log.info(`${market}: ${symbols.length} символів`);
  await pool(symbols, opts.concurrency ?? 6, async (symbol) => {
    // список місяців, що реально є в архіві для символу
    let keys: string[];
    try {
      keys = (await s3List(`${archivePrefix(market)}/monthly/klines/${symbol}/1d/`, 'keys')).filter((k) => k.endsWith('.zip'));
    } catch (e) {
      log.warn(`Лістинг ${symbol} не вдався, пропускаю`, e);
      return;
    }
    const dir = localKlineDir(cfg.data.dir, market, symbol);
    mkdirSync(dir, { recursive: true });
    const months = new Set<string>();
    for (const key of keys) {
      const month = /(\d{4}-\d{2})\.zip$/.exec(key)?.[1];
      if (!month || month < cfg.data.startMonth || month > opts.endMonth) continue;
      months.add(month);
      await downloadVerified(cfg.data.archiveBaseUrls, key, join(dir, `${symbol}-1d-${month}.csv`), stats);
    }
    // свіжі місяці, для яких місячного архіву ще немає, добираємо денними архівами
    const last = [...months].sort().pop();
    if (last && last < opts.endMonth) {
      for (const month of monthsBetween(last, opts.endMonth).slice(1)) {
        for (const day of daysOfMonth(month)) {
          if (Date.parse(`${day}T00:00:00Z`) >= Date.now() - 86_400_000) break;
          await downloadVerified(cfg.data.archiveBaseUrls, dailyKlineKey(market, symbol, day), join(dir, `${symbol}-1d-${day}.csv`), stats);
        }
      }
    }
  });
  return stats;
}

/** Архівний фандинг (запасний варіант до REST /fapi/v1/fundingRate) */
export async function downloadFundingArchive(cfg: Config, symbol: string, months: string[]): Promise<string[]> {
  const rows: string[] = [];
  for (const month of months) {
    const key = fundingKey(symbol, month);
    const zip = await fetchArchive(cfg.data.archiveBaseUrls, key);
    if (!zip) continue;
    const check = await fetchText(cfg.data.archiveBaseUrls, `${key}.CHECKSUM`);
    if (!check || !verifyChecksum(zip, check)) {
      log.error(`CHECKSUM фандингу не збігся: ${key}`);
      continue;
    }
    const csv = new TextDecoder().decode(Object.values(unzipSync(zip))[0]);
    for (const line of csv.split(/\r?\n/)) {
      const [t, , rate] = line.split(',');
      if (!t || !/^\d+$/.test(t) || rate === undefined) continue;
      rows.push(`${t},${rate}`);
    }
  }
  return rows;
}

export function localSymbols(dataDir: string, market: Market): string[] {
  const dir = join(dataDir, market, 'klines', '1d');
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort();
}
