import { Decimal } from 'decimal.js';

Decimal.set({ precision: 40, rounding: Decimal.ROUND_HALF_EVEN });

export { Decimal };
export const D = (v: Decimal.Value): Decimal => new Decimal(v);
export const ZERO = new Decimal(0);

/** Округлення кількості вниз до кроку лота біржі */
export function floorToStep(qty: Decimal.Value, step: Decimal.Value): Decimal {
  const s = D(step);
  if (s.lte(0)) return D(qty);
  return D(qty).div(s).floor().mul(s);
}

/** Округлення ціни до кроку тіку */
export function roundToTick(price: Decimal.Value, tick: Decimal.Value, mode: 'up' | 'down' | 'nearest' = 'nearest'): Decimal {
  const t = D(tick);
  if (t.lte(0)) return D(price);
  const q = D(price).div(t);
  const r = mode === 'up' ? q.ceil() : mode === 'down' ? q.floor() : q.round();
  return r.mul(t);
}
