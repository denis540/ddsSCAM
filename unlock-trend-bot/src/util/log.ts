/**
 * Логер, що маскує ключі, секрети й підписи.
 * Будь-яке значення з process.env, назва якого містить KEY/SECRET/TOKEN, вирізається з тексту.
 */
const SECRET_NAME = /(KEY|SECRET|TOKEN|PASS)/i;

function secretValues(): string[] {
  return Object.entries(process.env)
    .filter(([k, v]) => SECRET_NAME.test(k) && typeof v === 'string' && v.length >= 6)
    .map(([, v]) => v as string);
}

export function mask(text: string): string {
  let out = text;
  for (const v of secretValues()) out = out.split(v).join(`${v.slice(0, 2)}***`);
  // підписи й ключі в URL / заголовках
  out = out.replace(/(signature=)[0-9a-f]+/gi, '$1***');
  out = out.replace(/(X-MBX-APIKEY["']?\s*[:=]\s*["']?)[A-Za-z0-9]+/gi, '$1***');
  out = out.replace(/(bot)\d+:[A-Za-z0-9_-]+/g, '$1***');
  return out;
}

function fmt(args: unknown[]): string {
  return mask(
    args
      .map((a) => (a instanceof Error ? `${a.message}` : typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' '),
  );
}

let quiet = false;
export function setQuiet(q: boolean): void {
  quiet = q;
}

export const log = {
  info: (...a: unknown[]) => {
    if (!quiet) console.log(`${new Date().toISOString()} INFO  ${fmt(a)}`);
  },
  warn: (...a: unknown[]) => console.warn(`${new Date().toISOString()} WARN  ${fmt(a)}`),
  error: (...a: unknown[]) => console.error(`${new Date().toISOString()} ERROR ${fmt(a)}`),
};
