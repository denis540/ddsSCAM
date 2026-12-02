import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export interface UnlockPosition {
  symbol: string;
  qty: number; // кількість альткоїна в шорті (додатна)
  entry: number;
  stopPrice: number;
  stopOrderId: string;
  btcQty: number;
  btcEntry: number;
  exitDay: number;
  eventTime: number;
  openedAt: number;
  fees: number;
}

export interface TrendHolding {
  qty: number;
  avgEntry: number;
  costBasis: number;
  stopPrice: number;
  stopOrderId: string | null;
  openedAt: number;
}

export interface ClosedTradeLog {
  strategy: 'unlock' | 'trend';
  symbol: string;
  openedAt: number;
  closedAt: number;
  net: number;
  reason: string;
}

export interface BotState {
  unlock: { positions: UnlockPosition[]; realized: number };
  trend: { holdings: Record<string, TrendHolding>; realized: number; universe: string[]; universeMonth: string };
  trades: ClosedTradeLog[];
  lastDailyRun: string;
}

export function emptyState(): BotState {
  return {
    unlock: { positions: [], realized: 0 },
    trend: { holdings: {}, realized: 0, universe: [], universeMonth: '' },
    trades: [],
    lastDailyRun: '',
  };
}

export class StateStore {
  state: BotState;
  constructor(private file: string) {
    this.state = existsSync(file) ? (JSON.parse(readFileSync(file, 'utf8')) as BotState) : emptyState();
  }
  save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.state, null, 2));
    renameSync(`${this.file}.tmp`, this.file);
  }
}
