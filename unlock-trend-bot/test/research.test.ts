import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { assertHoldoutUnused, cartesian, markHoldoutUsed, neighbors, unlockRanges, eventsIn, trendRanges } from '../src/backtest/research.js';
import { loadConfig, parseConfig } from '../src/config.js';
import { parse } from 'yaml';
import { readFileSync } from 'node:fs';
import type { UnlockEvent } from '../src/types.js';
import { DAY_MS } from '../src/util/time.js';

describe('періоди', () => {
  it('A: 50/25/25 подій за датою, без перетину', () => {
    const ev = Array.from({ length: 40 }, (_, i) => ({ time: Date.UTC(2023, 0, 1) + i * 10 * DAY_MS }) as UnlockEvent);
    const r = unlockRanges(ev, 0.5, 0.25);
    expect(eventsIn(ev, r.train)).toHaveLength(20);
    expect(eventsIn(ev, r.validation)).toHaveLength(10);
    expect(eventsIn(ev, r.holdout)).toHaveLength(10);
    expect(r.train.to).toBeLessThan(r.validation.from);
    expect(r.validation.to).toBeLessThan(r.holdout.from);
  });
  it('B: межі з конфігу', () => {
    const r = trendRanges(loadConfig('config.yaml'));
    expect(new Date(r.holdout.from).toISOString().slice(0, 10)).toBe('2025-07-01');
  });
});

describe('сітка', () => {
  const grid = { a: [1, 2, 3], b: [true, false] };
  it('декартовий добуток', () => expect(cartesian(grid)).toHaveLength(6));
  it('сусіди відрізняються одним параметром на один крок', () => {
    expect(neighbors({ a: 2, b: true }, grid)).toEqual([
      { a: 1, b: true },
      { a: 3, b: true },
      { a: 2, b: false },
    ]);
  });
});

describe('holdout', () => {
  it('другий прогін заборонено без --force-holdout', () => {
    const dir = mkdtempSync(join(tmpdir(), 'utb-'));
    expect(assertHoldoutUnused(dir, 'trend', false).burned).toBe(false);
    markHoldoutUsed(dir, 'trend', { x: 1 });
    expect(() => assertHoldoutUnused(dir, 'trend', false)).toThrow(/вже використано/);
    expect(assertHoldoutUnused(dir, 'trend', true).burned).toBe(true);
    rmSync(dir, { recursive: true });
  });
});

describe('конфіг', () => {
  it('config.yaml валідний', () => expect(loadConfig('config.yaml').strategies.unlock.leverage).toBe(2));
  it('плече понад 2x відхиляється', () => {
    const raw = parse(readFileSync('config.yaml', 'utf8'));
    raw.strategies.unlock.leverage = 5;
    expect(() => parseConfig(raw)).toThrow(/leverage/);
  });
});
