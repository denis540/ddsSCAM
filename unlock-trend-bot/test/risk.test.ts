import { describe, expect, it } from 'vitest';
import { HARD_LIMITS, RiskManager, assertLiveCapital } from '../src/risk.js';
import { DAY_MS } from '../src/util/time.js';

const T0 = Date.UTC(2026, 11, 1, 10); // вівторок
const fresh = { priceTime: T0, exchangeUp: true };

function rm() {
  const alerts: string[] = [];
  const r = new RiskManager(null, (m) => alerts.push(m));
  r.init('unlock', 1000, 1000, T0);
  r.init('trend', 1000, 1000, T0);
  return { r, alerts };
}

describe('жорсткі ліміти', () => {
  it('зашиті в код і незмінні', () => {
    expect(Object.isFrozen(HARD_LIMITS)).toBe(true);
    expect(() => {
      (HARD_LIMITS as { DAILY_LOSS_PCT: number }).DAILY_LOSS_PCT = 50;
    }).toThrow();
  });
  it('денний збиток 2% → входи заблоковані до наступної доби UTC', () => {
    const { r } = rm();
    r.updateEquity('unlock', 979, T0 + 1000);
    expect(r.canEnter('unlock', T0 + 2000, fresh).ok).toBe(false);
    expect(r.canEnter('trend', T0 + 2000, fresh).ok).toBe(true); // інша стратегія не зачеплена
    const tomorrow = Date.UTC(2026, 11, 2, 0, 1);
    r.updateEquity('unlock', 979, tomorrow);
    expect(r.canEnter('unlock', tomorrow, { priceTime: tomorrow, exchangeUp: true }).ok).toBe(true);
  });
  it('тижневий збиток 5% → зупинка до ручного запуску', () => {
    const { r } = rm();
    r.updateEquity('trend', 985, T0);
    r.updateEquity('trend', 970, T0 + DAY_MS);
    r.updateEquity('trend', 949, T0 + 2 * DAY_MS);
    expect(r.isHalted('trend')).toMatch(/тижневий/);
    r.updateEquity('trend', 949, T0 + 9 * DAY_MS);
    expect(r.canEnter('trend', T0 + 9 * DAY_MS, { priceTime: T0 + 9 * DAY_MS, exchangeUp: true }).ok).toBe(false);
    r.resume('trend');
    expect(r.isHalted('trend')).toBeNull();
  });
  it('просадка 15% від піку → зупинка', () => {
    const { r } = rm();
    r.updateEquity('trend', 1300, T0 - 30 * DAY_MS);
    for (let i = 0; i < 30; i++) r.updateEquity('trend', 1300 - i * 7, T0 - (29 - i) * DAY_MS);
    expect(r.isHalted('trend')).toMatch(/просадка/);
  });
  it('3 збиткові угоди поспіль (A) → пауза', () => {
    const { r } = rm();
    r.recordClosedTrade('unlock', -1);
    r.recordClosedTrade('unlock', -1);
    r.recordClosedTrade('unlock', 2);
    r.recordClosedTrade('unlock', -1);
    r.recordClosedTrade('unlock', -1);
    expect(r.isHalted('unlock')).toBeNull();
    r.recordClosedTrade('unlock', -1);
    expect(r.isHalted('unlock')).toMatch(/поспіль/);
  });
  it('застарілі ціни (>60 с) або недоступна біржа блокують входи', () => {
    const { r } = rm();
    expect(r.canEnter('unlock', T0 + 61_000, fresh).ok).toBe(false);
    expect(r.canEnter('unlock', T0 + 59_000, fresh).ok).toBe(true);
    expect(r.canEnter('unlock', T0, { priceTime: T0, exchangeUp: false }).ok).toBe(false);
    expect(r.canEnter('unlock', T0, { priceTime: null, exchangeUp: true }).ok).toBe(false);
  });
  it('глобальна зупинка діє на обидві стратегії', () => {
    const { r, alerts } = rm();
    r.haltGlobal('тест');
    expect(r.canEnter('trend', T0, fresh).ok).toBe(false);
    expect(alerts.join()).toContain('тест');
  });
  it('ліквідація не ближче за 2× стоп', () => {
    expect(RiskManager.liquidationOk(100, 115, 149)).toBe(true);
    expect(RiskManager.liquidationOk(100, 115, 125)).toBe(false);
  });
  it('у live не більше $1 000 на стратегію і $2 000 разом', () => {
    expect(() => assertLiveCapital({ unlock: 250, trend: 250 })).not.toThrow();
    expect(() => assertLiveCapital({ unlock: 1500 })).toThrow();
    expect(() => assertLiveCapital({ unlock: 1000, trend: 1000 })).not.toThrow();
  });
});
