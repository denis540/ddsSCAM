/**
 * Binance REST: testnet і live. Ключі беруться лише з .env (process.env) і ніколи не логуються.
 * Перед live усі типи ордерів (особливо стоп-ордери ф'ючерсів) перевірити на testnet — етап 4.
 */
import { createHmac } from 'node:crypto';
import type { Candle, FundingRate } from '../types.js';
import { floorToStep, roundToTick } from '../util/money.js';
import { log } from '../util/log.js';
import { toMs } from '../util/time.js';
import type { Fill, FuturesApi, FuturesPosition, OpenOrder, OrderSide, PriceQuote, SpotApi, SymbolRules } from './types.js';

export type Net = 'testnet' | 'live';

const URLS: Record<Net, { futures: string; spot: string }> = {
  live: { futures: 'https://fapi.binance.com', spot: 'https://api.binance.com' },
  testnet: { futures: 'https://testnet.binancefuture.com', spot: 'https://testnet.binance.vision' },
};

export interface Keys {
  key: string;
  secret: string;
}

export function keysFromEnv(net: Net, market: 'futures' | 'spot'): Keys {
  const [k, s] =
    net === 'live'
      ? ['BINANCE_LIVE_API_KEY', 'BINANCE_LIVE_API_SECRET']
      : market === 'futures'
        ? ['BINANCE_TESTNET_FUTURES_API_KEY', 'BINANCE_TESTNET_FUTURES_API_SECRET']
        : ['BINANCE_TESTNET_SPOT_API_KEY', 'BINANCE_TESTNET_SPOT_API_SECRET'];
  const key = process.env[k];
  const secret = process.env[s];
  if (!key || !secret) throw new Error(`Немає ${k}/${s} у .env (див. .env.example)`);
  return { key, secret };
}

class Rest {
  private timeOffset = 0;
  constructor(
    private base: string,
    private keys: Keys | null,
  ) {}

  async syncTime(path: string): Promise<void> {
    const r = (await this.request('GET', path, {}, false)) as { serverTime: number };
    this.timeOffset = r.serverTime - Date.now();
  }

  async request(method: 'GET' | 'POST' | 'DELETE', path: string, params: Record<string, string | number | boolean>, signed: boolean): Promise<unknown> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) q.set(k, String(v));
    const headers: Record<string, string> = {};
    if (signed) {
      if (!this.keys) throw new Error('Підписаний запит без ключів');
      q.set('timestamp', String(Date.now() + this.timeOffset));
      q.set('recvWindow', '5000');
      q.set('signature', createHmac('sha256', this.keys.secret).update(q.toString()).digest('hex'));
      headers['X-MBX-APIKEY'] = this.keys.key;
    }
    const url = `${this.base}${path}${q.size ? `?${q}` : ''}`;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(url, { method, headers, signal: AbortSignal.timeout(10_000) });
        const text = await res.text();
        if (res.status === 429 || res.status === 418) throw new Error(`rate limit ${res.status}`);
        if (!res.ok) {
          // бізнес-помилки (відхилений ордер) не повторюємо
          const err = new BinanceError(res.status, text, path);
          if (res.status >= 400 && res.status < 500) throw err;
          lastErr = err;
        } else return JSON.parse(text);
      } catch (e) {
        if (e instanceof BinanceError) throw e;
        lastErr = e;
      }
      await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
    }
    throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
  }
}

export class BinanceError extends Error {
  constructor(
    public status: number,
    public body: string,
    path: string,
  ) {
    super(`Binance ${path} HTTP ${status}: ${body.slice(0, 300)}`);
  }
}

type Filter = { filterType: string; stepSize?: string; tickSize?: string; minQty?: string; notional?: string; minNotional?: string };

function parseRules(filters: Filter[]): SymbolRules {
  const f = (t: string) => filters.find((x) => x.filterType === t);
  const lot = f('MARKET_LOT_SIZE') ?? f('LOT_SIZE');
  const lotSize = f('LOT_SIZE');
  const step = Math.max(Number(lot?.stepSize ?? 0), Number(lotSize?.stepSize ?? 0));
  return {
    stepSize: step,
    tickSize: Number(f('PRICE_FILTER')?.tickSize ?? 0),
    minQty: Number(lotSize?.minQty ?? 0),
    minNotional: Number(f('MIN_NOTIONAL')?.notional ?? f('NOTIONAL')?.minNotional ?? f('MIN_NOTIONAL')?.minNotional ?? 0),
  };
}

function parseKlines(rows: unknown[][]): Candle[] {
  const now = Date.now();
  return rows
    .filter((r) => toMs(Number(r[6])) < now) // лише закриті свічки
    .map((r) => ({
      openTime: toMs(Number(r[0])),
      open: Number(r[1]),
      high: Number(r[2]),
      low: Number(r[3]),
      close: Number(r[4]),
      volume: Number(r[5]),
      quoteVolume: Number(r[7]),
    }));
}

export class BinanceFutures implements FuturesApi {
  readonly name: string;
  private rest: Rest;
  private rulesCache = new Map<string, SymbolRules>();
  private feeRate = 0.0005;

  constructor(net: Net, keys: Keys | null) {
    this.name = `binance-futures-${net}`;
    this.rest = new Rest(process.env.BINANCE_FUTURES_BASE_URL || URLS[net].futures, keys);
  }

  async init(): Promise<void> {
    await this.rest.syncTime('/fapi/v1/time');
  }

  async ping(): Promise<boolean> {
    try {
      await this.rest.request('GET', '/fapi/v1/ping', {}, false);
      return true;
    } catch {
      return false;
    }
  }

  async price(symbol: string): Promise<PriceQuote> {
    const r = (await this.rest.request('GET', '/fapi/v1/premiumIndex', { symbol }, false)) as { markPrice: string; time: number };
    return { price: Number(r.markPrice), time: Date.now() };
  }

  async klines(symbol: string, limit: number): Promise<Candle[]> {
    return parseKlines((await this.rest.request('GET', '/fapi/v1/klines', { symbol, interval: '1d', limit }, false)) as unknown[][]);
  }

  async lastFundingRate(symbol: string): Promise<number> {
    const r = (await this.rest.request('GET', '/fapi/v1/premiumIndex', { symbol }, false)) as { lastFundingRate: string };
    return Number(r.lastFundingRate);
  }

  async rules(symbol: string): Promise<SymbolRules> {
    const c = this.rulesCache.get(symbol);
    if (c) return c;
    const info = (await this.rest.request('GET', '/fapi/v1/exchangeInfo', {}, false)) as { symbols: Array<{ symbol: string; filters: Filter[] }> };
    for (const s of info.symbols) this.rulesCache.set(s.symbol, parseRules(s.filters));
    const r = this.rulesCache.get(symbol);
    if (!r) throw new Error(`Невідомий символ ф'ючерсів ${symbol}`);
    return r;
  }

  async prepareIsolated(symbol: string, leverage: number): Promise<void> {
    try {
      await this.rest.request('POST', '/fapi/v1/marginType', { symbol, marginType: 'ISOLATED' }, true);
    } catch (e) {
      // -4046: "No need to change margin type" — вже ізольована
      if (!(e instanceof BinanceError && e.body.includes('-4046'))) throw e;
    }
    await this.rest.request('POST', '/fapi/v1/leverage', { symbol, leverage }, true);
  }

  async marketOrder(symbol: string, side: OrderSide, qty: number, reduceOnly: boolean): Promise<Fill> {
    const rules = await this.rules(symbol);
    const q = floorToStep(qty, rules.stepSize);
    if (q.lte(0)) throw new Error(`${symbol}: кількість після округлення = 0`);
    const r = (await this.rest.request(
      'POST',
      '/fapi/v1/order',
      { symbol, side, type: 'MARKET', quantity: q.toString(), reduceOnly, newOrderRespType: 'RESULT' },
      true,
    )) as { orderId: number; executedQty: string; avgPrice: string; status: string };
    const filled = Number(r.executedQty);
    const avg = Number(r.avgPrice);
    return {
      orderId: String(r.orderId),
      symbol,
      side,
      qty: filled,
      avgPrice: avg,
      fee: filled * avg * this.feeRate,
      status: (r.status as Fill['status']) ?? 'FILLED',
    };
  }

  /**
   * Стоп reduce-only (closePosition) через Algo API.
   * З грудня 2025 Binance не приймає умовні ордери (STOP_MARKET тощо) на /fapi/v1/order
   * (помилка -4120 STOP_ORDER_SWITCH_ALGO); їх треба слати на POST /fapi/v1/algoOrder з algoType=CONDITIONAL.
   */
  async stopMarket(symbol: string, side: OrderSide, stopPrice: number): Promise<{ orderId: string }> {
    const rules = await this.rules(symbol);
    const tp = roundToTick(stopPrice, rules.tickSize, side === 'BUY' ? 'up' : 'down');
    const r = (await this.rest.request(
      'POST',
      '/fapi/v1/algoOrder',
      {
        algoType: 'CONDITIONAL',
        symbol,
        side,
        type: 'STOP_MARKET',
        triggerPrice: tp.toString(),
        closePosition: 'true',
        workingType: 'MARK_PRICE',
        priceProtect: 'true',
      },
      true,
    )) as { algoId: number };
    return { orderId: `algo-${r.algoId}` };
  }

  /** Скасовує і звичайні, і умовні (algo) ордери символу. */
  async cancelAll(symbol: string): Promise<void> {
    await this.rest.request('DELETE', '/fapi/v1/allOpenOrders', { symbol }, true);
    await this.rest.request('DELETE', '/fapi/v1/algoOpenOrders', { symbol }, true);
  }

  async fundingHistory(symbol: string, startTime: number): Promise<FundingRate[]> {
    const rows = (await this.rest.request('GET', '/fapi/v1/fundingRate', { symbol, startTime, limit: 100 }, false)) as Array<{
      fundingTime: number;
      fundingRate: string;
    }>;
    return rows.map((r) => ({ time: toMs(Number(r.fundingTime)), rate: Number(r.fundingRate) }));
  }

  /** Чи увімкнено режим хеджу (dualSidePosition). Бот працює лише в one-way режимі. */
  async hedgeModeEnabled(): Promise<boolean> {
    const r = (await this.rest.request('GET', '/fapi/v1/positionSide/dual', {}, true)) as { dualSidePosition: boolean };
    return r.dualSidePosition;
  }

  async positions(): Promise<FuturesPosition[]> {
    const rows = (await this.rest.request('GET', '/fapi/v2/positionRisk', {}, true)) as Array<{
      symbol: string;
      positionAmt: string;
      entryPrice: string;
      liquidationPrice: string;
      markPrice: string;
    }>;
    return rows
      .filter((r) => Number(r.positionAmt) !== 0)
      .map((r) => ({
        symbol: r.symbol,
        qty: Number(r.positionAmt),
        entryPrice: Number(r.entryPrice),
        liquidationPrice: Number(r.liquidationPrice),
        markPrice: Number(r.markPrice),
      }));
  }

  async openOrders(): Promise<OpenOrder[]> {
    const rows = (await this.rest.request('GET', '/fapi/v1/openOrders', {}, true)) as Array<{
      orderId: number;
      symbol: string;
      side: OrderSide;
      type: string;
      stopPrice: string;
      origQty: string;
    }>;
    const algo = (await this.rest.request('GET', '/fapi/v1/openAlgoOrders', {}, true)) as Array<{
      algoId: number;
      symbol: string;
      side: OrderSide;
      orderType: string;
      triggerPrice: string;
      quantity: string;
    }>;
    return [
      ...rows.map((r) => ({ orderId: String(r.orderId), symbol: r.symbol, side: r.side, type: r.type, stopPrice: Number(r.stopPrice), qty: Number(r.origQty) })),
      ...algo.map((r) => ({ orderId: `algo-${r.algoId}`, symbol: r.symbol, side: r.side, type: r.orderType, stopPrice: Number(r.triggerPrice), qty: Number(r.quantity) })),
    ];
  }

  async balanceUsdt(): Promise<number> {
    const rows = (await this.rest.request('GET', '/fapi/v2/balance', {}, true)) as Array<{ asset: string; balance: string }>;
    return Number(rows.find((r) => r.asset === 'USDT')?.balance ?? 0);
  }
}

export class BinanceSpot implements SpotApi {
  readonly name: string;
  private rest: Rest;
  private rulesCache = new Map<string, SymbolRules>();
  private tradingUsdt: string[] = [];

  constructor(net: Net, keys: Keys | null) {
    this.name = `binance-spot-${net}`;
    this.rest = new Rest(process.env.BINANCE_SPOT_BASE_URL || URLS[net].spot, keys);
  }

  async init(): Promise<void> {
    await this.rest.syncTime('/api/v3/time');
  }

  async ping(): Promise<boolean> {
    try {
      await this.rest.request('GET', '/api/v3/ping', {}, false);
      return true;
    } catch {
      return false;
    }
  }

  async price(symbol: string): Promise<PriceQuote> {
    const r = (await this.rest.request('GET', '/api/v3/ticker/price', { symbol }, false)) as { price: string };
    return { price: Number(r.price), time: Date.now() };
  }

  async klines(symbol: string, limit: number): Promise<Candle[]> {
    return parseKlines((await this.rest.request('GET', '/api/v3/klines', { symbol, interval: '1d', limit }, false)) as unknown[][]);
  }

  private async loadInfo(): Promise<void> {
    const info = (await this.rest.request('GET', '/api/v3/exchangeInfo', {}, false)) as {
      symbols: Array<{ symbol: string; status: string; quoteAsset: string; filters: Filter[] }>;
    };
    this.tradingUsdt = [];
    for (const s of info.symbols) {
      this.rulesCache.set(s.symbol, parseRules(s.filters));
      if (s.status === 'TRADING' && s.quoteAsset === 'USDT') this.tradingUsdt.push(s.symbol);
    }
  }

  async usdtSymbols(): Promise<string[]> {
    if (!this.tradingUsdt.length) await this.loadInfo();
    return [...this.tradingUsdt];
  }

  async rules(symbol: string): Promise<SymbolRules> {
    if (!this.rulesCache.has(symbol)) await this.loadInfo();
    const r = this.rulesCache.get(symbol);
    if (!r) throw new Error(`Невідомий спот-символ ${symbol}`);
    return r;
  }

  private toFill(symbol: string, side: OrderSide, r: { orderId: number; executedQty: string; cummulativeQuoteQty: string; status: string; fills?: Array<{ commission: string; commissionAsset: string; price: string }> }): Fill {
    const gross = Number(r.executedQty);
    const quote = Number(r.cummulativeQuoteQty);
    const avg = gross > 0 ? quote / gross : 0;
    const base = symbol.replace(/USDT$/, '');
    let baseFee = 0;
    let usdtFee = 0;
    for (const f of r.fills ?? []) {
      if (f.commissionAsset === base) baseFee += Number(f.commission);
      else if (f.commissionAsset === 'USDT') usdtFee += Number(f.commission);
      // комісія в BNB тут не враховується — її видно в балансі BNB
    }
    // при купівлі комісія в базовому активі зменшує отриману кількість
    const qty = side === 'BUY' ? gross - baseFee : gross;
    return { orderId: String(r.orderId), symbol, side, qty, avgPrice: avg, fee: usdtFee + baseFee * avg, status: r.status as Fill['status'] };
  }

  async marketBuyQuote(symbol: string, usdt: number): Promise<Fill> {
    const r = (await this.rest.request(
      'POST',
      '/api/v3/order',
      { symbol, side: 'BUY', type: 'MARKET', quoteOrderQty: usdt.toFixed(2), newOrderRespType: 'FULL' },
      true,
    )) as Parameters<BinanceSpot['toFill']>[2];
    return this.toFill(symbol, 'BUY', r);
  }

  async marketSell(symbol: string, qty: number): Promise<Fill> {
    const rules = await this.rules(symbol);
    const q = floorToStep(qty, rules.stepSize);
    if (q.lte(0)) throw new Error(`${symbol}: кількість після округлення = 0`);
    const r = (await this.rest.request('POST', '/api/v3/order', { symbol, side: 'SELL', type: 'MARKET', quantity: q.toString(), newOrderRespType: 'FULL' }, true)) as Parameters<
      BinanceSpot['toFill']
    >[2];
    return this.toFill(symbol, 'SELL', r);
  }

  async stopLoss(symbol: string, qty: number, stopPrice: number): Promise<{ orderId: string }> {
    const rules = await this.rules(symbol);
    const q = floorToStep(qty, rules.stepSize);
    const sp = roundToTick(stopPrice, rules.tickSize, 'down');
    // ліміт трохи нижче стопу, щоб ордер виконався при різкому русі
    const limit = roundToTick(stopPrice * 0.98, rules.tickSize, 'down');
    const r = (await this.rest.request(
      'POST',
      '/api/v3/order',
      { symbol, side: 'SELL', type: 'STOP_LOSS_LIMIT', timeInForce: 'GTC', quantity: q.toString(), price: limit.toString(), stopPrice: sp.toString() },
      true,
    )) as { orderId: number };
    return { orderId: String(r.orderId) };
  }

  async cancelAll(symbol: string): Promise<void> {
    try {
      await this.rest.request('DELETE', '/api/v3/openOrders', { symbol }, true);
    } catch (e) {
      // -2011: немає відкритих ордерів
      if (!(e instanceof BinanceError && e.body.includes('-2011'))) throw e;
    }
  }

  async openOrders(): Promise<OpenOrder[]> {
    const rows = (await this.rest.request('GET', '/api/v3/openOrders', {}, true)) as Array<{
      orderId: number;
      symbol: string;
      side: OrderSide;
      type: string;
      stopPrice: string;
      origQty: string;
    }>;
    return rows.map((r) => ({ orderId: String(r.orderId), symbol: r.symbol, side: r.side, type: r.type, stopPrice: Number(r.stopPrice), qty: Number(r.origQty) }));
  }

  async balance(asset: string): Promise<number> {
    const r = (await this.rest.request('GET', '/api/v3/account', { omitZeroBalances: true }, true)) as { balances: Array<{ asset: string; free: string; locked: string }> };
    const b = r.balances.find((x) => x.asset === asset);
    return b ? Number(b.free) + Number(b.locked) : 0;
  }
}

export interface ApiRestrictions {
  ipRestrict: boolean;
  enableWithdrawals: boolean;
  enableFutures: boolean;
  enableSpotAndMarginTrading: boolean;
}

/** Права API-ключа (лише mainnet): GET /sapi/v1/account/apiRestrictions */
export async function apiRestrictions(keys: Keys): Promise<ApiRestrictions> {
  const rest = new Rest(URLS.live.spot, keys);
  await rest.syncTime('/api/v3/time');
  return (await rest.request('GET', '/sapi/v1/account/apiRestrictions', {}, true)) as ApiRestrictions;
}

export function publicClients(): { futures: BinanceFutures; spot: BinanceSpot } {
  log.info('Публічні дані: Binance mainnet (без ключів)');
  return { futures: new BinanceFutures('live', null), spot: new BinanceSpot('live', null) };
}
