/**
 * Живий цикл для paper / testnet / live.
 * Сигнали рахуються ТИМ САМИМ кодом, що й у бектесті (strategies/*.ts), за закритою денною свічкою.
 */
import type { Config } from '../config.js';
import { buildSeries, candleAt } from '../data/load.js';
import type { FuturesApi, SpotApi } from '../exchange/types.js';
import { PaperFutures, PaperSpot } from '../exchange/paper.js';
import { HARD_LIMITS, RiskManager } from '../risk.js';
import { selectUniverse, targetWeights, needsRebalance, universeAsOf, ModelCache } from '../strategies/trend.js';
import { entryFillDay, holdCheck, selectEntries, stopPriceShort, liquidationPriceShort, type UnlockMarket } from '../strategies/unlock.js';
import type { FundingRate, Series, UnlockEvent } from '../types.js';
import { log } from '../util/log.js';
import { DAY_MS, dayStart, isoDay } from '../util/time.js';
import { StateStore, type UnlockPosition } from './state.js';

export type Mode = 'paper' | 'testnet' | 'live';

export interface RunnerDeps {
  cfg: Config;
  mode: Mode;
  futures: FuturesApi;
  spot: SpotApi;
  risk: RiskManager;
  store: StateStore;
  events: UnlockEvent[];
  alert: (msg: string) => void;
  now?: () => number;
}

const TOL = 0.02; // допуск 2% при звірці кількостей (крок лота, пил)

export class Runner {
  private lastPriceTime: number | null = null;
  private exchangeUp = true;
  private stopped = false;
  constructor(private d: RunnerDeps) {}

  private now(): number {
    return this.d.now ? this.d.now() : Date.now();
  }

  capital(strategy: 'unlock' | 'trend'): number {
    const s = this.d.cfg.strategies[strategy];
    return this.d.mode === 'live' ? s.liveCapital : s.capital;
  }

  // ------------------------------------------------------------------
  // Звірка позицій з біржею
  // ------------------------------------------------------------------
  async reconcile(): Promise<string[]> {
    const problems: string[] = [];
    const st = this.d.store.state;
    const hedge = this.d.cfg.strategies.unlock.hedgeSymbol;
    if (this.d.cfg.strategies.unlock.enabled || st.unlock.positions.length) {
      const pos = await this.d.futures.positions();
      const orders = await this.d.futures.openOrders();
      const expected = new Map<string, number>();
      for (const p of st.unlock.positions) {
        expected.set(p.symbol, (expected.get(p.symbol) ?? 0) - p.qty);
        expected.set(hedge, (expected.get(hedge) ?? 0) + p.btcQty);
      }
      const actual = new Map(pos.map((p) => [p.symbol, p.qty]));
      for (const sym of new Set([...expected.keys(), ...actual.keys()])) {
        const e = expected.get(sym) ?? 0;
        const a = actual.get(sym) ?? 0;
        if (Math.abs(a - e) > Math.abs(e) * TOL + 1e-12) problems.push(`ф'ючерси ${sym}: очікується ${e}, на біржі ${a}`);
      }
      for (const p of st.unlock.positions) {
        if (!orders.some((o) => o.symbol === p.symbol && o.side === 'BUY')) problems.push(`ф'ючерси ${p.symbol}: немає стоп-ордера на біржі`);
      }
    }
    if (this.d.cfg.strategies.trend.enabled || Object.keys(st.trend.holdings).length) {
      const orders = await this.d.spot.openOrders();
      for (const [sym, h] of Object.entries(st.trend.holdings)) {
        const bal = await this.d.spot.balance(sym.replace(/USDT$/, ''));
        if (bal < h.qty * (1 - TOL)) problems.push(`спот ${sym}: очікується ${h.qty}, на біржі ${bal}`);
        if (!orders.some((o) => o.symbol === sym && o.side === 'SELL')) problems.push(`спот ${sym}: немає аварійного стопу на біржі`);
      }
    }
    return problems;
  }

  async start(): Promise<void> {
    const problems = await this.reconcile();
    if (problems.length) {
      this.d.risk.haltGlobal(`позиції/ордери не збігаються з біржею:\n${problems.join('\n')}`);
      throw new Error('Звірка не пройшла — торгівлю зупинено. Перевірте вручну, потім npm run resume.');
    }
    if (this.d.risk.globalHalt) {
      throw new Error(`Бот зупинено: ${this.d.risk.globalHalt}. Після перевірки: npm run resume`);
    }
    for (const s of ['unlock', 'trend'] as const) {
      if (this.d.cfg.strategies[s].enabled) this.d.risk.init(s, this.capital(s), await this.equity(s), this.now());
    }
    log.info(`Старт ${this.d.mode}: unlock=${this.d.cfg.strategies.unlock.enabled} trend=${this.d.cfg.strategies.trend.enabled}`);
  }

  stop(): void {
    this.stopped = true;
  }

  async loop(): Promise<void> {
    await this.start();
    while (!this.stopped) {
      try {
        await this.tick();
      } catch (e) {
        log.error('Помилка циклу', e);
      }
      await new Promise((r) => setTimeout(r, this.d.cfg.live.pollSec * 1000));
    }
  }

  /** Один крок: здоров'я біржі, стопи, моніторинг, щоденний прогін. */
  async tick(): Promise<void> {
    const futUp = await this.d.futures.ping();
    const spotUp = await this.d.spot.ping();
    this.exchangeUp = futUp && spotUp;
    if (!this.exchangeUp) {
      log.warn('Біржа недоступна — нові входи заблоковані');
      return;
    }
    try {
      await this.d.futures.price(this.d.cfg.strategies.unlock.hedgeSymbol);
      this.lastPriceTime = this.now();
    } catch {
      /* ціна застаріє, входи заблокуються */
    }
    if (this.d.futures instanceof PaperFutures) await this.d.futures.checkStops();
    if (this.d.spot instanceof PaperSpot) await this.d.spot.checkStops();
    await this.monitorUnlock();
    await this.monitorTrend();
    for (const s of ['unlock', 'trend'] as const) {
      if (this.d.cfg.strategies[s].enabled) this.d.risk.updateEquity(s, await this.equity(s), this.now());
    }
    const now = this.now();
    const today = isoDay(now);
    if (this.d.store.state.lastDailyRun !== today && now - dayStart(now) >= this.d.cfg.live.runMinutesAfterMidnight * 60_000) {
      await this.daily(dayStart(now));
      this.d.store.state.lastDailyRun = today;
      this.d.store.save();
    }
  }

  private entryAllowed(strategy: 'unlock' | 'trend'): boolean {
    const dec = this.d.risk.canEnter(strategy, this.now(), { priceTime: this.lastPriceTime, exchangeUp: this.exchangeUp });
    if (!dec.ok) log.warn(`${strategy}: нові входи заблоковані — ${dec.reason}`);
    return dec.ok;
  }

  async equity(strategy: 'unlock' | 'trend'): Promise<number> {
    const st = this.d.store.state;
    if (strategy === 'unlock') {
      let unreal = 0;
      for (const p of st.unlock.positions) {
        const alt = (await this.d.futures.price(p.symbol)).price;
        const btc = (await this.d.futures.price(this.d.cfg.strategies.unlock.hedgeSymbol)).price;
        unreal += p.qty * (p.entry - alt) + p.btcQty * (btc - p.btcEntry) - p.fees;
      }
      return this.capital('unlock') + st.unlock.realized + unreal;
    }
    let unreal = 0;
    for (const [sym, h] of Object.entries(st.trend.holdings)) {
      unreal += h.qty * (await this.d.spot.price(sym)).price - h.costBasis;
    }
    return this.capital('trend') + st.trend.realized + unreal;
  }

  // ------------------------------------------------------------------
  // Щоденний прогін (після закриття свічки 00:00 UTC)
  // ------------------------------------------------------------------
  async daily(today: number): Promise<void> {
    const t = today - DAY_MS; // остання закрита свічка
    log.info(`Щоденний прогін: сигнал за ${isoDay(t)}, виконання ${isoDay(today)}`);
    if (this.d.cfg.strategies.unlock.enabled) await this.dailyUnlock(t, today);
    if (this.d.cfg.strategies.trend.enabled) await this.dailyTrend(t, today);
  }

  private async seriesFutures(symbol: string, limit: number): Promise<Series> {
    return buildSeries(symbol, await this.d.futures.klines(symbol, limit));
  }
  private async seriesSpot(symbol: string, limit: number): Promise<Series> {
    return buildSeries(symbol, await this.d.spot.klines(symbol, limit));
  }

  async dailyUnlock(t: number, today: number): Promise<void> {
    const u = this.d.cfg.strategies.unlock;
    const st = this.d.store.state.unlock;
    // 1) виходи: за правилом, а також стоп пари / фандинг за закриттям дня t (як у бектесті)
    if (st.positions.length) {
      const btcS = await this.seriesFutures(u.hedgeSymbol, 5);
      for (const p of [...st.positions]) {
        if (today >= p.exitDay) {
          await this.closeUnlock(p, 'rule');
          continue;
        }
        const altC = candleAt(await this.seriesFutures(p.symbol, 5), t);
        const btcC = candleAt(btcS, t);
        if (!altC || !btcC) continue;
        const reason = holdCheck({
          entry: p.entry,
          qty: p.qty,
          btcEntry: p.btcEntry,
          btcQty: p.btcQty,
          altClose: altC.close,
          btcClose: btcC.close,
          fundingToday: (await this.d.futures.fundingHistory(p.symbol, t)).filter((r) => r.time < t + DAY_MS),
          params: u,
        });
        if (reason) await this.closeUnlock(p, reason);
      }
    }

    // 2) входи
    const due = this.d.events.filter((e) => entryFillDay(e, u) === today);
    if (!due.length) return;
    if (!this.entryAllowed('unlock')) return;
    const btc = await this.seriesFutures(u.hedgeSymbol, 200);
    const perps = new Map<string, Series>();
    const funding = new Map<string, FundingRate[]>();
    for (const ev of due) {
      try {
        perps.set(ev.symbol, await this.seriesFutures(ev.symbol, 200));
        // поточна ставка вважається відомою на кінець дня t
        funding.set(ev.symbol, [{ time: t + DAY_MS - 1, rate: await this.d.futures.lastFundingRate(ev.symbol) }]);
      } catch (e) {
        log.warn(`${ev.symbol}: немає перпетуалу або даних`, e);
      }
    }
    const market: UnlockMarket = { perps, btc, funding };
    const { intents, rejected } = selectEntries({
      t,
      fillDay: today,
      events: this.d.events,
      market,
      params: u,
      capital: this.capital('unlock'),
      openSymbols: new Set(st.positions.map((p) => p.symbol)),
      openCount: st.positions.length,
    });
    for (const r of rejected) log.info(`A: ${r.event.symbol} відхилено (${r.reason})`);
    for (const it of intents) {
      if (!this.entryAllowed('unlock')) break;
      await this.openUnlock(it.symbol, it.shortNotional, it.beta, it.exchangeStopPct, it.exitDay, it.event.time);
    }
  }

  /** stopPct — відстань біржового стопу на альті (у режимі spread — аварійний стоп). */
  async openUnlock(symbol: string, notional: number, beta: number, stopPct: number, exitDay: number, eventTime: number): Promise<void> {
    const u = this.d.cfg.strategies.unlock;
    const f = this.d.futures;
    const lev = Math.min(u.leverage, HARD_LIMITS.MAX_LEVERAGE_UNLOCK);
    const [altRules, btcRules] = await Promise.all([f.rules(symbol), f.rules(u.hedgeSymbol)]);
    const altPx = (await f.price(symbol)).price;
    const btcPx = (await f.price(u.hedgeSymbol)).price;
    const hedgeNotional = beta * notional;
    if (notional < altRules.minNotional || hedgeNotional < btcRules.minNotional) {
      this.d.alert(`A ${symbol}: розмір $${notional.toFixed(2)} / хедж $${hedgeNotional.toFixed(2)} менший за мінімум біржі — вхід пропущено`);
      return;
    }
    // попередня перевірка ліквідації
    if (!RiskManager.liquidationOk(altPx, stopPriceShort(altPx, stopPct), liquidationPriceShort(altPx, lev))) {
      log.warn(`A ${symbol}: ліквідація заблизько — вхід відхилено`);
      return;
    }
    await f.prepareIsolated(symbol, lev);
    await f.prepareIsolated(u.hedgeSymbol, lev);

    const short = await f.marketOrder(symbol, 'SELL', notional / altPx, false);
    if (short.qty <= 0) {
      this.d.alert(`A ${symbol}: шорт не виконано (${short.status})`);
      return;
    }
    if (short.status === 'PARTIALLY_FILLED') log.warn(`A ${symbol}: часткове виконання ${short.qty}`);
    const entry = short.avgPrice;
    const stopPrice = stopPriceShort(entry, stopPct);

    // стоп reduce-only одразу після входу; не прийнято → закриваємо
    let stopOrderId: string;
    try {
      stopOrderId = (await f.stopMarket(symbol, 'BUY', stopPrice)).orderId;
    } catch (e) {
      await f.marketOrder(symbol, 'BUY', short.qty, true);
      this.d.alert(`A ${symbol}: стоп не прийнято (${(e as Error).message}) — позицію закрито`);
      return;
    }

    // фактична ціна ліквідації з біржі
    const livePos = (await f.positions()).find((p) => p.symbol === symbol);
    if (livePos && livePos.liquidationPrice > 0 && !RiskManager.liquidationOk(entry, stopPrice, livePos.liquidationPrice)) {
      await f.cancelAll(symbol);
      await f.marketOrder(symbol, 'BUY', short.qty, true);
      this.d.alert(`A ${symbol}: ліквідація ${livePos.liquidationPrice} ближча за 2× стоп — позицію закрито`);
      return;
    }

    // хедж: лонг BTC на β × фактичний розмір шорту
    const btcQty = (beta * short.qty * entry) / btcPx;
    let hedge = null;
    for (let i = 0; i < Math.min(u.hedgeRetries, HARD_LIMITS.HEDGE_RETRIES); i++) {
      try {
        const h = await f.marketOrder(u.hedgeSymbol, 'BUY', btcQty, false);
        if (h.qty > 0) {
          hedge = h;
          break;
        }
      } catch (e) {
        log.warn(`A хедж спроба ${i + 1} невдала`, e);
      }
      await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
    }
    if (!hedge) {
      await f.cancelAll(symbol);
      await f.marketOrder(symbol, 'BUY', short.qty, true);
      this.d.alert(`A ${symbol}: хедж BTC не відкрився після ${u.hedgeRetries} спроб — шорт закрито`);
      return;
    }
    const pos: UnlockPosition = {
      symbol,
      qty: short.qty,
      entry,
      stopPrice,
      stopOrderId,
      btcQty: hedge.qty,
      btcEntry: hedge.avgPrice,
      exitDay,
      eventTime,
      openedAt: this.now(),
      fees: short.fee + hedge.fee,
    };
    this.d.store.state.unlock.positions.push(pos);
    this.d.store.save();
    this.d.alert(`A: шорт ${symbol} ${short.qty} @ ${entry}, стоп ${stopPrice.toFixed(6)}, хедж BTC ${hedge.qty} @ ${hedge.avgPrice}, вихід ${isoDay(exitDay)}`);
  }

  async closeUnlock(p: UnlockPosition, reason: string): Promise<void> {
    const u = this.d.cfg.strategies.unlock;
    const f = this.d.futures;
    await f.cancelAll(p.symbol);
    const live = (await f.positions()).find((x) => x.symbol === p.symbol);
    let altExit = live ? live.markPrice : p.stopPrice;
    let fees = p.fees;
    if (live && live.qty < 0) {
      const fill = await f.marketOrder(p.symbol, 'BUY', Math.abs(live.qty), true);
      altExit = fill.avgPrice;
      fees += fill.fee;
    }
    const btc = await f.marketOrder(u.hedgeSymbol, 'SELL', p.btcQty, true);
    fees += btc.fee;
    const net = p.qty * (p.entry - altExit) + btc.qty * (btc.avgPrice - p.btcEntry) - fees;
    const st = this.d.store.state;
    st.unlock.positions = st.unlock.positions.filter((x) => x !== p);
    st.unlock.realized += net;
    st.trades.push({ strategy: 'unlock', symbol: p.symbol, openedAt: p.openedAt, closedAt: this.now(), net, reason });
    this.d.store.save();
    this.d.risk.recordClosedTrade('unlock', net);
    this.d.alert(`A: закрито ${p.symbol} (${reason}), результат $${net.toFixed(2)}`);
  }

  /** Якщо стоп спрацював на біржі — закриваємо хедж і записуємо угоду. */
  async monitorUnlock(): Promise<void> {
    const st = this.d.store.state.unlock;
    if (!st.positions.length) return;
    const live = await this.d.futures.positions();
    for (const p of [...st.positions]) {
      if (!live.some((x) => x.symbol === p.symbol && x.qty < 0)) {
        await this.closeUnlock(p, this.d.cfg.strategies.unlock.stopMode === 'alt' ? 'stop' : 'emergency-stop');
      }
    }
  }

  // ------------------------------------------------------------------
  // Стратегія B
  // ------------------------------------------------------------------
  async dailyTrend(t: number, today: number): Promise<void> {
    const cfgT = this.d.cfg.strategies.trend;
    const st = this.d.store.state.trend;
    const month = isoDay(today).slice(0, 7);
    if (st.universeMonth !== month || !st.universe.length) {
      const all = (await this.d.spot.usdtSymbols()).filter((s) => {
        const base = s.slice(0, -4);
        return !this.d.cfg.data.excludeBases.includes(base) && !/(UP|DOWN|BULL|BEAR)$/.test(base);
      });
      const recent = new Map<string, Series>();
      for (const s of all) {
        try {
          recent.set(s, await this.seriesSpot(s, cfgT.universeLookbackDays + 5));
        } catch {
          /* пропускаємо */
        }
      }
      st.universe = selectUniverse(recent, universeAsOf(today), cfgT);
      st.universeMonth = month;
      this.d.store.save();
      log.info(`B: набір на ${month}: ${st.universe.join(', ')}`);
    }
    const symbols = [...new Set([...st.universe, ...Object.keys(st.holdings)])];
    const series = new Map<string, Series>();
    for (const s of symbols) series.set(s, await this.seriesSpot(s, 1000));
    const btc = series.get('BTCUSDT') ?? (await this.seriesSpot('BTCUSDT', 1000));
    const equity = await this.equity('trend');
    const cur = new Map<string, number>();
    const prices = new Map<string, number>();
    for (const [sym, h] of Object.entries(st.holdings)) {
      const px = (await this.d.spot.price(sym)).price;
      prices.set(sym, px);
      cur.set(sym, (h.qty * px) / equity);
    }
    const targets = targetWeights({ t, universe: st.universe, series, btc, params: cfgT, currentWeights: cur, cache: new ModelCache(cfgT.breakoutSource) });
    const orders: Array<[string, number, number]> = [];
    for (const [sym, w] of targets) {
      const curUsd = (cur.get(sym) ?? 0) * equity;
      const tgtUsd = w * equity;
      const minUsd = Math.max((cfgT.rebalanceMinPctOfCapital / 100) * equity, (await this.d.spot.rules(sym)).minNotional);
      if (needsRebalance(curUsd, tgtUsd, cfgT.rebalanceMinChangePct, minUsd)) orders.push([sym, curUsd, tgtUsd]);
    }
    // спершу продажі
    for (const [sym, curUsd, tgtUsd] of orders.filter(([, c, x]) => x < c)) await this.trendSell(sym, curUsd, tgtUsd);
    const buys = orders.filter(([, c, x]) => x > c);
    if (buys.length && this.entryAllowed('trend')) {
      for (const [sym, curUsd, tgtUsd] of buys) await this.trendBuy(sym, tgtUsd - curUsd);
    }
  }

  private async replaceStop(sym: string): Promise<void> {
    const h = this.d.store.state.trend.holdings[sym];
    await this.d.spot.cancelAll(sym);
    if (!h) return;
    const stopPct = this.d.cfg.strategies.trend.emergencyStopPct;
    h.stopPrice = h.avgEntry * (1 - stopPct / 100);
    try {
      h.stopOrderId = (await this.d.spot.stopLoss(sym, h.qty, h.stopPrice)).orderId;
      this.d.store.save();
    } catch (e) {
      // стоп не прийнято → продаємо позицію
      const fill = await this.d.spot.marketSell(sym, h.qty);
      this.recordTrendSell(sym, fill.qty, fill.avgPrice, fill.fee, 'stop-rejected', true);
      this.d.alert(`B ${sym}: аварійний стоп не прийнято (${(e as Error).message}) — позицію продано`);
    }
  }

  async trendBuy(sym: string, usd: number): Promise<void> {
    const rules = await this.d.spot.rules(sym);
    if (usd < Math.max(rules.minNotional, 1)) return;
    const fill = await this.d.spot.marketBuyQuote(sym, usd);
    if (fill.qty <= 0) return;
    const st = this.d.store.state.trend;
    const h = st.holdings[sym] ?? { qty: 0, avgEntry: 0, costBasis: 0, stopPrice: 0, stopOrderId: null, openedAt: this.now() };
    h.avgEntry = (h.avgEntry * h.qty + fill.avgPrice * fill.qty) / (h.qty + fill.qty);
    h.qty += fill.qty;
    h.costBasis += fill.qty * fill.avgPrice + fill.fee;
    st.holdings[sym] = h;
    this.d.store.save();
    await this.replaceStop(sym);
    log.info(`B: купівля ${sym} $${usd.toFixed(2)} @ ${fill.avgPrice}`);
  }

  async trendSell(sym: string, curUsd: number, tgtUsd: number): Promise<void> {
    const h = this.d.store.state.trend.holdings[sym];
    if (!h) return;
    await this.d.spot.cancelAll(sym);
    const qty = tgtUsd <= 0 ? h.qty : h.qty * ((curUsd - tgtUsd) / curUsd);
    const fill = await this.d.spot.marketSell(sym, qty);
    this.recordTrendSell(sym, fill.qty, fill.avgPrice, fill.fee, tgtUsd <= 0 ? 'signal-exit' : 'rebalance', tgtUsd <= 0);
    if (this.d.store.state.trend.holdings[sym]) await this.replaceStop(sym);
  }

  private recordTrendSell(sym: string, qty: number, px: number, fee: number, reason: string, full = false): void {
    const st = this.d.store.state.trend;
    const h = st.holdings[sym];
    if (!h || qty <= 0) return;
    const basis = h.costBasis * Math.min(1, qty / h.qty);
    const pnl = qty * px - fee - basis;
    st.realized += pnl;
    h.costBasis -= basis;
    h.qty -= qty;
    if (full || h.qty <= 1e-12) {
      delete st.holdings[sym];
      this.d.store.state.trades.push({ strategy: 'trend', symbol: sym, openedAt: h.openedAt, closedAt: this.now(), net: pnl, reason });
      this.d.risk.recordClosedTrade('trend', pnl);
    }
    this.d.store.save();
  }

  /** Якщо аварійний стоп виконався на біржі — фіксуємо. */
  async monitorTrend(): Promise<void> {
    const st = this.d.store.state.trend;
    for (const [sym, h] of Object.entries(st.holdings)) {
      const bal = await this.d.spot.balance(sym.replace(/USDT$/, ''));
      if (bal < h.qty * (1 - TOL)) {
        this.recordTrendSell(sym, h.qty - bal, h.stopPrice, 0, 'emergency-stop', true);
        this.d.alert(`B ${sym}: спрацював аварійний стоп`);
      }
    }
  }

  // ------------------------------------------------------------------
  // npm run halt
  // ------------------------------------------------------------------
  async haltAll(): Promise<void> {
    const st = this.d.store.state;
    for (const p of [...st.unlock.positions]) {
      try {
        await this.closeUnlock(p, 'halt');
      } catch (e) {
        log.error(`halt: ${p.symbol}`, e);
      }
    }
    for (const [sym, h] of Object.entries(st.trend.holdings)) {
      try {
        await this.d.spot.cancelAll(sym);
        const fill = await this.d.spot.marketSell(sym, h.qty);
        this.recordTrendSell(sym, fill.qty, fill.avgPrice, fill.fee, 'halt', true);
      } catch (e) {
        log.error(`halt: ${sym}`, e);
      }
    }
    this.d.store.save();
    this.d.risk.haltGlobal('ручна аварійна зупинка (npm run halt)');
  }
}
