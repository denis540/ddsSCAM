/**
 * Ліміти ризику й аварійна зупинка.
 * Значення ЗАШИТІ в код (Object.freeze) і не читаються з конфігу:
 * змінити їх можна лише правкою коду й перезапуском.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DAY_MS, dayStart, weekStart } from './util/time.js';

export const HARD_LIMITS = Object.freeze({
  /** денний збиток, % капіталу стратегії → нові входи заблоковані до наступної доби UTC */
  DAILY_LOSS_PCT: 2,
  /** тижневий збиток, % капіталу стратегії → зупинка до ручного запуску */
  WEEKLY_LOSS_PCT: 5,
  /** просадка від піку, % → зупинка до ручного запуску */
  MAX_DRAWDOWN_PCT: 15,
  /** A: збиткових угод поспіль → пауза до ручного запуску */
  MAX_CONSECUTIVE_LOSSES_UNLOCK: 3,
  /** A: ліквідація не ближче, ніж N × відстань до стопу */
  LIQ_DISTANCE_MULT: 2,
  /** ціни, старші за це, блокують нові входи */
  PRICE_MAX_AGE_MS: 60_000,
  /** у торгівлі одночасно не більше $2 000 у першій версії */
  MAX_TOTAL_LIVE_CAPITAL: 2000,
  /** на одну стратегію не більше $1 000 */
  MAX_STRATEGY_LIVE_CAPITAL: 1000,
  /** A: спроб відкрити хедж BTC, після чого шорт закривається */
  HEDGE_RETRIES: 3,
  /** A: максимальне плече */
  MAX_LEVERAGE_UNLOCK: 2,
});

export type StrategyId = 'unlock' | 'trend';

interface StrategyRisk {
  capital: number;
  peakEquity: number;
  dayKey: number;
  dayStartEquity: number;
  weekKey: number;
  weekStartEquity: number;
  consecutiveLosses: number;
  blockedUntil: number; // мс; 0 = не заблоковано
  halted: { reason: string; at: string } | null;
}

interface RiskStateFile {
  global: { halted: { reason: string; at: string } | null };
  strategies: Partial<Record<StrategyId, StrategyRisk>>;
}

export interface Decision {
  ok: boolean;
  reason?: string;
}

export function assertLiveCapital(caps: Partial<Record<StrategyId, number>>): void {
  let total = 0;
  for (const [s, c] of Object.entries(caps)) {
    if (c === undefined) continue;
    if (c > HARD_LIMITS.MAX_STRATEGY_LIVE_CAPITAL) {
      throw new Error(`Капітал ${s} $${c} перевищує жорсткий ліміт $${HARD_LIMITS.MAX_STRATEGY_LIVE_CAPITAL}`);
    }
    total += c;
  }
  if (total > HARD_LIMITS.MAX_TOTAL_LIVE_CAPITAL) {
    throw new Error(`Разом $${total} перевищує жорсткий ліміт $${HARD_LIMITS.MAX_TOTAL_LIVE_CAPITAL}`);
  }
}

export class RiskManager {
  private state: RiskStateFile;

  constructor(
    private file: string | null,
    private onAlert: (msg: string) => void = () => {},
  ) {
    this.state = file && existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as RiskStateFile) : { global: { halted: null }, strategies: {} };
  }

  private save(): void {
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.state, null, 2));
    renameSync(tmp, this.file);
  }

  init(strategy: StrategyId, capital: number, equity: number, now: number): void {
    if (!this.state.strategies[strategy]) {
      this.state.strategies[strategy] = {
        capital,
        peakEquity: equity,
        dayKey: dayStart(now),
        dayStartEquity: equity,
        weekKey: weekStart(now),
        weekStartEquity: equity,
        consecutiveLosses: 0,
        blockedUntil: 0,
        halted: null,
      };
    } else {
      (this.state.strategies[strategy] as StrategyRisk).capital = capital;
    }
    this.save();
  }

  private s(strategy: StrategyId): StrategyRisk {
    const s = this.state.strategies[strategy];
    if (!s) throw new Error(`RiskManager: стратегію ${strategy} не ініціалізовано`);
    return s;
  }

  haltGlobal(reason: string): void {
    this.state.global.halted = { reason, at: new Date().toISOString() };
    this.save();
    this.onAlert(`⛔ ТОРГІВЛЮ ЗУПИНЕНО: ${reason}`);
  }

  haltStrategy(strategy: StrategyId, reason: string): void {
    const s = this.s(strategy);
    if (s.halted) return;
    s.halted = { reason, at: new Date().toISOString() };
    this.save();
    this.onAlert(`⛔ Стратегію ${strategy} зупинено до ручного запуску: ${reason}`);
  }

  /** Ручний запуск після перевірки (npm run resume) */
  resume(strategy?: StrategyId): void {
    if (!strategy) this.state.global.halted = null;
    for (const [id, s] of Object.entries(this.state.strategies) as Array<[StrategyId, StrategyRisk]>) {
      if (strategy && id !== strategy) continue;
      s.halted = null;
      s.consecutiveLosses = 0;
      s.peakEquity = s.dayStartEquity; // нова точка відліку просадки
    }
    this.save();
  }

  get globalHalt(): string | null {
    return this.state.global.halted?.reason ?? null;
  }

  isHalted(strategy: StrategyId): string | null {
    return this.state.global.halted?.reason ?? this.state.strategies[strategy]?.halted?.reason ?? null;
  }

  /** Оновлення капіталу стратегії (реалізований + нереалізований результат). */
  updateEquity(strategy: StrategyId, equity: number, now: number): void {
    const s = this.s(strategy);
    const d = dayStart(now);
    const w = weekStart(now);
    if (d !== s.dayKey) {
      s.dayKey = d;
      s.dayStartEquity = equity;
    }
    if (w !== s.weekKey) {
      s.weekKey = w;
      s.weekStartEquity = equity;
    }
    s.peakEquity = Math.max(s.peakEquity, equity);
    const dayLoss = s.dayStartEquity - equity;
    const weekLoss = s.weekStartEquity - equity;
    const dd = s.peakEquity > 0 ? ((s.peakEquity - equity) / s.peakEquity) * 100 : 0;
    if (dayLoss >= (s.capital * HARD_LIMITS.DAILY_LOSS_PCT) / 100 && s.blockedUntil <= now) {
      s.blockedUntil = d + DAY_MS;
      this.onAlert(`⚠ ${strategy}: денний збиток $${dayLoss.toFixed(2)} ≥ ${HARD_LIMITS.DAILY_LOSS_PCT}% — нові входи заблоковані до 00:00 UTC`);
    }
    if (weekLoss >= (s.capital * HARD_LIMITS.WEEKLY_LOSS_PCT) / 100) {
      this.haltStrategy(strategy, `тижневий збиток $${weekLoss.toFixed(2)} ≥ ${HARD_LIMITS.WEEKLY_LOSS_PCT}%`);
    }
    if (dd >= HARD_LIMITS.MAX_DRAWDOWN_PCT) {
      this.haltStrategy(strategy, `просадка ${dd.toFixed(2)}% ≥ ${HARD_LIMITS.MAX_DRAWDOWN_PCT}%`);
    }
    this.save();
  }

  recordClosedTrade(strategy: StrategyId, net: number): void {
    const s = this.s(strategy);
    s.consecutiveLosses = net < 0 ? s.consecutiveLosses + 1 : 0;
    if (strategy === 'unlock' && s.consecutiveLosses >= HARD_LIMITS.MAX_CONSECUTIVE_LOSSES_UNLOCK) {
      this.haltStrategy(strategy, `${s.consecutiveLosses} збиткові угоди поспіль`);
    }
    this.save();
  }

  /** Чи можна відкривати НОВІ позиції. Закриття й стопи дозволені завжди. */
  canEnter(strategy: StrategyId, now: number, opts: { priceTime: number | null; exchangeUp: boolean }): Decision {
    const halted = this.isHalted(strategy);
    if (halted) return { ok: false, reason: `зупинено: ${halted}` };
    const s = this.s(strategy);
    if (s.blockedUntil > now) return { ok: false, reason: 'денний ліміт збитку' };
    if (!opts.exchangeUp) return { ok: false, reason: 'біржа недоступна' };
    if (opts.priceTime === null || now - opts.priceTime > HARD_LIMITS.PRICE_MAX_AGE_MS) {
      return { ok: false, reason: 'ціни застарілі (>60 с)' };
    }
    return { ok: true };
  }

  /** A: ліквідація має бути не ближче за двічі відстань до стопу. */
  static liquidationOk(entry: number, stopPrice: number, liqPrice: number): boolean {
    return Math.abs(liqPrice - entry) >= HARD_LIMITS.LIQ_DISTANCE_MULT * Math.abs(stopPrice - entry);
  }
}
