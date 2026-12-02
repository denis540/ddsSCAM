import type { Config } from '../config.js';
import { filterSymbols, localSymbols } from '../data/download.js';
import { fundingFile, readFunding } from '../data/funding.js';
import { loadAll, loadUnlocks } from '../data/load.js';
import type { UnlockMarket } from '../strategies/unlock.js';
import type { FundingRate, Series, UnlockEvent } from '../types.js';

export interface TrendData {
  spot: Map<string, Series>;
  btc: Series;
}

export function loadTrendData(cfg: Config): TrendData {
  const syms = filterSymbols(localSymbols(cfg.data.dir, 'spot'), cfg.data.quoteAsset, cfg.data.excludeBases);
  const spot = loadAll(cfg.data.dir, 'spot', syms);
  const btc = spot.get('BTCUSDT');
  if (!btc) throw new Error('Немає спотових даних BTCUSDT. Запустіть: npm run download');
  return { spot, btc };
}

export interface UnlockData {
  events: UnlockEvent[];
  market: UnlockMarket;
}

export function loadUnlockData(cfg: Config): UnlockData {
  const events = loadUnlocks(cfg.data.dir);
  if (!events.length) throw new Error('data/unlocks.csv порожній або відсутній — див. data/README.md');
  const hedge = cfg.strategies.unlock.hedgeSymbol;
  const symbols = [...new Set([...events.map((e) => e.symbol), hedge])];
  const perps = loadAll(cfg.data.dir, 'futures', symbols);
  const btc = perps.get(hedge);
  if (!btc) throw new Error(`Немає ф'ючерсних даних ${hedge}. Запустіть: npm run download`);
  const funding = new Map<string, FundingRate[]>();
  for (const s of symbols) funding.set(s, readFunding(fundingFile(cfg.data.dir, s)));
  return { events, market: { perps, btc, funding } };
}
