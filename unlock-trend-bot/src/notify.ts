/**
 * Сповіщення: завжди в лог, і в Telegram, якщо задано TELEGRAM_BOT_TOKEN і TELEGRAM_CHAT_ID.
 */
import { log, mask } from './util/log.js';

export async function notify(text: string): Promise<void> {
  log.warn(`[сповіщення] ${text}`);
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (!token || !chat) return;
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: mask(`unlock-trend-bot: ${text}`) }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (e) {
    log.error('Telegram недоступний', e);
  }
}

/** Синхронна обгортка для колбеків (не чекаємо доставки) */
export const alert = (text: string): void => {
  void notify(text);
};
