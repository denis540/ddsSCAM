/**
 * Стратегія A «Розблокування».
 * Шорт альткоїна за N днів до великого розблокування + лонг BTCUSDT на β × розмір шорту.
 * Чисті функції без вводу-виводу: однаково викликаються бектестом і живим ботом.
 */
import type { Category, UnlockConfig } from '../config.js';
import { candleAt } from '../data/load.js';
import { lastFundingAt } from '../data/funding.js';
import { avgQuoteVolume, beta, historyDays } from '../indicators.js';
import type { FundingRate, Series, UnlockEvent } from '../types.js';
import { DAY_MS, dayStart } from '../util/time.js';

export type UnlockParams = Pick<
  UnlockConfig,
  | 'minUnlockPctOfSupply'
  | 'categories'
  | 'entryDaysBefore'
  | 'exitDaysAfter'
  | 'stopPct'
  | 'betaLookbackDays'
  | 'minHistoryDays'
  | 'minAvgDailyQuoteVolume'
  | 'volumeLookbackDays'
  | 'maxFundingAgainstShortPct'
  | 'maxConcurrent'
  | 'riskPerTradePct'
  | 'leverage'
>;

export interface UnlockMarket {
  perps: Map<string, Series>;
  btc: Series;
  funding: Map<string, FundingRate[]>;
}

export interface UnlockEntryIntent {
  event: UnlockEvent;
  symbol: string;
  shortNotional: number;
  hedgeNotional: number;
  beta: number;
  stopPct: number;
  exitDay: number;
}

export type RejectReason =
  | 'no-perp'
  | 'short-history'
  | 'low-volume'
  | 'funding-against-short'
  | 'no-beta'
  | 'max-concurrent'
  | 'already-open'
  | 'liquidation-too-close'
  | 'gap';

/** Підтримувальна маржа для оцінки ціни ліквідації (консервативно; реальну беремо з біржі). */
export const MAINT_MARGIN_RATE = 0.01;

export function qualifies(ev: UnlockEvent, p: Pick<UnlockParams, 'minUnlockPctOfSupply' | 'categories'>): boolean {
  return ev.pctOfCirculating >= p.minUnlockPctOfSupply && (p.categories as Category[]).includes(ev.category);
}

/** День (openTime свічки), на відкритті якого відкриваємо шорт. */
export function entryFillDay(ev: UnlockEvent, p: Pick<UnlockParams, 'entryDaysBefore'>): number {
  return dayStart(ev.time) - p.entryDaysBefore * DAY_MS;
}

/** Перший день, на відкритті якого минуло >= exitDaysAfter діб від події. */
export function exitFillDay(ev: UnlockEvent, p: Pick<UnlockParams, 'exitDaysAfter'>): number {
  const t = ev.time + p.exitDaysAfter * DAY_MS;
  const d = dayStart(t);
  return d === t ? d : d + DAY_MS;
}

/** Оцінка ціни ліквідації ізольованого шорту. */
export function liquidationPriceShort(entry: number, leverage: number, mmr = MAINT_MARGIN_RATE): number {
  return entry * (1 + 1 / leverage - mmr);
}

/** Правило: ліквідація не ближче, ніж 2 × відстань до стопу. */
export function liquidationOk(entry: number, stopPct: number, liqPrice: number): boolean {
  const stopDist = entry * (stopPct / 100);
  return liqPrice - entry >= 2 * stopDist;
}

export function positionSize(capital: number, p: Pick<UnlockParams, 'riskPerTradePct' | 'stopPct'>): number {
  const risk = capital * (p.riskPerTradePct / 100);
  return risk / (p.stopPct / 100);
}

/**
 * Сигнали входу за закриттям дня `t` (дані лише до кінця t).
 * Повертає події, вхід за якими має відбутися на відкритті дня `fillDay`
 * (зазвичай t+1; для перевірки затримки — t+2 при тому ж t).
 */
export function selectEntries(args: {
  t: number;
  fillDay: number;
  events: UnlockEvent[];
  market: UnlockMarket;
  params: UnlockParams;
  capital: number;
  openSymbols: Set<string>;
  /** скільки позицій буде відкрито на момент входу */
  openCount: number;
  /** зсув: подія «очікує» вхід на fillDay - entryDelayDays */
  entryDelayDays?: number;
}): { intents: UnlockEntryIntent[]; rejected: Array<{ event: UnlockEvent; reason: RejectReason }> } {
  const { t, events, market, params: p } = args;
  const delay = args.entryDelayDays ?? 0;
  const intents: UnlockEntryIntent[] = [];
  const rejected: Array<{ event: UnlockEvent; reason: RejectReason }> = [];

  const due = events
    .filter((ev) => qualifies(ev, p) && entryFillDay(ev, p) + delay * DAY_MS === args.fillDay)
    // при нестачі слотів — найбільші розблокування першими
    .sort((a, b) => b.pctOfCirculating - a.pctOfCirculating || a.symbol.localeCompare(b.symbol));

  let slots = p.maxConcurrent - args.openCount;
  const taken = new Set(args.openSymbols);
  for (const ev of due) {
    const reject = (reason: RejectReason) => rejected.push({ event: ev, reason });
    const s = market.perps.get(ev.symbol);
    if (!s) {
      reject('no-perp');
      continue;
    }
    if (taken.has(ev.symbol)) {
      reject('already-open');
      continue;
    }
    if (!candleAt(s, t)) {
      reject('gap');
      continue;
    }
    if (historyDays(s, t) < p.minHistoryDays) {
      reject('short-history');
      continue;
    }
    if (avgQuoteVolume(s, t, p.volumeLookbackDays) < p.minAvgDailyQuoteVolume) {
      reject('low-volume');
      continue;
    }
    // Шорт платить, коли ставка від'ємна. Беремо останню відому ставку до кінця дня t.
    const fr = lastFundingAt(market.funding.get(ev.symbol) ?? [], t + DAY_MS - 1);
    if (fr && -fr.rate * 100 > p.maxFundingAgainstShortPct) {
      reject('funding-against-short');
      continue;
    }
    const b = beta(s, market.btc, t, p.betaLookbackDays);
    if (b === null) {
      reject('no-beta');
      continue;
    }
    const ref = candleAt(s, t)!.close;
    if (!liquidationOk(ref, p.stopPct, liquidationPriceShort(ref, p.leverage))) {
      reject('liquidation-too-close');
      continue;
    }
    if (slots <= 0) {
      reject('max-concurrent');
      continue;
    }
    const shortNotional = positionSize(args.capital, p);
    intents.push({
      event: ev,
      symbol: ev.symbol,
      shortNotional,
      hedgeNotional: b * shortNotional,
      beta: b,
      stopPct: p.stopPct,
      exitDay: exitFillDay(ev, p),
    });
    taken.add(ev.symbol);
    slots--;
  }
  return { intents, rejected };
}

export function stopPriceShort(entry: number, stopPct: number): number {
  return entry * (1 + stopPct / 100);
}
