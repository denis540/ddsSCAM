/**
 * Команди:
 *   npm run download [-- --market spot|futures|all --symbols A,B --end 2026-11]
 *   npm run funding  [-- --symbols A,B]
 *   npm run backtest -- --strategy unlock|trend [--period train|validation|holdout] [--params config|selected]
 *   npm run research -- --strategy unlock|trend [--holdout]
 *   npm run paper | testnet | live [-- --once]
 *   npm run halt | reconcile | resume [-- --strategy unlock|trend]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig, type Config } from './config.js';
import { downloadKlines, filterSymbols, localSymbols } from './data/download.js';
import { downloadFunding } from './data/funding.js';
import { loadSeries, loadUnlocks } from './data/load.js';
import { loadTrendData, loadUnlockData } from './backtest/datasets.js';
import { buyAndHold } from './backtest/engine.js';
import { computeMetrics, formatChecks, formatMetrics, maxDrawdown, writeReport } from './backtest/report.js';
import {
  assertHoldoutUnused,
  describeRanges,
  eventsIn,
  gridOf,
  lookaheadAudit,
  markHoldoutUsed,
  runTrend,
  runUnlock,
  selectParams,
  trendChecks,
  trendRanges,
  unlockChecks,
  unlockRanges,
  type GridPoint,
  type Period,
  type Selection,
} from './backtest/research.js';
import { ModelCache } from './strategies/trend.js';
import { positionSize } from './strategies/unlock.js';
import { apiRestrictions, BinanceFutures, BinanceSpot, keysFromEnv, publicClients } from './exchange/binance.js';
import { eventPaths, formatStudy, pathsCsv, windowTable } from './backtest/eventStudy.js';
import { PaperBook, PaperFutures, PaperSpot } from './exchange/paper.js';
import type { FuturesApi, SpotApi } from './exchange/types.js';
import { Runner, type Mode } from './live/runner.js';
import { StateStore } from './live/state.js';
import { alert, notify } from './notify.js';
import { assertLiveCapital, RiskManager } from './risk.js';
import { log } from './util/log.js';
import { isoDay } from './util/time.js';

const STATE_DIR = 'state';

function loadEnv(): void {
  if (existsSync('.env')) process.loadEnvFile('.env');
}

function prevMonth(): string {
  const d = new Date();
  const m = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1));
  return m.toISOString().slice(0, 7);
}

function selectedFile(cfg: Config, strategy: string): string {
  return join(cfg.reports.dir, `${strategy}-selected.json`);
}

function loadSelected(cfg: Config, strategy: string): GridPoint {
  const f = selectedFile(cfg, strategy);
  if (!existsSync(f)) throw new Error(`Немає ${f}. Спершу: npm run research -- --strategy ${strategy}`);
  return (JSON.parse(readFileSync(f, 'utf8')) as Selection).params;
}

// ---------------------------------------------------------------------------

async function cmdDownload(cfg: Config, a: Record<string, string | boolean | undefined>): Promise<void> {
  const end = (a.end as string) ?? prevMonth();
  const market = (a.market as string) ?? 'all';
  const symbols = a.symbols ? String(a.symbols).split(',').map((s) => s.trim().toUpperCase()) : undefined;
  if (market === 'spot' || market === 'all') {
    const st = await downloadKlines(cfg, 'spot', { symbols, endMonth: end });
    log.info(`Спот: нових файлів ${st.files}, вже були ${st.skipped}, відсутні ${st.missing}, CHECKSUM ✘ ${st.checksumFailed.length}`);
  }
  if (market === 'futures' || market === 'all') {
    // для A потрібні перпетуали з календаря + BTCUSDT (делістнуті теж є в архіві)
    const events = loadUnlocks(cfg.data.dir);
    const futSyms = symbols ?? (a['all-futures'] ? undefined : [...new Set([...events.map((e) => e.symbol), cfg.strategies.unlock.hedgeSymbol])]);
    const st = await downloadKlines(cfg, 'futures', { symbols: futSyms, endMonth: end });
    log.info(`Ф'ючерси: нових файлів ${st.files}, вже були ${st.skipped}, відсутні ${st.missing}, CHECKSUM ✘ ${st.checksumFailed.length}`);
    await downloadFunding(cfg, futSyms ?? localSymbols(cfg.data.dir, 'futures'), end);
  }
  // звіт про пропуски
  for (const m of ['spot', 'futures'] as const) {
    const syms = filterSymbols(localSymbols(cfg.data.dir, m), cfg.data.quoteAsset, cfg.data.excludeBases);
    let gaps = 0;
    for (const s of syms) gaps += loadSeries(cfg.data.dir, m, s)?.gaps.length ?? 0;
    log.info(`${m}: символів ${syms.length}, пропущених днів усього ${gaps}`);
  }
}

async function cmdFunding(cfg: Config, a: Record<string, string | boolean | undefined>): Promise<void> {
  const syms = a.symbols
    ? String(a.symbols).split(',').map((s) => s.trim().toUpperCase())
    : [...new Set([...loadUnlocks(cfg.data.dir).map((e) => e.symbol), cfg.strategies.unlock.hedgeSymbol])];
  await downloadFunding(cfg, syms, (a.end as string) ?? prevMonth());
}

function auditOrDie(cfg: Config, strategy: 'unlock' | 'trend', data: Parameters<typeof lookaheadAudit>[2], params: GridPoint): void {
  const errs = lookaheadAudit(cfg, strategy, data, params);
  if (errs.length) {
    log.error(`Тест на «майбутнє» НЕ пройдено — бектест недійсний:\n${errs.slice(0, 20).join('\n')}`);
    process.exit(3);
  }
  log.info('Тест на «майбутнє»: OK (сигнали, β, набір монет і ATR не залежать від даних після дня t)');
}

async function cmdBacktest(cfg: Config, a: Record<string, string | boolean | undefined>): Promise<void> {
  const strategy = a.strategy as 'unlock' | 'trend';
  if (strategy !== 'unlock' && strategy !== 'trend') throw new Error('--strategy unlock|trend');
  const period = ((a.period as string) ?? 'train') as Period;
  const params = a.params === 'selected' ? loadSelected(cfg, strategy) : {};
  if (period === 'holdout') {
    const { burned } = assertHoldoutUnused(STATE_DIR, strategy, !!a['force-holdout']);
    if (!burned) markHoldoutUsed(STATE_DIR, strategy, params);
    else log.warn('УВАГА: holdout уже використано — цей результат НЕЧЕСНИЙ');
  }
  if (strategy === 'unlock') {
    const data = loadUnlockData(cfg);
    const ranges = unlockRanges(data.events, cfg.periods.unlock.trainFraction, cfg.periods.unlock.validationFraction);
    log.info(`Періоди A (за подіями):\n${describeRanges(ranges)}`);
    auditOrDie(cfg, strategy, data, params);
    const r = runUnlock(cfg, data, ranges[period], params);
    const m = computeMetrics(r);
    console.log(formatMetrics(`A unlock / ${period}`, m));
    log.info(`Звіт: ${writeReport(cfg.reports.dir, `unlock-${period}`, r, m)}-*`);
  } else {
    const data = loadTrendData(cfg);
    const ranges = trendRanges(cfg);
    auditOrDie(cfg, strategy, data, params);
    const rr = ranges[period];
    const r = runTrend(cfg, data, rr, params, {}, new ModelCache(cfg.strategies.trend.breakoutSource));
    const m = computeMetrics(r);
    const t = cfg.strategies.trend;
    const bh = buyAndHold(data.btc, t.capital, rr.from, rr.to, t.costs.feePct, t.costs.slippagePct);
    const bhNet = (bh[bh.length - 1]?.equity ?? t.capital) - t.capital;
    const extra = `\nBTC купив-і-тримай: $${bhNet.toFixed(2)} (${((bhNet / t.capital) * 100).toFixed(2)}%), макс. просадка ${maxDrawdown(bh).pct.toFixed(2)}%`;
    console.log(formatMetrics(`B trend / ${period} (${isoDay(rr.from)}…${isoDay(rr.to)})`, m) + extra);
    log.info(`Звіт: ${writeReport(cfg.reports.dir, `trend-${period}`, r, m, extra)}-*`);
  }
}

async function cmdEventStudy(cfg: Config, a: Record<string, string | boolean | undefined>): Promise<void> {
  const period = ((a.period as string) ?? 'train') as Period;
  if (period === 'holdout') throw new Error('Event study на holdout заборонено: це «підглядання» у фінальні дані.');
  const u = cfg.strategies.unlock;
  const data = loadUnlockData(cfg);
  const ranges = unlockRanges(data.events, cfg.periods.unlock.trainFraction, cfg.periods.unlock.validationFraction);
  const r = ranges[period];
  const evs = eventsIn(data.events, r).filter((e) => e.pctOfCirculating >= Number(a['min-pct'] ?? 0));
  log.info(`Event study: ${period} ${isoDay(r.from)} … ${isoDay(r.to)}, подій ${evs.length}`);
  const res = eventPaths(evs, data.market, {
    pre: 35,
    post: 14,
    betaLookbackDays: u.betaLookbackDays,
    minAvgDailyQuoteVolume: u.minAvgDailyQuoteVolume,
    volumeLookbackDays: u.volumeLookbackDays,
    minHistoryDays: u.minHistoryDays,
  });
  const offsets = [-30, -21, -14, -7, -3, -1, 0, 1, 3, 7, 14];
  const cats = new Set<string>(u.categories);
  // таблиця вікон — лише для подій, які стратегія справді торгувала б (категорії й розмір з конфігу)
  const table = windowTable(res, [3, 7, 14, 21, 30], [-3, -1, 0, 1, 3, 7], u.costs, (e) => cats.has(e.category) && e.pctOfCirculating >= u.minUnlockPctOfSupply);
  const text = formatStudy(res, offsets, table);
  console.log(text);
  mkdirSync(cfg.reports.dir, { recursive: true });
  writeFileSync(join(cfg.reports.dir, `event-study-${period}.txt`), `${text}\n`);
  writeFileSync(join(cfg.reports.dir, `event-study-${period}-paths.csv`), pathsCsv(res));
  log.info(`Звіт: ${join(cfg.reports.dir, `event-study-${period}`)}.txt і -paths.csv`);
}

/** Перевірка перед запуском: мінімальні розміри біржі, режим позицій, права ключа. */
async function cmdPreflight(cfg: Config, a: Record<string, string | boolean | undefined>): Promise<void> {
  const mode = modeArg(cfg, a);
  const pub = publicClients();
  const out: string[] = [];
  let ok = true;
  const u = cfg.strategies.unlock;
  const t = cfg.strategies.trend;
  const cap = (s: 'unlock' | 'trend') => (mode === 'live' ? cfg.strategies[s].liveCapital : cfg.strategies[s].capital);
  if (u.enabled) {
    const hedge = await pub.futures.rules(u.hedgeSymbol);
    const short = positionSize(cap('unlock'), u);
    const lowBeta = 0.8; // нижня типова межа β альта до BTC
    const fits = short * lowBeta >= hedge.minNotional;
    const needCap = hedge.minNotional / lowBeta / (short / cap('unlock'));
    ok &&= fits;
    out.push(
      `A: капітал $${cap('unlock')}, шорт ≈ $${short.toFixed(2)}, хедж при β=${lowBeta} ≈ $${(short * lowBeta).toFixed(2)}; мінімум ${u.hedgeSymbol} $${hedge.minNotional}` +
        (fits ? ' ✔' : ` ✘ — потрібно ≈ $${Math.ceil(needCap)} капіталу або інший хедж`),
    );
  }
  if (t.enabled) {
    const r = await pub.spot.rules('BTCUSDT');
    const minTrade = (t.rebalanceMinPctOfCapital / 100) * cap('trend');
    const fits = minTrade >= r.minNotional;
    ok &&= fits;
    out.push(`B: капітал $${cap('trend')}, мінімальна угода $${minTrade.toFixed(2)} (мінімум біржі $${r.minNotional})${fits ? ' ✔' : ' ✘'}`);
  }
  if (mode !== 'paper') {
    const net = mode === 'live' ? 'live' : 'testnet';
    if (u.enabled) {
      const f = new BinanceFutures(net, keysFromEnv(net, 'futures'));
      await f.init();
      const dual = await f.hedgeModeEnabled();
      ok &&= !dual;
      out.push(`Ф'ючерси: режим позицій ${dual ? 'hedge ✘ (потрібен one-way)' : 'one-way ✔'}`);
    }
    if (mode === 'live') {
      const r = await apiRestrictions(keysFromEnv('live', 'spot'));
      ok &&= !r.enableWithdrawals && r.ipRestrict;
      out.push(`Ключ: виведення ${r.enableWithdrawals ? 'УВІМКНЕНО ✘' : 'вимкнено ✔'}, обмеження за IP ${r.ipRestrict ? '✔' : 'немає ✘'}`);
    }
  }
  console.log(`${out.join('\n')}\n${ok ? 'Готово до запуску.' : 'Є проблеми — див. ✘.'}`);
  if (!ok) process.exitCode = 2;
}

async function cmdResearch(cfg: Config, a: Record<string, string | boolean | undefined>): Promise<void> {
  const strategy = a.strategy as 'unlock' | 'trend';
  if (strategy !== 'unlock' && strategy !== 'trend') throw new Error('--strategy unlock|trend');
  const grid = gridOf(cfg, strategy);
  mkdirSync(cfg.reports.dir, { recursive: true });

  if (!a.holdout) {
    let sel: Selection;
    if (strategy === 'unlock') {
      const data = loadUnlockData(cfg);
      const ranges = unlockRanges(data.events, cfg.periods.unlock.trainFraction, cfg.periods.unlock.validationFraction);
      log.info(`Періоди A:\n${describeRanges(ranges)}`);
      auditOrDie(cfg, strategy, data, {});
      sel = selectParams(strategy, grid, (p, period) => runUnlock(cfg, data, ranges[period], p), (i, n) => i % 20 === 0 && log.info(`сітка ${i}/${n}`));
    } else {
      const data = loadTrendData(cfg);
      const ranges = trendRanges(cfg);
      auditOrDie(cfg, strategy, data, {});
      const cache = new ModelCache(cfg.strategies.trend.breakoutSource);
      sel = selectParams(strategy, grid, (p, period) => runTrend(cfg, data, ranges[period], p, {}, cache), (i, n) => log.info(`сітка ${i}/${n}`));
    }
    writeFileSync(selectedFile(cfg, strategy), JSON.stringify(sel, null, 2));
    console.log(
      `Обрано (${sel.stable ? 'стабільний' : 'НЕСТАБІЛЬНИЙ — сусіди не всі в плюсі'}): ${JSON.stringify(sel.params)}\n` +
        `train: ${sel.trainScore.toFixed(3)}  validation: ${sel.validationScore.toFixed(3)} ` +
        `(${strategy === 'unlock' ? 'середня угода, $' : 'річна дохідність, %'})\n` +
        `Таблиця: ${selectedFile(cfg, strategy)}\n` +
        `Фінальний прогін (ОДИН раз): npm run research -- --strategy ${strategy} --holdout`,
    );
    return;
  }

  // --- holdout: один раз ---
  const params = loadSelected(cfg, strategy);
  const { burned } = assertHoldoutUnused(STATE_DIR, strategy, !!a['force-holdout']);
  if (!burned) markHoldoutUsed(STATE_DIR, strategy, params);
  const res =
    strategy === 'unlock'
      ? (() => {
          const data = loadUnlockData(cfg);
          auditOrDie(cfg, strategy, data, params);
          const ranges = unlockRanges(data.events, cfg.periods.unlock.trainFraction, cfg.periods.unlock.validationFraction);
          return unlockChecks(cfg, data, ranges.holdout, params, grid);
        })()
      : (() => {
          const data = loadTrendData(cfg);
          auditOrDie(cfg, strategy, data, params);
          return trendChecks(cfg, data, trendRanges(cfg).holdout, params, grid);
        })();
  const m = computeMetrics(res.base);
  const passed = res.checks.filter((c) => !c.name.includes('довідково')).every((c) => c.pass);
  const text =
    `${formatMetrics(`${strategy} / HOLDOUT${burned ? ' (НЕЧЕСНИЙ — повторний прогін)' : ''}`, m)}\n\n` +
    `Критерії:\n${formatChecks(res.checks)}\n\n` +
    (passed ? '✅ Усі критерії виконано — стратегію можна вести в paper (етап 3).' : '❌ Критерії не виконано — стратегія НЕ йде в paper. Нова гіпотеза → нові дані.');
  console.log(text);
  writeReport(cfg.reports.dir, `${strategy}-holdout`, res.base, m, `\n${text}`);
}

// ---------------------------------------------------------------------------

function buildClients(cfg: Config, mode: Mode): { futures: FuturesApi; spot: SpotApi; init: () => Promise<void> } {
  if (mode === 'paper') {
    const pub = publicClients();
    const book = new PaperBook(join(STATE_DIR, 'paper.json'), { futuresUsdt: cfg.strategies.unlock.capital, spotUsdt: cfg.strategies.trend.capital });
    const u = cfg.strategies.unlock.costs;
    const tc = cfg.strategies.trend.costs;
    const costs = { futuresFeePct: u.feePct, futuresSlippagePct: u.btcSlippagePct, spotFeePct: tc.feePct, spotSlippagePct: tc.slippagePct };
    return { futures: new PaperFutures(pub.futures, book, costs), spot: new PaperSpot(pub.spot, book, costs), init: async () => {} };
  }
  const net = mode === 'live' ? 'live' : 'testnet';
  const futures = new BinanceFutures(net, cfg.strategies.unlock.enabled ? keysFromEnv(net, 'futures') : null);
  const spot = new BinanceSpot(net, cfg.strategies.trend.enabled ? keysFromEnv(net, 'spot') : null);
  return {
    futures,
    spot,
    init: async () => {
      if (cfg.strategies.unlock.enabled) await futures.init();
      if (cfg.strategies.trend.enabled) await spot.init();
    },
  };
}

async function makeRunner(cfg: Config, mode: Mode): Promise<{ runner: Runner; risk: RiskManager }> {
  if (mode === 'live') {
    // ключ без права на виведення і з обмеженням за IP — інакше не стартуємо
    const r = await apiRestrictions(keysFromEnv('live', 'spot'));
    if (r.enableWithdrawals || !r.ipRestrict) {
      throw new Error('API-ключ має право на виведення або не обмежений за IP. Виправте в налаштуваннях ключа Binance.');
    }
    assertLiveCapital({
      unlock: cfg.strategies.unlock.enabled ? cfg.strategies.unlock.liveCapital : undefined,
      trend: cfg.strategies.trend.enabled ? cfg.strategies.trend.liveCapital : undefined,
    });
  }
  const { futures, spot, init } = buildClients(cfg, mode);
  await init();
  const risk = new RiskManager(join(STATE_DIR, `risk-${mode}.json`), alert);
  const store = new StateStore(join(STATE_DIR, `bot-${mode}.json`));
  const runner = new Runner({ cfg, mode, futures, spot, risk, store, events: loadUnlocks(cfg.data.dir), alert });
  return { runner, risk };
}

function modeArg(cfg: Config, a: Record<string, string | boolean | undefined>): Mode {
  const m = (a.mode as string) ?? cfg.mode;
  if (m !== 'paper' && m !== 'testnet' && m !== 'live') throw new Error('--mode paper|testnet|live');
  return m;
}

async function cmdRun(cfg: Config, a: Record<string, string | boolean | undefined>): Promise<void> {
  const mode = modeArg(cfg, a);
  if (mode === 'live' && !a['confirm-live']) {
    throw new Error('Live торгує реальними грошима. Лише після етапу 4. Запуск: npm run live -- --confirm-live');
  }
  const { runner } = await makeRunner(cfg, mode);
  if (a.once) {
    await runner.start();
    await runner.tick();
    return;
  }
  process.on('SIGINT', () => runner.stop());
  process.on('SIGTERM', () => runner.stop());
  await runner.loop();
}

async function cmdHalt(cfg: Config, a: Record<string, string | boolean | undefined>): Promise<void> {
  const mode = modeArg(cfg, a);
  const { runner } = await makeRunner(cfg, mode);
  await runner.haltAll();
  await notify(`npm run halt (${mode}): ордери скасовано, позиції закрито`);
}

async function cmdReconcile(cfg: Config, a: Record<string, string | boolean | undefined>): Promise<void> {
  const { runner } = await makeRunner(cfg, modeArg(cfg, a));
  const p = await runner.reconcile();
  console.log(p.length ? `Розбіжності:\n${p.join('\n')}` : 'Позиції й ордери збігаються з біржею.');
  if (p.length) process.exitCode = 2;
}

async function cmdResume(cfg: Config, a: Record<string, string | boolean | undefined>): Promise<void> {
  const mode = modeArg(cfg, a);
  const risk = new RiskManager(join(STATE_DIR, `risk-${mode}.json`));
  const s = a.strategy as 'unlock' | 'trend' | undefined;
  risk.resume(s);
  console.log(`Ручний запуск: ${s ?? 'усі стратегії'} (${mode}) розблоковано.`);
}

async function main(): Promise<void> {
  loadEnv();
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      config: { type: 'string', default: 'config.yaml' },
      strategy: { type: 'string' },
      period: { type: 'string' },
      params: { type: 'string' },
      mode: { type: 'string' },
      market: { type: 'string' },
      symbols: { type: 'string' },
      end: { type: 'string' },
      holdout: { type: 'boolean' },
      'force-holdout': { type: 'boolean' },
      'all-futures': { type: 'boolean' },
      'confirm-live': { type: 'boolean' },
      'min-pct': { type: 'string' },
      once: { type: 'boolean' },
    },
  });
  const cfg = loadConfig(values.config as string);
  const a = values as Record<string, string | boolean | undefined>;
  switch (positionals[0]) {
    case 'download':
      return cmdDownload(cfg, a);
    case 'funding':
      return cmdFunding(cfg, a);
    case 'backtest':
      return cmdBacktest(cfg, a);
    case 'research':
      return cmdResearch(cfg, a);
    case 'run':
      return cmdRun(cfg, a);
    case 'halt':
      return cmdHalt(cfg, a);
    case 'reconcile':
      return cmdReconcile(cfg, a);
    case 'resume':
      return cmdResume(cfg, a);
    case 'event-study':
      return cmdEventStudy(cfg, a);
    case 'preflight':
      return cmdPreflight(cfg, a);
    default:
      console.log('Команди: download | funding | event-study | backtest | research | preflight | run | halt | reconcile | resume');
  }
}

main().catch((e) => {
  log.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});
