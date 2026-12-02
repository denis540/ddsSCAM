/**
 * Метрики, критерії проходження і CSV.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BacktestResult, EquityPoint, TradeRecord } from './engine.js';
import { isoDay, yearOf } from '../util/time.js';

export interface Metrics {
  trades: number;
  net: number;
  netPct: number;
  avgTrade: number;
  winRatePct: number;
  maxDrawdownPct: number; // від піку капіталу
  maxDrawdownUsd: number;
  maxDrawdownOfCapitalPct: number; // від початкового капіталу стратегії
  fees: number;
  funding: number;
  slippage: number;
  byYear: Record<string, { trades: number; net: number }>;
  bySymbol: Record<string, number>;
}

export function maxDrawdown(eq: EquityPoint[]): { pct: number; usd: number } {
  let peak = -Infinity;
  let pct = 0;
  let usd = 0;
  for (const p of eq) {
    peak = Math.max(peak, p.equity);
    const dd = peak - p.equity;
    usd = Math.max(usd, dd);
    if (peak > 0) pct = Math.max(pct, (dd / peak) * 100);
  }
  return { pct, usd };
}

export function computeMetrics(r: BacktestResult): Metrics {
  const t = r.trades;
  const finalEq = r.equity.length ? (r.equity[r.equity.length - 1] as EquityPoint).equity : r.initialCapital;
  // Для A результат = сума угод; для B — зміна капіталу (включно з відкритими позиціями)
  const net = r.strategy === 'unlock' ? t.reduce((a, x) => a + x.net, 0) : finalEq - r.initialCapital;
  const dd = maxDrawdown(r.equity);
  const byYear: Metrics['byYear'] = {};
  for (const x of t) {
    const y = String(yearOf(x.exitTime));
    byYear[y] ??= { trades: 0, net: 0 };
    byYear[y].trades++;
    byYear[y].net += x.net;
  }
  if (r.strategy === 'trend') {
    // для B рік = зміна капіталу за рік
    const firstByYear = new Map<string, number>();
    const lastByYear = new Map<string, number>();
    let prev = r.initialCapital;
    for (const p of r.equity) {
      const y = String(yearOf(p.time));
      if (!firstByYear.has(y)) firstByYear.set(y, prev);
      lastByYear.set(y, p.equity);
      prev = p.equity;
    }
    for (const [y, f] of firstByYear) {
      byYear[y] ??= { trades: 0, net: 0 };
      byYear[y].net = (lastByYear.get(y) ?? f) - f;
    }
  }
  return {
    trades: t.length,
    net,
    netPct: (net / r.initialCapital) * 100,
    avgTrade: t.length ? t.reduce((a, x) => a + x.net, 0) / t.length : 0,
    winRatePct: t.length ? (t.filter((x) => x.net > 0).length / t.length) * 100 : 0,
    maxDrawdownPct: dd.pct,
    maxDrawdownUsd: dd.usd,
    maxDrawdownOfCapitalPct: (dd.usd / r.initialCapital) * 100,
    fees: r.feesTotal,
    funding: r.fundingTotal,
    slippage: r.slippageTotal,
    byYear,
    bySymbol: Object.fromEntries([...r.pnlBySymbol.entries()].sort((a, b) => b[1] - a[1])),
  };
}

/** Результат без N найкращих угод (A) */
export function netWithoutTopTrades(trades: TradeRecord[], n: number): number {
  const sorted = [...trades].sort((a, b) => b.net - a.net);
  return sorted.slice(n).reduce((a, x) => a + x.net, 0);
}

/** Результат без найкращої монети (B) */
export function netWithoutBestSymbol(r: BacktestResult): number {
  const vals = [...r.pnlBySymbol.values()].sort((a, b) => b - a);
  return vals.slice(1).reduce((a, x) => a + x, 0);
}

export interface Check {
  name: string;
  pass: boolean;
  detail: string;
}

export function formatMetrics(title: string, m: Metrics): string {
  const f = (x: number) => x.toFixed(2);
  const lines = [
    `== ${title} ==`,
    `Угод: ${m.trades}`,
    `Чистий результат: $${f(m.net)} (${f(m.netPct)}%)`,
    `Середня угода: $${f(m.avgTrade)}`,
    `Прибуткових: ${f(m.winRatePct)}%`,
    `Макс. просадка: ${f(m.maxDrawdownPct)}% від піку, $${f(m.maxDrawdownUsd)} (${f(m.maxDrawdownOfCapitalPct)}% капіталу)`,
    `Комісії: $${f(m.fees)}   Проковзування (оцінка): $${f(m.slippage)}   Фандинг сплачено: $${f(m.funding)}`,
    `По роках: ${Object.entries(m.byYear)
      .map(([y, v]) => `${y}: $${f(v.net)}${v.trades ? ` (${v.trades} уг.)` : ''}`)
      .join(', ')}`,
  ];
  const sym = Object.entries(m.bySymbol);
  if (sym.length) {
    const top = sym.slice(0, 5).map(([s, v]) => `${s} $${f(v)}`).join(', ');
    const worst = sym.slice(Math.max(5, sym.length - 5)).map(([s, v]) => `${s} $${f(v)}`).join(', ');
    lines.push(`Кращі монети: ${top}`);
    if (worst) lines.push(`Гірші монети: ${worst}`);
  }
  return lines.join('\n');
}

export function formatChecks(checks: Check[]): string {
  return checks.map((c) => `${c.pass ? '✔' : '✘'} ${c.name}: ${c.detail}`).join('\n');
}

export function writeReport(dir: string, name: string, r: BacktestResult, m: Metrics, extra = ''): string {
  mkdirSync(dir, { recursive: true });
  const base = join(dir, name);
  const tradeCsv = [
    'strategy,symbol,entry_day,exit_day,entry_price,exit_price,notional,gross,hedge_gross,beta,fees,slippage,funding,net,exit_reason',
    ...r.trades.map((t) =>
      [
        t.strategy,
        t.symbol,
        isoDay(t.entryTime),
        isoDay(t.exitTime),
        t.entryPrice,
        t.exitPrice,
        t.notional.toFixed(2),
        t.gross.toFixed(4),
        t.hedgeGross?.toFixed(4) ?? '',
        t.beta?.toFixed(3) ?? '',
        t.fees.toFixed(4),
        t.slippage.toFixed(4),
        t.funding.toFixed(4),
        t.net.toFixed(4),
        t.exitReason,
      ].join(','),
    ),
  ].join('\n');
  writeFileSync(`${base}-trades.csv`, `${tradeCsv}\n`);
  writeFileSync(`${base}-equity.csv`, `day,equity\n${r.equity.map((p) => `${isoDay(p.time)},${p.equity.toFixed(2)}`).join('\n')}\n`);
  writeFileSync(`${base}-summary.txt`, `${formatMetrics(name, m)}\n${r.notes.length ? `\nПримітки:\n${r.notes.join('\n')}\n` : ''}${extra}\n`);
  return base;
}
