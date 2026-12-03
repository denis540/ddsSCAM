/**
 * Паперова торгівля: живі ціни Binance (публічні), угоди віртуальні.
 * Комісії й проковзування — як у бектесті. Стан зберігається у state/paper.json.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Candle } from '../types.js';
import type { Fill, FuturesApi, FuturesPosition, OpenOrder, OrderSide, PriceQuote, SpotApi, SymbolRules } from './types.js';
import { liquidationPriceShort } from '../strategies/unlock.js';

interface PaperState {
  futuresUsdt: number;
  futures: Record<string, { qty: number; entry: number; leverage: number }>;
  futuresStops: Array<{ orderId: string; symbol: string; side: OrderSide; stopPrice: number }>;
  spotUsdt: number;
  spot: Record<string, number>;
  spotStops: Array<{ orderId: string; symbol: string; qty: number; stopPrice: number }>;
  nextId: number;
}

export interface PaperCosts {
  futuresFeePct: number;
  futuresSlippagePct: number;
  spotFeePct: number;
  spotSlippagePct: number;
}

export class PaperBook {
  state: PaperState;
  constructor(
    private file: string,
    initial: { futuresUsdt: number; spotUsdt: number },
  ) {
    this.state = existsSync(file)
      ? (JSON.parse(readFileSync(file, 'utf8')) as PaperState)
      : { futuresUsdt: initial.futuresUsdt, futures: {}, futuresStops: [], spotUsdt: initial.spotUsdt, spot: {}, spotStops: [], nextId: 1 };
  }
  save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.state, null, 2));
    renameSync(`${this.file}.tmp`, this.file);
  }
  id(): string {
    return `paper-${this.state.nextId++}`;
  }
}

export class PaperFutures implements FuturesApi {
  readonly name = 'paper-futures';
  constructor(
    private md: FuturesApi,
    private book: PaperBook,
    private costs: PaperCosts,
  ) {}

  ping = () => this.md.ping();
  price = (s: string) => this.md.price(s);
  klines = (s: string, n: number): Promise<Candle[]> => this.md.klines(s, n);
  lastFundingRate = (s: string) => this.md.lastFundingRate(s);
  fundingHistory = (s: string, from: number) => this.md.fundingHistory(s, from);
  rules = (s: string): Promise<SymbolRules> => this.md.rules(s);

  private lev = new Map<string, number>();
  async prepareIsolated(symbol: string, leverage: number): Promise<void> {
    this.lev.set(symbol, leverage);
  }

  async marketOrder(symbol: string, side: OrderSide, qty: number, reduceOnly: boolean): Promise<Fill> {
    const { price } = await this.md.price(symbol);
    return this.fill(symbol, side, qty, price, reduceOnly);
  }

  private fill(symbol: string, side: OrderSide, qty: number, price: number, reduceOnly: boolean): Fill {
    const st = this.book.state;
    const pos = st.futures[symbol] ?? { qty: 0, entry: 0, leverage: this.lev.get(symbol) ?? 1 };
    const signed = side === 'BUY' ? qty : -qty;
    if (reduceOnly && (pos.qty === 0 || Math.sign(signed) === Math.sign(pos.qty))) {
      return { orderId: this.book.id(), symbol, side, qty: 0, avgPrice: 0, fee: 0, status: 'REJECTED' };
    }
    const q = reduceOnly ? Math.min(qty, Math.abs(pos.qty)) : qty;
    const slip = this.costs.futuresSlippagePct / 100;
    const px = side === 'BUY' ? price * (1 + slip) : price * (1 - slip);
    const fee = q * px * (this.costs.futuresFeePct / 100);
    const newQty = pos.qty + (side === 'BUY' ? q : -q);
    // реалізований результат при зменшенні позиції
    const reducing = pos.qty !== 0 && Math.sign(signed) !== Math.sign(pos.qty);
    if (reducing) {
      const closed = Math.min(q, Math.abs(pos.qty));
      const pnl = pos.qty > 0 ? closed * (px - pos.entry) : closed * (pos.entry - px);
      st.futuresUsdt += pnl;
      if (q > Math.abs(pos.qty)) pos.entry = px; // переворот позиції
    } else {
      pos.entry = (Math.abs(pos.qty) * pos.entry + q * px) / (Math.abs(pos.qty) + q);
    }
    st.futuresUsdt -= fee;
    pos.qty = newQty;
    if (Math.abs(pos.qty) < 1e-12) {
      delete st.futures[symbol];
      st.futuresStops = st.futuresStops.filter((s) => s.symbol !== symbol);
    } else st.futures[symbol] = pos;
    this.book.save();
    return { orderId: this.book.id(), symbol, side, qty: q, avgPrice: px, fee, status: 'FILLED' };
  }

  async stopMarket(symbol: string, side: OrderSide, stopPrice: number): Promise<{ orderId: string }> {
    if (!this.book.state.futures[symbol]) throw new Error(`paper: немає позиції ${symbol} для стопу`);
    const orderId = this.book.id();
    this.book.state.futuresStops.push({ orderId, symbol, side, stopPrice });
    this.book.save();
    return { orderId };
  }

  /** Перевірка спрацювання стопів за поточною ціною (викликається раннером кожні pollSec). */
  async checkStops(): Promise<Fill[]> {
    const fills: Fill[] = [];
    for (const s of [...this.book.state.futuresStops]) {
      const pos = this.book.state.futures[s.symbol];
      if (!pos) continue;
      const { price } = await this.md.price(s.symbol);
      const hit = s.side === 'BUY' ? price >= s.stopPrice : price <= s.stopPrice;
      if (hit) fills.push(this.fill(s.symbol, s.side, Math.abs(pos.qty), price, true));
    }
    return fills;
  }

  async cancelAll(symbol: string): Promise<void> {
    this.book.state.futuresStops = this.book.state.futuresStops.filter((s) => s.symbol !== symbol);
    this.book.save();
  }

  async positions(): Promise<FuturesPosition[]> {
    const out: FuturesPosition[] = [];
    for (const [symbol, p] of Object.entries(this.book.state.futures)) {
      const { price } = await this.md.price(symbol);
      const liq = p.qty < 0 ? liquidationPriceShort(p.entry, p.leverage) : p.entry * (1 - 1 / p.leverage + 0.01);
      out.push({ symbol, qty: p.qty, entryPrice: p.entry, liquidationPrice: liq, markPrice: price });
    }
    return out;
  }

  async openOrders(): Promise<OpenOrder[]> {
    return this.book.state.futuresStops.map((s) => ({ orderId: s.orderId, symbol: s.symbol, side: s.side, type: 'STOP_MARKET', stopPrice: s.stopPrice, qty: 0 }));
  }

  async balanceUsdt(): Promise<number> {
    return this.book.state.futuresUsdt;
  }
}

export class PaperSpot implements SpotApi {
  readonly name = 'paper-spot';
  constructor(
    private md: SpotApi,
    private book: PaperBook,
    private costs: PaperCosts,
  ) {}

  ping = () => this.md.ping();
  price = (s: string): Promise<PriceQuote> => this.md.price(s);
  klines = (s: string, n: number) => this.md.klines(s, n);
  usdtSymbols = () => this.md.usdtSymbols();
  rules = (s: string) => this.md.rules(s);

  async marketBuyQuote(symbol: string, usdt: number): Promise<Fill> {
    const st = this.book.state;
    const spend = Math.min(usdt, st.spotUsdt / (1 + this.costs.spotFeePct / 100));
    const { price } = await this.md.price(symbol);
    const px = price * (1 + this.costs.spotSlippagePct / 100);
    const qty = spend / px;
    const fee = spend * (this.costs.spotFeePct / 100);
    st.spotUsdt -= spend + fee;
    st.spot[symbol] = (st.spot[symbol] ?? 0) + qty;
    this.book.save();
    return { orderId: this.book.id(), symbol, side: 'BUY', qty, avgPrice: px, fee, status: 'FILLED' };
  }

  async marketSell(symbol: string, qty: number): Promise<Fill> {
    const { price } = await this.md.price(symbol);
    return this.sellAt(symbol, qty, price);
  }

  private sellAt(symbol: string, qty: number, price: number): Fill {
    const st = this.book.state;
    const q = Math.min(qty, st.spot[symbol] ?? 0);
    const px = price * (1 - this.costs.spotSlippagePct / 100);
    const fee = q * px * (this.costs.spotFeePct / 100);
    st.spotUsdt += q * px - fee;
    st.spot[symbol] = (st.spot[symbol] ?? 0) - q;
    if ((st.spot[symbol] ?? 0) <= 1e-12) {
      delete st.spot[symbol];
      st.spotStops = st.spotStops.filter((s) => s.symbol !== symbol);
    }
    this.book.save();
    return { orderId: this.book.id(), symbol, side: 'SELL', qty: q, avgPrice: px, fee, status: 'FILLED' };
  }

  async stopLoss(symbol: string, qty: number, stopPrice: number): Promise<{ orderId: string }> {
    const orderId = this.book.id();
    this.book.state.spotStops.push({ orderId, symbol, qty, stopPrice });
    this.book.save();
    return { orderId };
  }

  async checkStops(): Promise<Fill[]> {
    const fills: Fill[] = [];
    for (const s of [...this.book.state.spotStops]) {
      const { price } = await this.md.price(s.symbol);
      if (price <= s.stopPrice) {
        this.book.state.spotStops = this.book.state.spotStops.filter((x) => x.orderId !== s.orderId);
        fills.push(this.sellAt(s.symbol, s.qty, price));
      }
    }
    return fills;
  }

  async cancelAll(symbol: string): Promise<void> {
    this.book.state.spotStops = this.book.state.spotStops.filter((s) => s.symbol !== symbol);
    this.book.save();
  }

  async openOrders(): Promise<OpenOrder[]> {
    return this.book.state.spotStops.map((s) => ({ orderId: s.orderId, symbol: s.symbol, side: 'SELL', type: 'STOP_LOSS_LIMIT', stopPrice: s.stopPrice, qty: s.qty }));
  }

  async balance(asset: string): Promise<number> {
    if (asset === 'USDT') return this.book.state.spotUsdt;
    return this.book.state.spot[`${asset}USDT`] ?? 0;
  }
}
