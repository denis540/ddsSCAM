/**
 * Симуляція угод на денних свічках.
 *  - сигнал рахуємо за закриттям дня t, угода — на відкритті t+1 (або t+2 для перевірки затримки);
 *  - якщо в одній свічці спрацювали і стоп, і вихід за правилом — вважаємо, що спрацював стоп;
 *  - фандинг (A) нараховується на кожну виплату, поки позиція відкрита, для обох ніг;
 *  - на днях-пропусках угод не робимо.
 * Гроші рахуємо в decimal.js.
 */
import type { UnlockConfig, TrendConfig } from '../config.js';
import { candleAt } from '../data/load.js';
import { holdCheck, selectEntries, stopPriceShort, type HoldExit, type UnlockMarket, type UnlockParams } from '../strategies/unlock.js';
import { ModelCache, needsRebalance, selectUniverse, targetWeights, universeAsOf, type TrendParams } from '../strategies/trend.js';
import type { Candle, FundingRate, Series, UnlockEvent } from '../types.js';
import { D, Decimal, ZERO } from '../util/money.js';
import { DAY_MS, HOUR_MS, dayStart } from '../util/time.js';

export interface EquityPoint {
  time: number;
  equity: number;
}

export interface TradeRecord {
  strategy: 'unlock' | 'trend';
  symbol: string;
  entryTime: number;
  exitTime: number;
  entryPrice: number;
  exitPrice: number;
  notional: number;
  /** валовий результат до комісій і фандингу */
  gross: number;
  fees: number;
  slippage: number;
  funding: number;
  net: number;
  exitReason: string;
  /** для A: результат ноги BTC */
  hedgeGross?: number;
  beta?: number;
}

export interface BacktestResult {
  strategy: 'unlock' | 'trend';
  from: number;
  to: number;
  initialCapital: number;
  trades: TradeRecord[];
  equity: EquityPoint[];
  /** чистий результат по монетах (для B — включно з нереалізованим на кінець) */
  pnlBySymbol: Map<string, number>;
  feesTotal: number;
  fundingTotal: number;
  slippageTotal: number;
  notes: string[];
}

export interface SimOptions {
  /** множник проковзування (2 = подвійне) */
  slippageMult?: number;
  /** додаткова затримка входу в днях (1 = вхід на t+2) */
  entryDelayDays?: number;
  /** для B: виконання за відкриттям чи закриттям наступної свічки */
  fillAt?: 'open' | 'close';
}

// ======================================================================
// Стратегія A
// ======================================================================

interface OpenUnlock {
  event: UnlockEvent;
  symbol: string;
  qty: Decimal; // кількість альткоїна в шорті
  entry: number;
  entryTime: number;
  stop: number;
  exitDay: number;
  btcQty: Decimal;
  btcEntry: number;
  fees: Decimal;
  slip: Decimal;
  funding: Decimal;
  lastFundingTime: number;
  beta: number;
  notional: number;
  /** вихід, призначений за закриттям попереднього дня (стоп пари або фандинг) */
  pendingExit: HoldExit | null;
}

function fundingBetween(rates: FundingRate[] | undefined, from: number, to: number): FundingRate[] {
  if (!rates) return [];
  return rates.filter((r) => r.time > from && r.time <= to);
}

export function simulateUnlock(args: {
  events: UnlockEvent[];
  market: UnlockMarket;
  params: UnlockParams;
  costs: UnlockConfig['costs'];
  capital: number;
  from: number;
  to: number;
  opts?: SimOptions;
}): BacktestResult {
  const { events, market, params: p, costs, capital, from, to } = args;
  const slipMult = args.opts?.slippageMult ?? 1;
  const delay = args.opts?.entryDelayDays ?? 0;
  const fee = costs.feePct / 100;
  const altSlip = (costs.altSlippagePct / 100) * slipMult;
  const btcSlip = (costs.btcSlippagePct / 100) * slipMult;
  const btcFunding = market.funding.get(market.btc.symbol) ?? [];

  const open: OpenUnlock[] = [];
  const trades: TradeRecord[] = [];
  const equity: EquityPoint[] = [];
  const pnlBySymbol = new Map<string, number>();
  const notes: string[] = [];
  let realized = ZERO;
  let feesTotal = ZERO;
  let fundingTotal = ZERO;
  let slipTotal = ZERO;
  // відкладені входи: fillDay -> наміри
  const pending = new Map<number, ReturnType<typeof selectEntries>['intents']>();

  const accrueFunding = (pos: OpenUnlock, upTo: number) => {
    const altRates = fundingBetween(market.funding.get(pos.symbol), pos.lastFundingTime, upTo);
    for (const r of altRates) {
      const c = candleAt(market.perps.get(pos.symbol)!, dayStart(r.time));
      const px = c ? c.open : pos.entry;
      // шорт: при додатній ставці отримує
      pos.funding = pos.funding.plus(pos.qty.mul(px).mul(r.rate).neg());
    }
    for (const r of fundingBetween(btcFunding, pos.lastFundingTime, upTo)) {
      const c = candleAt(market.btc, dayStart(r.time));
      const px = c ? c.open : pos.btcEntry;
      // лонг: при додатній ставці платить
      pos.funding = pos.funding.plus(pos.btcQty.mul(px).mul(r.rate));
    }
    pos.lastFundingTime = upTo;
  };

  const close = (pos: OpenUnlock, altPx: number, btcPx: number, time: number, reason: string) => {
    accrueFunding(pos, time);
    const altFill = altPx * (1 + altSlip); // купуємо назад дорожче
    const btcFill = btcPx * (1 - btcSlip); // продаємо BTC дешевше
    const altGross = pos.qty.mul(D(pos.entry).minus(altFill));
    const btcGross = pos.btcQty.mul(D(btcFill).minus(pos.btcEntry));
    const exitFees = pos.qty.mul(altFill).mul(fee).plus(pos.btcQty.mul(btcFill).mul(fee));
    const exitSlip = pos.qty.mul(altPx * altSlip).plus(pos.btcQty.mul(btcPx * btcSlip));
    const fees = pos.fees.plus(exitFees);
    const slip = pos.slip.plus(exitSlip);
    // funding: додатне = заплатили
    const net = altGross.plus(btcGross).minus(fees).minus(pos.funding);
    realized = realized.plus(net);
    feesTotal = feesTotal.plus(fees);
    fundingTotal = fundingTotal.plus(pos.funding);
    slipTotal = slipTotal.plus(slip);
    pnlBySymbol.set(pos.symbol, (pnlBySymbol.get(pos.symbol) ?? 0) + net.toNumber());
    trades.push({
      strategy: 'unlock',
      symbol: pos.symbol,
      entryTime: pos.entryTime,
      exitTime: time,
      entryPrice: pos.entry,
      exitPrice: altFill,
      notional: pos.notional,
      gross: altGross.plus(btcGross).toNumber(),
      hedgeGross: btcGross.toNumber(),
      fees: fees.toNumber(),
      slippage: slip.toNumber(),
      funding: pos.funding.toNumber(),
      net: net.toNumber(),
      exitReason: reason,
      beta: pos.beta,
    });
    open.splice(open.indexOf(pos), 1);
  };

  const firstDay = dayStart(from);
  // Позиції, відкриті в періоді, доводимо до виходу навіть після `to`, але нових після `to` не відкриваємо.
  const hardEnd = dayStart(to) + 30 * DAY_MS;
  for (let d = firstDay; d <= hardEnd; d += DAY_MS) {
    const btcC = candleAt(market.btc, d);

    // 1) входи, заплановані на відкриття дня d
    const todays = pending.get(d) ?? [];
    pending.delete(d);
    for (const it of todays) {
      const s = market.perps.get(it.symbol)!;
      const c = candleAt(s, d);
      if (!c || !btcC) {
        notes.push(`${it.symbol}: пропуск свічки на день входу, вхід скасовано`);
        continue;
      }
      if (open.length >= p.maxConcurrent || open.some((o) => o.symbol === it.symbol)) continue;
      const altFill = c.open * (1 - altSlip); // продаємо дешевше
      const btcFill = btcC.open * (1 + btcSlip);
      const qty = D(it.shortNotional).div(c.open);
      const btcQty = D(it.hedgeNotional).div(btcC.open);
      const fees = qty.mul(altFill).mul(fee).plus(btcQty.mul(btcFill).mul(fee));
      const slip = qty.mul(c.open * altSlip).plus(btcQty.mul(btcC.open * btcSlip));
      open.push({
        event: it.event,
        symbol: it.symbol,
        qty,
        entry: altFill,
        entryTime: d,
        stop: stopPriceShort(altFill, it.exchangeStopPct),
        exitDay: it.exitDay,
        btcQty,
        btcEntry: btcFill,
        fees,
        slip,
        funding: ZERO,
        lastFundingTime: d,
        beta: it.beta,
        notional: it.shortNotional,
        pendingExit: null,
      });
    }

    // 2) стопи й виходи за правилом протягом дня d
    for (const pos of [...open]) {
      const s = market.perps.get(pos.symbol)!;
      const c = candleAt(s, d);
      if (!c) continue; // пропуск: нічого не робимо
      // Консервативно (ТЗ): якщо в цій свічці і біржовий стоп, і вихід — рахуємо стоп.
      const stopHit = c.high >= pos.stop;
      if (stopHit) {
        // стоп не гарантує ціни: при гепі вище стопу — виконання по відкриттю
        const px = Math.max(c.open, pos.stop);
        const btcPx = btcC ? btcC.close : pos.btcEntry;
        close(pos, px, btcPx, d + 12 * HOUR_MS, p.stopMode === 'alt' ? 'stop' : 'emergency-stop');
        continue;
      }
      if (pos.pendingExit) {
        close(pos, c.open, btcC ? btcC.open : pos.btcEntry, d, pos.pendingExit);
        continue;
      }
      if (d >= pos.exitDay) {
        close(pos, c.open, btcC ? btcC.open : pos.btcEntry, d, 'rule');
      }
    }

    // 3) сигнали за закриттям дня d → вхід на d+1+delay
    if (d >= firstDay && d <= dayStart(to) - DAY_MS) {
      const fillDay = d + (1 + delay) * DAY_MS;
      const alreadyPending = [...pending.values()].flat();
      const { intents } = selectEntries({
        t: d,
        fillDay,
        events,
        market,
        params: p,
        capital,
        openSymbols: new Set([...open.map((o) => o.symbol), ...alreadyPending.map((x) => x.symbol)]),
        openCount: open.length + alreadyPending.length,
        entryDelayDays: delay,
      });
      if (intents.length) pending.set(fillDay, [...(pending.get(fillDay) ?? []), ...intents]);
    }

    // 4) оцінка капіталу за закриттям дня
    let unreal = ZERO;
    for (const pos of open) {
      accrueFunding(pos, d + DAY_MS - 1);
      const c = candleAt(market.perps.get(pos.symbol)!, d);
      const altPx = c ? c.close : pos.entry;
      const btcPx = btcC ? btcC.close : pos.btcEntry;
      // перевірка пари й фандингу за закриттям дня → вихід на відкритті наступного
      if (c && btcC && !pos.pendingExit) {
        pos.pendingExit = holdCheck({
          entry: pos.entry,
          qty: pos.qty.toNumber(),
          btcEntry: pos.btcEntry,
          btcQty: pos.btcQty.toNumber(),
          altClose: c.close,
          btcClose: btcC.close,
          fundingToday: fundingBetween(market.funding.get(pos.symbol), d - 1, d + DAY_MS - 1),
          params: p,
        });
      }
      unreal = unreal
        .plus(pos.qty.mul(D(pos.entry).minus(altPx)))
        .plus(pos.btcQty.mul(D(btcPx).minus(pos.btcEntry)))
        .minus(pos.fees)
        .minus(pos.funding);
    }
    equity.push({ time: d, equity: D(capital).plus(realized).plus(unreal).toNumber() });
    if (d > dayStart(to) && open.length === 0 && pending.size === 0) break;
  }
  for (const pos of [...open]) notes.push(`${pos.symbol}: позиція не закрилась до кінця даних`);

  return {
    strategy: 'unlock',
    from,
    to,
    initialCapital: capital,
    trades,
    equity,
    pnlBySymbol,
    feesTotal: feesTotal.toNumber(),
    fundingTotal: fundingTotal.toNumber(),
    slippageTotal: slipTotal.toNumber(),
    notes,
  };
}

// ======================================================================
// Стратегія B
// ======================================================================

interface Holding {
  qty: Decimal;
  avgEntry: number;
  stop: number;
  openedAt: number;
  episodePnl: Decimal;
  episodeFees: Decimal;
  episodeSlip: Decimal;
  costBasis: Decimal;
}

export function simulateTrend(args: {
  spot: Map<string, Series>;
  btc: Series;
  params: TrendParams & Pick<TrendConfig, 'rebalanceMinChangePct' | 'rebalanceMinPctOfCapital' | 'emergencyStopPct'>;
  costs: TrendConfig['costs'];
  capital: number;
  from: number;
  to: number;
  opts?: SimOptions;
  cache?: ModelCache;
}): BacktestResult {
  const { spot, btc, params: p, capital, from, to } = args;
  const fee = args.costs.feePct / 100;
  const slip = (args.costs.slippagePct / 100) * (args.opts?.slippageMult ?? 1);
  const delay = args.opts?.entryDelayDays ?? 0;
  const fillAt = args.opts?.fillAt ?? 'open';
  const cache = args.cache ?? new ModelCache(p.breakoutSource);

  let cash = D(capital);
  const hold = new Map<string, Holding>();
  const trades: TradeRecord[] = [];
  const equity: EquityPoint[] = [];
  const pnlBySymbol = new Map<string, number>();
  const notes: string[] = [];
  let feesTotal = ZERO;
  let slipTotal = ZERO;
  // заплановані ордери: день виконання -> symbol -> цільова сума $
  const pending = new Map<number, Map<string, number>>();
  let universe: string[] = [];
  let universeMonth = -1;

  const addPnl = (sym: string, v: Decimal) => pnlBySymbol.set(sym, (pnlBySymbol.get(sym) ?? 0) + v.toNumber());

  const sell = (sym: string, h: Holding, qty: Decimal, px: number, time: number, reason: string) => {
    const fill = px * (1 - slip);
    const proceeds = qty.mul(fill);
    const f = proceeds.mul(fee);
    const basis = h.costBasis.mul(qty.div(h.qty));
    const pnl = proceeds.minus(f).minus(basis);
    cash = cash.plus(proceeds).minus(f);
    feesTotal = feesTotal.plus(f);
    const sl = qty.mul(px * slip);
    slipTotal = slipTotal.plus(sl);
    h.episodePnl = h.episodePnl.plus(pnl);
    h.episodeFees = h.episodeFees.plus(f);
    h.episodeSlip = h.episodeSlip.plus(sl);
    h.costBasis = h.costBasis.minus(basis);
    h.qty = h.qty.minus(qty);
    addPnl(sym, pnl);
    if (h.qty.lte(1e-12)) {
      trades.push({
        strategy: 'trend',
        symbol: sym,
        entryTime: h.openedAt,
        exitTime: time,
        entryPrice: h.avgEntry,
        exitPrice: fill,
        notional: 0,
        gross: h.episodePnl.plus(h.episodeFees).toNumber(),
        fees: h.episodeFees.toNumber(),
        slippage: h.episodeSlip.toNumber(),
        funding: 0,
        net: h.episodePnl.toNumber(),
        exitReason: reason,
      });
      hold.delete(sym);
    }
  };

  const buy = (sym: string, usd: number, px: number, time: number) => {
    const fill = px * (1 + slip);
    const f = D(usd).mul(fee);
    const spend = D(usd).plus(f);
    if (spend.gt(cash)) usd = cash.div(1 + fee).toNumber();
    if (usd <= 0) return;
    const qty = D(usd).div(fill);
    const fees = D(usd).mul(fee);
    cash = cash.minus(usd).minus(fees);
    feesTotal = feesTotal.plus(fees);
    const sl = qty.mul(px * slip);
    slipTotal = slipTotal.plus(sl);
    // комісія на купівлю входить у собівартість
    const h = hold.get(sym) ?? {
      qty: ZERO,
      avgEntry: 0,
      stop: 0,
      openedAt: time,
      episodePnl: ZERO,
      episodeFees: ZERO,
      episodeSlip: ZERO,
      costBasis: ZERO,
    };
    const newQty = h.qty.plus(qty);
    h.avgEntry = D(h.avgEntry).mul(h.qty).plus(qty.mul(fill)).div(newQty).toNumber();
    h.qty = newQty;
    h.costBasis = h.costBasis.plus(usd).plus(fees);
    h.episodeFees = h.episodeFees.plus(fees);
    h.episodeSlip = h.episodeSlip.plus(sl);
    // аварійний стоп від ціни входу (середньої)
    h.stop = h.avgEntry * (1 - p.emergencyStopPct / 100);
    hold.set(sym, h);
  };

  const mtm = (d: number, field: 'open' | 'close'): Decimal => {
    let v = cash;
    for (const [sym, h] of hold) {
      const s = spot.get(sym)!;
      const c = candleAt(s, d);
      const px = c ? c[field] : lastClose(s, d);
      v = v.plus(h.qty.mul(px));
    }
    return v;
  };

  const executeOrders = (d: number) => {
    const orders = pending.get(d);
    pending.delete(d);
    if (!orders) return;
    // спершу продажі (звільняють USDT), потім купівлі
    const entries = [...orders.entries()];
    const pxOf = (c: Candle) => (fillAt === 'open' ? c.open : c.close);
    for (const [sym, targetUsd] of entries) {
      const c = candleAt(spot.get(sym)!, d);
      if (!c) continue;
      const h = hold.get(sym);
      const cur = h ? h.qty.mul(pxOf(c)).toNumber() : 0;
      if (targetUsd < cur && h) {
        const sellQty = targetUsd <= 0 ? h.qty : h.qty.mul((cur - targetUsd) / cur);
        sell(sym, h, sellQty, pxOf(c), d, targetUsd <= 0 ? 'signal-exit' : 'rebalance');
      }
    }
    for (const [sym, targetUsd] of entries) {
      const c = candleAt(spot.get(sym)!, d);
      if (!c) continue;
      const h = hold.get(sym);
      const cur = h ? h.qty.mul(pxOf(c)).toNumber() : 0;
      if (targetUsd > cur) buy(sym, targetUsd - cur, pxOf(c), d);
    }
  };

  const checkStops = (d: number) => {
    for (const [sym, h] of [...hold]) {
      const c = candleAt(spot.get(sym)!, d);
      if (!c) continue;
      if (c.low <= h.stop) sell(sym, h, h.qty, Math.min(c.open, h.stop), d, 'emergency-stop');
    }
  };

  const start = dayStart(from);
  const end = dayStart(to);
  for (let d = start; d <= end; d += DAY_MS) {
    if (fillAt === 'open') {
      executeOrders(d);
      checkStops(d);
    } else {
      checkStops(d);
      executeOrders(d);
    }

    // набір монет оновлюємо раз на місяць за даними до кінця попереднього місяця
    const month = new Date(d).getUTCFullYear() * 12 + new Date(d).getUTCMonth();
    if (month !== universeMonth) {
      universe = selectUniverse(spot, universeAsOf(d), p);
      universeMonth = month;
    }

    const eq = mtm(d, 'close');
    equity.push({ time: d, equity: eq.toNumber() });

    // сигнали за закриттям дня d
    if (d < end) {
      const curW = new Map<string, number>();
      for (const [sym, h] of hold) {
        const c = candleAt(spot.get(sym)!, d);
        curW.set(sym, h.qty.mul(c ? c.close : lastClose(spot.get(sym)!, d)).div(eq).toNumber());
      }
      const targets = targetWeights({ t: d, universe, series: spot, btc, params: p, currentWeights: curW, cache });
      const orders = new Map<string, number>();
      for (const [sym, w] of targets) {
        const targetUsd = w * eq.toNumber();
        const curUsd = (curW.get(sym) ?? 0) * eq.toNumber();
        if (needsRebalance(curUsd, targetUsd, p.rebalanceMinChangePct, (p.rebalanceMinPctOfCapital / 100) * eq.toNumber())) orders.set(sym, targetUsd);
      }
      if (orders.size) pending.set(d + (1 + delay) * DAY_MS, orders);
    }
  }

  // нереалізований результат на кінець періоду — до розрізу по монетах
  for (const [sym, h] of hold) {
    const px = lastClose(spot.get(sym)!, end);
    addPnl(sym, h.qty.mul(px).minus(h.costBasis));
  }
  if (hold.size) notes.push(`На кінець періоду відкрито позицій: ${hold.size} (оцінено за закриттям)`);

  return {
    strategy: 'trend',
    from,
    to,
    initialCapital: capital,
    trades,
    equity,
    pnlBySymbol,
    feesTotal: feesTotal.toNumber(),
    fundingTotal: 0,
    slippageTotal: slipTotal.toNumber(),
    notes,
  };
}

function lastClose(s: Series, d: number): number {
  for (let i = s.candles.length - 1; i >= 0; i--) {
    const c = s.candles[i] as Candle;
    if (c.openTime <= d) return c.close;
  }
  return s.candles[0]?.open ?? 0;
}

/** Купівля й утримання BTC за той самий період (для порівняння зі стратегією B). */
export function buyAndHold(btc: Series, capital: number, from: number, to: number, feePct: number, slipPct: number): EquityPoint[] {
  const out: EquityPoint[] = [];
  let qty = 0;
  for (let d = dayStart(from); d <= dayStart(to); d += DAY_MS) {
    const c = candleAt(btc, d);
    if (!c) continue;
    if (qty === 0) qty = (capital * (1 - feePct / 100)) / (c.open * (1 + slipPct / 100));
    out.push({ time: d, equity: qty * c.close });
  }
  return out;
}
