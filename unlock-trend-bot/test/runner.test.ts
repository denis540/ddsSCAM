/**
 * Інтеграція paper-режиму з фальшивими ринковими даними: вхід A зі стопом і хеджем,
 * спрацювання стопу → закриття хеджу, звірка з «біржею», npm run halt.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { PaperBook, PaperFutures, PaperSpot } from '../src/exchange/paper.js';
import type { FuturesApi, SpotApi, SymbolRules } from '../src/exchange/types.js';
import { Runner } from '../src/live/runner.js';
import { StateStore } from '../src/live/state.js';
import { RiskManager } from '../src/risk.js';
import type { Candle } from '../src/types.js';

const rules: SymbolRules = { stepSize: 0.000001, tickSize: 0.000001, minQty: 0, minNotional: 5 };

class FakeMd {
  prices = new Map<string, number>([
    ['ALTUSDT', 10],
    ['BTCUSDT', 100],
    ['ETHUSDT', 50],
  ]);
  async ping() {
    return true;
  }
  async price(s: string) {
    const p = this.prices.get(s);
    if (p === undefined) throw new Error(`no price ${s}`);
    return { price: p, time: Date.now() };
  }
  candles = new Map<string, Candle[]>();
  async klines(s: string): Promise<Candle[]> {
    return this.candles.get(s) ?? [];
  }
  async fundingHistory() {
    return [];
  }
  async lastFundingRate() {
    return 0;
  }
  async rules() {
    return rules;
  }
  async usdtSymbols() {
    return [...this.prices.keys()];
  }
}

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'utb-run-'));
  dirs.push(dir);
  const cfg = loadConfig('config.yaml');
  const md = new FakeMd();
  const book = new PaperBook(join(dir, 'paper.json'), { futuresUsdt: 4000, spotUsdt: 4000 });
  const costs = { futuresFeePct: 0.05, futuresSlippagePct: 0, spotFeePct: 0.075, spotSlippagePct: 0 };
  const futures = new PaperFutures(md as unknown as FuturesApi, book, costs);
  const spot = new PaperSpot(md as unknown as SpotApi, book, costs);
  const alerts: string[] = [];
  const risk = new RiskManager(join(dir, 'risk.json'), (m) => alerts.push(m));
  const store = new StateStore(join(dir, 'bot.json'));
  const runner = new Runner({ cfg, mode: 'paper', futures, spot, risk, store, events: [], alert: (m) => alerts.push(m) });
  return { cfg, md, futures, spot, runner, store, risk, alerts };
}

describe('paper-раннер', () => {
  it('A: шорт + стоп reduce-only + хедж BTC; стоп спрацював → хедж закрито, угода записана', async () => {
    const { md, futures, runner, store } = setup();
    await runner.start();
    await runner.openUnlock('ALTUSDT', 266.67, 1.2, 20, Date.now() + 10 * 86400000, Date.now());
    const pos = await futures.positions();
    expect(pos.find((p) => p.symbol === 'ALTUSDT')!.qty).toBeCloseTo(-26.667, 3);
    expect(pos.find((p) => p.symbol === 'BTCUSDT')!.qty).toBeCloseTo((1.2 * 266.67) / 100, 6);
    expect((await futures.openOrders()).map((o) => [o.symbol, o.type])).toEqual([['ALTUSDT', 'STOP_MARKET']]);
    expect(await runner.reconcile()).toEqual([]);

    md.prices.set('ALTUSDT', 11.6); // +16%: нижче аварійного стопу (+20%) — тримаємо
    await futures.checkStops();
    await runner.monitorUnlock();
    expect(store.state.unlock.positions).toHaveLength(1);
    md.prices.set('ALTUSDT', 12.2); // +22% → аварійний стоп на біржі
    await futures.checkStops();
    await runner.monitorUnlock();
    expect(store.state.unlock.positions).toHaveLength(0);
    expect(await futures.positions()).toEqual([]);
    expect(store.state.trades[0]!.reason).toBe('emergency-stop');
    expect(store.state.trades[0]!.net).toBeLessThan(-40);
  });

  it('A: щоденна перевірка пари за закриттям (як у бектесті) закриває позицію', async () => {
    const { md, runner, store } = setup();
    await runner.start();
    const day = 86_400_000;
    const today = Math.floor(Date.now() / day) * day;
    const t = today - day;
    await runner.openUnlock('ALTUSDT', 300, 1, 20, today + 10 * day, today + 12 * day);
    const c = (o: number, close: number) => ({ openTime: o, open: close, high: close, low: close, close, volume: 1, quoteVolume: 1 });
    md.candles.set('ALTUSDT', [c(t, 11.7)]); // +17% проти рівного BTC
    md.candles.set('BTCUSDT', [c(t, 100)]);
    md.prices.set('ALTUSDT', 11.7);
    await runner.dailyUnlock(t, today);
    expect(store.state.unlock.positions).toHaveLength(0);
    expect(store.state.trades[0]!.reason).toBe('spread-stop');
  });

  it('звірка ловить розбіжність і зупиняє торгівлю', async () => {
    const { futures, runner, store, risk } = setup();
    await runner.start();
    await runner.openUnlock('ALTUSDT', 266.67, 1, 15, Date.now() + 86400000, Date.now());
    // хтось вручну закрив хедж на біржі
    await futures.marketOrder('BTCUSDT', 'SELL', store.state.unlock.positions[0]!.btcQty, true);
    expect((await runner.reconcile()).join()).toContain('BTCUSDT');
    await expect(runner.start()).rejects.toThrow(/Звірка/);
    expect(risk.globalHalt).toMatch(/не збігаються/);
  });

  it('B: купівля зі стопом −20%, halt продає все й зупиняє бота', async () => {
    const { spot, runner, store, risk } = setup();
    await runner.start();
    await runner.trendBuy('ETHUSDT', 500);
    const h = store.state.trend.holdings.ETHUSDT!;
    expect(h.stopPrice).toBeCloseTo(h.avgEntry * 0.8, 9);
    expect((await spot.openOrders())[0]!.type).toBe('STOP_LOSS_LIMIT');
    expect(await runner.reconcile()).toEqual([]);
    await runner.haltAll();
    expect(store.state.trend.holdings).toEqual({});
    expect(await spot.openOrders()).toEqual([]);
    expect(risk.globalHalt).toMatch(/halt/);
  });

  it('A: хедж не відкрився → шорт закрито', async () => {
    const { md, futures, runner, store, alerts } = setup();
    await runner.start();
    md.prices.delete('BTCUSDT');
    const orig = futures.marketOrder.bind(futures);
    futures.marketOrder = async (s, side, q, r) => {
      if (s === 'BTCUSDT') throw new Error('timeout');
      return orig(s, side, q, r);
    };
    md.prices.set('BTCUSDT', 100);
    await runner.openUnlock('ALTUSDT', 266.67, 1, 15, Date.now() + 86400000, Date.now());
    expect(store.state.unlock.positions).toHaveLength(0);
    expect(await futures.positions()).toEqual([]);
    expect(alerts.join()).toMatch(/хедж/);
  }, 20_000);
});
