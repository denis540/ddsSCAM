export const DAY_MS = 86_400_000;
export const HOUR_MS = 3_600_000;

/**
 * Приводить часову мітку Binance до мілісекунд.
 * У нових спот-архівах (з 2025) час у мікросекундах, у старих — у мілісекундах.
 */
export function toMs(ts: number): number {
  if (!Number.isFinite(ts)) throw new Error(`Некоректний час: ${ts}`);
  if (ts > 1e17) return Math.floor(ts / 1e6); // наносекунди
  if (ts > 1e14) return Math.floor(ts / 1e3); // мікросекунди
  if (ts < 1e11) return ts * 1000; // секунди
  return ts;
}

export function dayStart(ms: number): number {
  return Math.floor(ms / DAY_MS) * DAY_MS;
}

export function parseDate(s: string): number {
  const t = Date.parse(s.length === 10 ? `${s}T00:00:00Z` : s);
  if (Number.isNaN(t)) throw new Error(`Некоректна дата: ${s}`);
  return t;
}

export function isoDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

export function yearOf(ms: number): number {
  return new Date(ms).getUTCFullYear();
}

/** Список місяців YYYY-MM від start до end включно */
export function monthsBetween(start: string, end: string): string[] {
  const out: string[] = [];
  let [y, m] = start.split('-').map(Number) as [number, number];
  const [ey, em] = end.split('-').map(Number) as [number, number];
  while (y < ey || (y === ey && m <= em)) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m++;
    if (m > 12) {
      m = 1;
      y++;
    }
  }
  return out;
}

/** Понеділок поточного тижня UTC (для тижневого ліміту) */
export function weekStart(ms: number): number {
  const d = dayStart(ms);
  const dow = (new Date(d).getUTCDay() + 6) % 7; // 0 = понеділок
  return d - dow * DAY_MS;
}
