/**
 * 25.12 Юрій «Постав подвійний захист»: a correct password alone no longer opens the account.
 * The second step is a 6-digit code sent to his own Telegram bot (@groshiok_yurii_bot, only his chat).
 * Phones that are already signed in keep working offline; the code is asked only at a new sign-in.
 * Also: the account locks for an hour after 10 wrong passwords from anywhere, and every new sign-in
 * and every lock is reported in the bot.
 */
import { randomBytes, randomInt, createHash, timingSafeEqual } from 'node:crypto';
import { notifyUser } from './integrations/bankTelegram.js';

const sha = (t: string) => createHash('sha256').update(t).digest();
type Ticket = { userId: string; code: Buffer; exp: number; tries: number };
const tickets = new Map<string, Ticket>();
const failures = new Map<string, { n: number; since: number; lockedUntil: number }>();
const HOUR = 3600_000;

/** After the password is right: send a code. Returns a ticket for the second step, or null when no bot is linked. */
export async function startSecondStep(userId: string, device: string): Promise<string | null> {
  for (const [k, t] of tickets) if (t.exp < Date.now() || t.userId === userId) tickets.delete(k);
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const sent = await notifyUser(userId, `🔐 Код входу в «Гроші ОК»: ${code}\nДіє 5 хвилин. Пристрій: ${device}\nЯкщо це не ви — нікому не кажіть код і змініть пароль у застосунку (Меню).`);
  if (!sent) return null;
  const ticket = randomBytes(24).toString('base64url');
  tickets.set(ticket, { userId, code: sha(code), exp: Date.now() + 5 * 60_000, tries: 0 });
  return ticket;
}

/** Second step. Returns the user id when the code is right; 5 wrong codes cancel the ticket. */
export function checkCode(ticket: string, code: string): { userId?: string; error?: string } {
  const t = tickets.get(ticket);
  if (!t || t.exp < Date.now()) { tickets.delete(ticket); return { error: 'Код застарів. Увійдіть ще раз.' }; }
  const ok = /^\d{6}$/.test(code) && timingSafeEqual(sha(code), t.code);
  if (ok) { tickets.delete(ticket); return { userId: t.userId }; }
  if (++t.tries >= 5) { tickets.delete(ticket); return { error: 'Забагато невірних кодів. Увійдіть ще раз.' }; }
  return { error: 'Невірний код' };
}

/** Account-wide lock (not per address): 10 wrong passwords within an hour lock sign-in for an hour. */
export function locked(userId: string): boolean {
  const f = failures.get(userId);
  return !!f && f.lockedUntil > Date.now();
}
export async function wrongPassword(userId: string, device: string) {
  const now = Date.now();
  let f = failures.get(userId);
  if (!f || now - f.since > HOUR) { f = { n: 0, since: now, lockedUntil: 0 }; failures.set(userId, f); }
  f.n++;
  if (f.n === 3) await notifyUser(userId, `⚠️ Хтось 3 рази ввів невірний пароль до «Гроші ОК». Пристрій: ${device}`);
  if (f.n >= 10 && f.lockedUntil < now) {
    f.lockedUntil = now + HOUR;
    await notifyUser(userId, `⛔ Вхід у «Гроші ОК» заблоковано на годину: 10 невірних паролів. Ваш телефон, де ви вже увійшли, працює як і раніше.`);
  }
}
export function rightPassword(userId: string) { failures.delete(userId); }

export async function signedIn(userId: string, device: string) {
  await notifyUser(userId, `✅ Новий вхід у «Гроші ОК». Пристрій: ${device}\nЯкщо це не ви — змініть пароль у застосунку: усі інші пристрої вийдуть.`);
}

/** A short device description for the messages (no addresses kept anywhere). */
export function deviceOf(ua: string | undefined, ip: string | undefined): string {
  const u = ua ?? '';
  const os = /iPhone/.test(u) ? 'iPhone' : /iPad/.test(u) ? 'iPad' : /Android/.test(u) ? 'Android' : /Mac OS X/.test(u) ? 'Mac' : /Windows/.test(u) ? 'Windows' : /Linux/.test(u) ? 'Linux' : 'невідомий';
  const br = /CriOS|Chrome/.test(u) ? 'Chrome' : /FxiOS|Firefox/.test(u) ? 'Firefox' : /Safari/.test(u) ? 'Safari' : '';
  return `${os}${br ? ', ' + br : ''}${ip ? ', IP ' + ip : ''}`;
}
