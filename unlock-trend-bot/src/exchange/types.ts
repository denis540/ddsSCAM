import type { Candle, FundingRate } from '../types.js';

export type OrderSide = 'BUY' | 'SELL';

export interface Fill {
  orderId: string;
  symbol: string;
  side: OrderSide;
  /** виконана кількість (може бути меншою за запитану — часткове виконання) */
  qty: number;
  avgPrice: number;
  fee: number;
  status: 'FILLED' | 'PARTIALLY_FILLED' | 'REJECTED' | 'EXPIRED';
}

export interface OpenOrder {
  orderId: string;
  symbol: string;
  side: OrderSide;
  type: string;
  stopPrice: number;
  qty: number;
}

export interface FuturesPosition {
  symbol: string;
  /** додатне — лонг, від'ємне — шорт */
  qty: number;
  entryPrice: number;
  liquidationPrice: number;
  markPrice: number;
}

export interface SymbolRules {
  stepSize: number;
  tickSize: number;
  minQty: number;
  minNotional: number;
}

export interface PriceQuote {
  price: number;
  time: number; // мс, коли ціну отримано
}

/** Ф'ючерси USDⓈ-M (стратегія A) */
export interface FuturesApi {
  readonly name: string;
  ping(): Promise<boolean>;
  price(symbol: string): Promise<PriceQuote>;
  klines(symbol: string, limit: number): Promise<Candle[]>;
  lastFundingRate(symbol: string): Promise<number>;
  /** виплати фандингу з моменту startTime */
  fundingHistory(symbol: string, startTime: number): Promise<FundingRate[]>;
  rules(symbol: string): Promise<SymbolRules>;
  prepareIsolated(symbol: string, leverage: number): Promise<void>;
  marketOrder(symbol: string, side: OrderSide, qty: number, reduceOnly: boolean): Promise<Fill>;
  /** STOP_MARKET reduce-only (closePosition) */
  stopMarket(symbol: string, side: OrderSide, stopPrice: number): Promise<{ orderId: string }>;
  cancelAll(symbol: string): Promise<void>;
  positions(): Promise<FuturesPosition[]>;
  openOrders(): Promise<OpenOrder[]>;
  balanceUsdt(): Promise<number>;
}

/** Спот (стратегія B) */
export interface SpotApi {
  readonly name: string;
  ping(): Promise<boolean>;
  price(symbol: string): Promise<PriceQuote>;
  klines(symbol: string, limit: number): Promise<Candle[]>;
  /** усі торговані пари з USDT */
  usdtSymbols(): Promise<string[]>;
  rules(symbol: string): Promise<SymbolRules>;
  marketBuyQuote(symbol: string, usdt: number): Promise<Fill>;
  marketSell(symbol: string, qty: number): Promise<Fill>;
  /** аварійний стоп на біржі (STOP_LOSS_LIMIT) */
  stopLoss(symbol: string, qty: number, stopPrice: number): Promise<{ orderId: string }>;
  cancelAll(symbol: string): Promise<void>;
  openOrders(): Promise<OpenOrder[]>;
  /** вільний + заблокований баланс активу */
  balance(asset: string): Promise<number>;
}
