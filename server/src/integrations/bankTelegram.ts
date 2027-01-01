import { createHash } from 'node:crypto';
/**
 * Bank notifications from the user's own Telegram (PrivatBank sends payments to its bot chat).
 * The user signs in to Telegram once from the app (the code is typed by the user); the server then
 * listens ONLY to the bank's chat and writes each payment to TALKO:
 *  - known payee (rule) → written at once, comment «Payee (HH:MM)»;
 *  - new payee / income / unclear → waits in the app («На яку статтю?»); the choice becomes a rule.
 * Nothing else from the account is read or stored.
 */
import { shortPayee } from './payeeName.js';
import { scheduleCheck } from './balanceCheck.js';
import { roundAllowed } from '../dbUsage.js';
import { pool } from '../db.js';
import * as OWN from './own.js';
import { decrypt, encrypt, sha256 } from '../secrets.js';
import { parseSms } from '../engine/parser.js';
import { IntegrationError } from './http.js';
import * as TK from './talko.js';

// GramJS is loaded at run time (keeps the rest of the server independent of it)
const mod = async (name: string): Promise<any> => { const m: any = await import(name); return { ...(m.default ?? {}), ...m }; };
async function gram() {
  const [t, s, e] = await Promise.all([mod('telegram'), mod('telegram/sessions/index.js'), mod('telegram/events/index.js')]);
  return { TelegramClient: t.TelegramClient, Api: t.Api, StringSession: s.StringSession, NewMessage: e.NewMessage };
}

interface Live { client: any; chatId: string | null; entity: any; queue: Promise<void>; lastId?: number; fails?: number; warnedAt?: number }
const live = new Map<string, Live>();
const login = new Map<string, { client: any; phone: string; apiId: number; apiHash: string; hash: string; at: number }>();

const BANK_RE = /privat|приват/i;

// ---------- sign-in ----------

export async function status(userId: string) {
  // the app's banner count comes from here: tidy first (own transfers, payees named like a category), at most 4 s
  await Promise.race([tidyInbox(userId).catch(() => {}), new Promise((r) => setTimeout(r, 4000))]);
  const { rows } = await pool.query('SELECT phone, status, bank_chat_name, last_error, updated_at FROM tg_user_sessions WHERE user_id = $1', [userId]);
  const { rows: c } = await pool.query("SELECT count(*)::int AS n FROM bank_inbox WHERE user_id = $1 AND status = 'pending'", [userId]);
  const r = rows[0];
  return r
    ? { status: r.status as string, phone: String(r.phone).replace(/^(\+?\d{3})\d+(\d{2})$/, '$1•••$2'), bankChat: r.bank_chat_name, lastError: r.last_error, pending: c[0].n, running: live.has(userId) }
    : { status: 'off', phone: null, bankChat: null, lastError: null, pending: c[0].n, running: false };
}

export async function startLogin(userId: string, input: { apiId: number; apiHash: string; phone: string }) {
  const phone = input.phone.replace(/[^\d+]/g, '');
  const { TelegramClient, StringSession } = await gram();
  login.get(userId)?.client.disconnect().catch(() => {});
  const client = new TelegramClient(new StringSession(''), input.apiId, input.apiHash, { connectionRetries: 3 });
  client.setLogLevel?.('error');
  await client.connect();
  const { Api } = await gram();
  let sent: any;
  try { sent = await client.invoke(new Api.auth.SendCode({ phoneNumber: phone, apiId: input.apiId, apiHash: input.apiHash, settings: new Api.CodeSettings({}) })); }
  catch (e: any) { await client.disconnect().catch(() => {}); throw new IntegrationError('Telegram: ' + (e?.errorMessage ?? e?.message ?? 'не вдалося надіслати код'), 400); }
  if (!sent.phoneCodeHash) { await client.disconnect().catch(() => {}); throw new IntegrationError('Telegram: цей номер уже увійшов або код не потрібен', 400); }
  login.set(userId, { client, phone, apiId: input.apiId, apiHash: input.apiHash, hash: sent.phoneCodeHash, at: Date.now() });
  await pool.query(`INSERT INTO tg_user_sessions (user_id, api_id, api_hash_enc, phone, status, last_error, updated_at) VALUES ($1,$2,$3,$4,'code',NULL,now())
    ON CONFLICT (user_id) DO UPDATE SET api_id = $2, api_hash_enc = $3, phone = $4, status = 'code', last_error = NULL, updated_at = now()`,
    [userId, input.apiId, encrypt(input.apiHash), phone]);
  return { ok: true, ...describeSent(sent) };
}

/** Where Telegram sent the code, in words for the user. */
function describeSent(sent: any) {
  const kind = (t: any) => String(t?.className ?? '');
  const where = (t: any): string => {
    const k = kind(t);
    if (k.includes('App')) return 'у застосунок Telegram — чат «Telegram» (синя галочка) на будь-якому пристрої, де ви вже увійшли';
    if (k.includes('FragmentSms')) return 'через Fragment (fragment.com)';
    if (k.includes('Sms')) return 'SMS на ваш номер';
    if (k.includes('FlashCall') || k.includes('MissedCall')) return 'дзвінком: код — останні цифри номера, з якого подзвонять';
    if (k.includes('Call')) return 'голосовим дзвінком';
    if (k.includes('SetUpEmailRequired')) return 'потрібна пошта для входу: Telegram просить спершу додати email у Налаштування → Конфіденційність → Пошта для входу';
    if (k.includes('Email')) return `на пошту ${t?.emailPattern ?? ''}`.trim();
    return k || 'невідомо';
  };
  return { sentTo: where(sent.type), next: sent.nextType ? where(sent.nextType) : null, codeLength: sent.type?.length ?? null };
}

/** Ask Telegram to send the code another way (SMS / call) — the «next» way it offered. */
export async function resendCode(userId: string) {
  const l = login.get(userId);
  if (!l) throw new IntegrationError('Почніть спочатку: введіть номер і отримайте код', 400);
  const { Api } = await gram();
  let sent: any;
  try { sent = await l.client.invoke(new Api.auth.ResendCode({ phoneNumber: l.phone, phoneCodeHash: l.hash })); }
  catch (e: any) { throw new IntegrationError('Telegram: ' + (e?.errorMessage === 'SEND_CODE_UNAVAILABLE' ? 'інших способів надіслати код немає' : e?.errorMessage ?? e?.message), 400); }
  l.hash = sent.phoneCodeHash ?? l.hash;
  return { ok: true, ...describeSent(sent) };
}

// ---------- QR sign-in (no code needed: scan with the phone's Telegram) ----------

const qr = new Map<string, { client: any; url: string | null; state: 'wait' | 'password' | 'done' | 'error'; error?: string; hint?: string; pw?: (p: string) => void; at: number }>();

export async function startQr(userId: string, input: { apiId: number; apiHash: string }) {
  const { TelegramClient, StringSession } = await gram();
  const old = qr.get(userId); old?.client.disconnect().catch(() => {});
  const client = new TelegramClient(new StringSession(''), input.apiId, input.apiHash, { connectionRetries: 3 });
  client.setLogLevel?.('error');
  await client.connect();
  const st = { client, url: null as string | null, state: 'wait' as const, at: Date.now() } as any;
  qr.set(userId, st);
  await pool.query(`INSERT INTO tg_user_sessions (user_id, api_id, api_hash_enc, phone, status, last_error, updated_at) VALUES ($1,$2,$3,'qr','qr',NULL,now())
    ON CONFLICT (user_id) DO UPDATE SET api_id = $2, api_hash_enc = $3, status = 'qr', last_error = NULL, updated_at = now()`, [userId, input.apiId, encrypt(input.apiHash)]);
  client.signInUserWithQrCode({ apiId: input.apiId, apiHash: input.apiHash }, {
    qrCode: async (code: any) => { st.url = 'tg://login?token=' + Buffer.from(code.token).toString('base64url'); },
    password: async (hint?: string) => { st.state = 'password'; st.hint = hint; return new Promise<string>((ok) => { st.pw = ok; }); },
    onError: async (e: any) => { st.error = e?.errorMessage ?? e?.message ?? String(e); if (/PASSWORD_HASH_INVALID/.test(st.error)) { st.state = 'password'; return false; } st.state = 'error'; return true; },
  }).then(async () => {
    const me = await client.getMe().catch(() => null);
    const session = client.session.save() as string;
    await client.disconnect().catch(() => {});
    await pool.query("UPDATE tg_user_sessions SET session_enc = $2, phone = $3, status = 'ok', last_error = NULL, updated_at = now() WHERE user_id = $1",
      [userId, encrypt(session), me?.phone ? '+' + me.phone : 'Telegram']);
    st.state = 'done';
    await run(userId).catch((e) => console.error('[bank-tg] run after qr', e?.message ?? e));
  }).catch((e: any) => { if (st.state !== 'done') { st.state = 'error'; st.error = e?.errorMessage ?? e?.message ?? String(e); } });
  // the first QR appears within a second or two
  for (let i = 0; i < 30 && !st.url && st.state === 'wait'; i++) await new Promise((r) => setTimeout(r, 200));
  return qrStatus(userId);
}

export async function qrStatus(userId: string) {
  const st = qr.get(userId);
  if (!st) return { state: 'none' as const };
  let image: string | null = null;
  if (st.url && st.state === 'wait') {
    const Q = await mod('qrcode');
    image = await Q.toDataURL(st.url, { margin: 1, width: 320 });
  }
  return { state: st.state, image, error: st.error ?? null, hint: st.hint ?? null };
}

export async function qrPassword(userId: string, password: string) {
  const st = qr.get(userId);
  if (!st?.pw) throw new IntegrationError('Почніть спочатку', 400);
  st.state = 'wait'; st.error = undefined; const f = st.pw; st.pw = undefined; f(password);
  for (let i = 0; i < 40 && st.state === 'wait'; i++) await new Promise((r) => setTimeout(r, 250));
  return qrStatus(userId);
}

export async function finishLogin(userId: string, input: { code?: string; password?: string }) {
  const l = login.get(userId);
  if (!l) throw new IntegrationError('Почніть спочатку: введіть номер і отримайте код', 400);
  const { Api } = await gram();
  if (input.code) {
    try {
      await l.client.invoke(new Api.auth.SignIn({ phoneNumber: l.phone, phoneCodeHash: l.hash, phoneCode: input.code.replace(/\D/g, '') }));
    } catch (e: any) {
      if (e?.errorMessage === 'SESSION_PASSWORD_NEEDED') {
        await pool.query("UPDATE tg_user_sessions SET status = 'password', updated_at = now() WHERE user_id = $1", [userId]);
        return { needPassword: true };
      }
      throw new IntegrationError('Telegram: ' + (e?.errorMessage === 'PHONE_CODE_INVALID' ? 'невірний код' : e?.errorMessage ?? e?.message), 400);
    }
  } else if (input.password) {
    let err: any = null;
    await l.client.signInWithPassword({ apiId: l.apiId, apiHash: l.apiHash }, { password: async () => input.password!, onError: async (e: any) => { err = e; return true; } }).catch((e: any) => { err = e; });
    if (err) throw new IntegrationError('Telegram: ' + (err?.errorMessage === 'PASSWORD_HASH_INVALID' ? 'невірний пароль' : err?.errorMessage ?? err?.message), 400);
  } else throw new IntegrationError('Введіть код', 400);
  const session = l.client.session.save() as string;
  await l.client.disconnect().catch(() => {});
  login.delete(userId);
  await pool.query("UPDATE tg_user_sessions SET session_enc = $2, status = 'ok', last_error = NULL, updated_at = now() WHERE user_id = $1", [userId, encrypt(session)]);
  await run(userId);
  return { ok: true, ...(await status(userId)) };
}

export async function logout(userId: string) {
  const l = live.get(userId); live.delete(userId);
  if (l) { await l.client.invoke(new (await gram()).Api.auth.LogOut()).catch(() => {}); await l.client.disconnect().catch(() => {}); }
  await pool.query('DELETE FROM tg_user_sessions WHERE user_id = $1', [userId]);
}

// ---------- listening ----------

export async function startAll() {
  const { rows } = await pool.query("SELECT user_id FROM tg_user_sessions WHERE status = 'ok' AND session_enc IS NOT NULL");
  for (const r of rows) run(r.user_id).catch((e) => console.error('[bank-tg] start', e?.message ?? e));
  // safety net: every 10 minutes read the bank chat again (a dropped connection must not lose a payment)
  setInterval(() => { if (!roundAllowed('bank-catchup', 3 * 3600_000)) return; for (const uid of live.keys()) catchUp(uid).catch(() => {}); }, 60 * 60_000).unref();
  // 27.12 Юрій «щоб усі платежі приходили вчасно»: every 5 minutes the last notices of the bank chat are looked at
  // (Telegram only, no database unless something new): a notice the live connection missed is processed now, and a
  // connection that stopped working is restarted. If the bank chat can't be read for ~20 minutes the bot says so.
  setInterval(() => { for (const uid of live.keys()) watchPrivat(uid).catch(() => {}); }, 5 * 60_000).unref();
}

async function watchPrivat(userId: string) {
  const l = live.get(userId); if (!l || !l.entity || !l.chatId || l.lastId === undefined) return;
  try {
    const msgs: any[] = await withTimeout(l.client.getMessages(l.entity, { limit: 15 }), 30_000);
    l.fails = 0;
    const missed = msgs.filter((m) => !m.out && m.id > (l.lastId ?? 0)).sort((a, b) => a.id - b.id);
    if (!missed.length) return;
    // the live listener should have had these: if they are older than 3 minutes it is stuck — reconnect it
    const stuck = missed.some((m) => Date.now() / 1000 - Number(m.date) > 180);
    for (const m of missed) l.queue = l.queue.then(() => handle(userId, l.chatId!, m)).catch((e) => console.error('[bank-tg] watch', e?.message ?? e));
    await l.queue;
    if (stuck) { console.warn('[bank-tg] live listener missed', missed.length, '— reconnecting'); run(userId).catch(() => {}); }
  } catch (e: any) {
    l.fails = (l.fails ?? 0) + 1;
    console.error('[bank-tg] watch failed', l.fails, e?.errorMessage ?? e?.message ?? e);
    if (l.fails >= 2) run(userId).catch(() => {});
    if (l.fails >= 4 && Date.now() - (l.warnedAt ?? 0) > 6 * 3600_000) {
      l.warnedAt = Date.now();
      const msg = String(e?.errorMessage ?? e?.message ?? e);
      await notifyOwners(/AUTH_KEY|SESSION_REVOKED|USER_DEACTIVATED/.test(msg)
        ? '⚠️ Telegram відключив читання повідомлень ПриватБанку (сесія закінчилась). Платежі Привату зараз не надходять. Напишіть Claude — підключимо знову за хвилину.'
        : '⚠️ Вже 20 хвилин не можу прочитати повідомлення ПриватБанку в Telegram. Пробую підключитись знову. Якщо платежі Привату не з\'являтимуться — напишіть Claude.');
    }
  }
}
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);
}

async function run(userId: string) {
  const { rows } = await pool.query('SELECT api_id, api_hash_enc, session_enc FROM tg_user_sessions WHERE user_id = $1', [userId]);
  if (!rows[0]?.session_enc) return;
  const { TelegramClient, StringSession, NewMessage } = await gram();
  live.get(userId)?.client.disconnect().catch(() => {});
  const client = new TelegramClient(new StringSession(decrypt(rows[0].session_enc)), rows[0].api_id, decrypt(rows[0].api_hash_enc), { connectionRetries: 1000, autoReconnect: true });
  client.setLogLevel?.('error');
  await client.connect();
  const l: Live = { client, chatId: null, entity: null, queue: Promise.resolve() };
  live.set(userId, l);
  try {
    await findBankChat(userId, l);
    client.addEventHandler((ev: any) => {
      const m = ev.message; if (!m || m.out) return;
      const chat = String(m.chatId ?? m.peerId?.userId ?? '');
      if (!l.chatId || chat !== l.chatId) return;
      l.queue = l.queue.then(() => handle(userId, chat, m)).catch((e) => console.error('[bank-tg] message', e?.message ?? e));
    }, new NewMessage({}));
    await catchUp(userId);
  } catch (e: any) {
    const msg = e?.errorMessage ?? e?.message ?? String(e);
    await pool.query('UPDATE tg_user_sessions SET last_error = $2, status = $3, updated_at = now() WHERE user_id = $1',
      [userId, msg.slice(0, 300), /AUTH_KEY|SESSION_REVOKED|USER_DEACTIVATED/.test(msg) ? 'expired' : 'ok']);
    throw e;
  }
}

async function findBankChat(userId: string, l: Live) {
  const dialogs = await l.client.getDialogs({ limit: 300 });
  const pick = dialogs.find((d: any) => d.entity?.bot && BANK_RE.test(`${d.title ?? ''} ${d.entity?.username ?? ''}`))
    ?? dialogs.find((d: any) => d.isUser && BANK_RE.test(`${d.title ?? ''} ${d.entity?.username ?? ''}`));
  l.chatId = pick ? String(pick.id) : null;
  l.entity = pick?.entity ?? null;
  await pool.query('UPDATE tg_user_sessions SET bank_chat_id = $2, bank_chat_name = $3, last_error = $4, updated_at = now() WHERE user_id = $1',
    [userId, l.chatId, pick ? (pick.title ?? pick.entity?.username ?? 'ПриватБанк') : null, pick ? null : 'Не знайдено чат ПриватБанку в Telegram']);
  return pick;
}

async function catchUp(userId: string) {
  const l = live.get(userId); if (!l) return;
  if (!l.entity) { if (!(await findBankChat(userId, l))) return; }
  const { rows } = await pool.query('SELECT last_msg_id FROM tg_user_sessions WHERE user_id = $1', [userId]);
  const last = Number(rows[0]?.last_msg_id ?? 0);
  // first start: the last 3 days of messages (20.12: after a restore from a copy; the duplicate check skips what is already recorded);
  // after a long stop (20.12: database down for days) up to 500 missed notices are read, oldest first
  const msgs: any[] = await l.client.getMessages(l.entity, { limit: 500, ...(last ? { minId: last } : {}) });
  const fresh = msgs.filter((m) => !m.out && (last || Date.now() / 1000 - m.date < 72 * 3600)).sort((a, b) => a.id - b.id);
  l.lastId = Math.max(l.lastId ?? 0, last, ...msgs.map((m) => Number(m.id) || 0));
  for (const m of fresh) l.queue = l.queue.then(() => handle(userId, l.chatId!, m)).catch((e) => console.error('[bank-tg] catch-up', e?.message ?? e));
  await l.queue;
}

// ---------- one notification ----------

/** Payee → category from the user's rules (project «Гроші Окей»). */
const RULES: Array<[RegExp, string, string?]> = [
  [/кондитерськ|kaviarnia|doppio|jolly|hochu kavy|red moon|wog|surf\s*caf|nebesn|migdal|myhdal|небесн|play\s*(ресторан|restoran|restaurant)|(ресторан|restoran|restaurant)\s*play/i, 'Кафе-ресторан'],
  [/таврія|tavria|атб|atb|metro|сільпо|silpo|сухофрукт|най-най|продмаркет/i, 'Харчі'],
  [/mastak|мастак|budmahazyn|novapay/i, 'Г-4/1'],
  [/аптек|apteka|сілмед|silmed|терми|мій лікар|oxfmed|inspira|діагностикум/i, "Здоров'я"],
  [/жасмін|zhasmin|щодня|shchodnia/i, 'Побутова хімія'],
  [/zeekr|автомийк|мий сам/i, 'Zeekr'],
  [/portmone.*transport|transport.*portmone/i, 'Транспорт'],
  [/padel|kooperator/i, 'Хобі'],
  [/дніпро-м|dnipro-m/i, 'МебТех'],
  [/l'?sao/i, 'Анжеліка'],
  [/chatgpt|openai|gemini|talko/i, 'ПВ-5', 'ПВ-5'],
];
/** Payees whose comment is always exactly this text, nothing else (Юрій, 14.12: SurfCafe → «SurfCafe»). */
export const FIXED_NOTE: Array<[RegExp, string]> = [
  [/surf\s*caf/i, 'SurfCafe'],
  [/nebesn|migdal|myhdal|небесн/i, 'Небесний мигдаль'],
  [/oxf\s*med/i, 'Аналіз — OXFMED'],
  [/мий\s*сам|myi\s*sam|mii\s*sam|miy\s*sam/i, 'МИЙ САМ'],
  [/play\s*(ресторан|restoran|restaurant|rest\b)|(ресторан|restoran|restaurant)\s*play/i, 'PLAY ресторан'],
];
export const fixedNote = (merchant: string) => FIXED_NOTE.find(([re]) => re.test(merchant))?.[1] ?? null;
const keyOf = (merchant: string) => merchant.toLowerCase().replace(/[’'`ʼ]/g, "'").replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\b\d+\b/g, ' ').replace(/\s+/g, ' ').trim().split(' ').slice(0, 3).join(' ');
const same = (a: string, b: string) => a.toLowerCase().replace(/[’`ʼ]/g, "'").trim() === b.toLowerCase().replace(/[’`ʼ]/g, "'").trim();
const kyivTime = (d: Date) => new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit' }).format(d);
const kyivDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(d);
const num = (s: unknown) => Number(String(s ?? '').replace(/\s/g, '').replace(',', '.').replace(/[^\d.\-]/g, ''));

async function handle(userId: string, chatId: string, m: any) {
  const text = String(m.message ?? '').trim();
  const at = new Date(Number(m.date) * 1000);
  const ins = await pool.query(`INSERT INTO bank_inbox (user_id, chat_id, msg_id, raw, occurred_at) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (user_id, chat_id, msg_id) DO NOTHING RETURNING id`, [userId, chatId, m.id, text || '—', at]);
  await pool.query('UPDATE tg_user_sessions SET last_msg_id = GREATEST(last_msg_id, $2) WHERE user_id = $1', [userId, m.id]);
  const lv = live.get(userId); if (lv && chatId === lv.chatId) lv.lastId = Math.max(lv.lastId ?? 0, Number(m.id) || 0);
  if (!ins.rows.length || !text) return; // seen before
  const id = ins.rows[0].id as number;
  let r: any;
  try { r = await processItem(userId, id, text, at); }
  catch (e: any) { await pool.query("UPDATE bank_inbox SET status = 'pending', error = $2 WHERE id = $1", [id, String(e?.message ?? e).slice(0, 300)]); r = { status: 'error', error: e?.message ?? String(e) }; }
  await notifyBot(userId, id, r).catch((e) => console.error('[bank-tg] notify', e?.message ?? e));
  scheduleCheck(userId);
}

/** The payment a bot line «✅ 770 ₴ — Здоров'я (OXFMED…)» is about: same whole sum (and payee), last 3 days. */
/** The payment named in the bot's «✍️ Напишіть коментар до 1 420 ₴ — Думна Ангелина: …» or «✅ Коментар додано до 57 ₴ — Таврія В: …». */
async function paymentOfPrompt(userId: string, line: string): Promise<number | null> {
  const mm = line.match(/^\s*(?:✍️?|✅)\s*(?:Напишіть коментар до|Коментар додано до)\s*([\d\s\u00a0\u202f]+)\s*₴(?:\s*—\s*([^:]+))?:/u);
  if (!mm) return null;
  const whole = Number(mm[1].replace(/[\s\u00a0\u202f]/g, ''));
  const who = (mm[2] ?? '').trim();
  const { rows } = await pool.query(`SELECT id, merchant FROM bank_inbox WHERE user_id = $1 AND status = 'saved' AND created_at > now() - interval '3 days'
    AND $2 IN (floor(replace(replace(amount, ' ', ''), ',', '.')::numeric), round(replace(replace(amount, ' ', ''), ',', '.')::numeric)) ORDER BY created_at DESC`, [userId, whole]);
  const pick = who ? rows.find((r: any) => String(r.merchant ?? '').trim() === who) ?? rows.find((r: any) => r.merchant && who.startsWith(String(r.merchant).slice(0, 12))) : rows.length === 1 ? rows[0] : null;
  return pick ? Number(pick.id) : null;
}
async function paymentOfLine(userId: string, line: string): Promise<number | null> {
  const mm = line.match(/^\s*[✅🔔]\s*([\d\s\u00a0\u202f]+)\s*₴(?:.*\(([^)]*)\))?/u);
  if (!mm) return null;
  const whole = Number(mm[1].replace(/[\s\u00a0\u202f]/g, ''));
  const { rows } = await pool.query(`SELECT id, merchant FROM bank_inbox WHERE user_id = $1 AND status = 'saved' AND created_at > now() - interval '3 days'
    AND $2 IN (floor(replace(replace(amount, ' ', ''), ',', '.')::numeric), round(replace(replace(amount, ' ', ''), ',', '.')::numeric)) ORDER BY created_at DESC`, [userId, whole]);
  const pick = mm[2] ? rows.find((r: any) => r.merchant && mm[2].startsWith(String(r.merchant).slice(0, 12))) ?? rows[0] : rows[0];
  return pick ? Number(pick.id) : null;
}
/** Tells the user in their «Гроші ОК» bot what happened to a payment (with category buttons for a new payee). */
async function notifyBot(userId: string, id: number, r: any) {
  if (!r || r.status === 'skip') return;
  const { rows } = await pool.query('SELECT token_enc, chat_id FROM bank_bots WHERE user_id = $1', [userId]);
  if (!rows[0]?.chat_id) return;
  const token = decrypt(rows[0].token_enc);
  if (r.status === 'pending') {
    // one side of a transfer between Юрій's own banks: when the other side is already here, it is a «Переказ»
    const paired = await pairTransfers(userId).catch(async (e) => { console.error('[bank] pair', e?.message ?? e); await botCall(token, 'sendMessage', { chat_id: rows[0].chat_id, text: '⚠️ Перевірка переказу не вдалася: ' + String(e?.message ?? e).slice(0, 200) }).catch(() => {}); return new Map<number, string>(); });
    if (paired.has(id)) { if (paired.get(id)) await botCall(token, 'sendMessage', { chat_id: rows[0].chat_id, text: paired.get(id)! }); return; }
  }
  if (r.status !== 'saved' && r.status !== 'dup' && r.status !== 'error') { await askWithButtons(userId, token, rows[0].chat_id, id); return; }
  const line = resultLine(r);
  // a recorded payment gets its own «✍️ Додати коментар» button, so a comment always goes to this one
  const markup = r.status === 'saved' ? { inline_keyboard: [[{ text: '✍️ Додати коментар', callback_data: `m:${id}` }]] } : undefined;
  await botCall(token, 'sendMessage', { chat_id: rows[0].chat_id, text: line, ...(markup ? { reply_markup: markup } : {}) });
}
/**
 * «на яку статтю?» ALWAYS with the category buttons (23.12 Юрій: 1 700 ₴ Володимир Д. came without any buttons).
 * If Telegram refuses the full keyboard, a short one (most used + «Переказ»/«Це дохід»); the message id is kept in asked_msg.
 */
async function askWithButtons(userId: string, token: string, chat: string, id: number) {
  const row = (await pool.query("SELECT id, type, amount, merchant, raw, status FROM bank_inbox WHERE id = $1 AND user_id = $2", [id, userId])).rows[0];
  if (!row || row.status !== 'pending') return;
  const type = row.type === 'income' ? 'income' : 'expense';
  const cats = (await TK.categories(userId).catch(() => [] as any[])).filter((c: any) => c.type === type);
  const text = resultLine({ status: 'pending', type, amount: row.amount, merchant: row.merchant, raw: row.raw }) + '\nНатисніть статтю нижче або напишіть її назву.';
  let sent: any = null;
  if (type === 'income') {
    const what = row.merchant || String(row.raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
    sent = await botCall(token, 'sendMessage', { chat_id: chat, text: `💰 Надійшло ${money0(row.amount)}${what ? ` — ${what}` : ''}.\nЦе переказ між вашими рахунками чи дохід?`,
      reply_markup: { inline_keyboard: [[{ text: '🔁 Переказ між моїми', callback_data: `x:${id}` }], [{ text: '💰 Дохід — обрати статтю', callback_data: `d:${id}` }]] } }).catch((e: any) => { console.error('[bank] ask income', e?.message ?? e); return null; });
    if (sent) { await pool.query('UPDATE bank_inbox SET asked_msg = $2 WHERE id = $1', [id, sent.message_id]); return; }
  }
  try { sent = await botCall(token, 'sendMessage', { chat_id: chat, text, reply_markup: await catKeyboard(userId, id, cats) }); }
  catch (e: any) {
    console.error('[bank] ask keyboard', id, e?.message ?? e);
    try { const k: any = await catKeyboard(userId, id, cats); sent = await botCall(token, 'sendMessage', { chat_id: chat, text, reply_markup: { inline_keyboard: [...k.inline_keyboard.slice(0, 8), k.inline_keyboard[k.inline_keyboard.length - 1]] } }); }
    catch (e2: any) { console.error('[bank] ask short keyboard', id, e2?.message ?? e2); sent = await botCall(token, 'sendMessage', { chat_id: chat, text: text + '\n(кнопки не відкрились — напишіть назву статті у відповідь)' }).catch(() => null); }
  }
  await pool.query('UPDATE bank_inbox SET asked_msg = $2 WHERE id = $1', [id, sent?.message_id ?? -1]);
}
/** Юрій's other accounts in the same currency (the bank's own account left out), in a fixed order: banks first, then by name. */
async function peerAccounts(userId: string, w: any) {
  const accs = ((await TK.accounts(userId)).accounts as any[]).filter((a: any) => String(a.id) !== String(w.account_id) && (a.currency ?? 'UAH') === (w.currency || 'UAH'));
  const bank = (a: any) => /^(приват|моно|кредо)$/i.test(String(a.name).trim()) ? 0 : 1;
  return accs.sort((a: any, b: any) => bank(a) - bank(b) || String(a.name).localeCompare(String(b.name), 'uk')).slice(0, 30);
}
/** «🔁 Переказ між моїми»: from which account the money came (or to which it went) — one tap writes the transfer. */
async function askTransferPeer(userId: string, token: string, chat: string, id: number) {
  const w = (await pool.query('SELECT * FROM bank_inbox WHERE id = $1 AND user_id = $2', [id, userId])).rows[0];
  if (!w) return;
  const peers = await peerAccounts(userId, w);
  const accs = (await TK.accounts(userId)).accounts as any[];
  const here = accs.find((a: any) => String(a.id) === String(w.account_id))?.name ?? 'рахунок';
  const text = w.type === 'expense' ? `🔁 Переказ ${money0(w.amount)} з ${here}. На який рахунок?` : `🔁 Переказ ${money0(w.amount)} на ${here}. З якого рахунку?`;
  const btns = peers.map((a: any, i: number) => ({ text: a.name, callback_data: `p:${id}:${i}` }));
  await pool.query('UPDATE bank_inbox SET peer_asked = true WHERE id = $1', [id]);
  await botCall(token, 'sendMessage', { chat_id: chat, text, reply_markup: { inline_keyboard: [...chunk(btns, 3), [{ text: '⏳ Дочекатися іншого банку', callback_data: `w:${id}` }]] } });
}
/** Payments still waiting whose question went out without buttons (or never): asked again once, with the buttons. */
async function reaskPending(userId: string) {
  const { rows } = await pool.query('SELECT token_enc, chat_id FROM bank_bots WHERE user_id = $1', [userId]);
  if (!rows[0]?.chat_id) return;
  const token = decrypt(rows[0].token_enc);
  const { rows: w } = await pool.query(`SELECT id FROM bank_inbox WHERE user_id = $1 AND status = 'pending' AND asked_msg IS NULL
    AND created_at > now() - interval '3 days' ORDER BY occurred_at LIMIT 10`, [userId]);
  for (const x of w) await askWithButtons(userId, token, rows[0].chat_id, x.id).catch((e) => console.error('[bank] reask', e?.message ?? e));
  // own money waiting for the other bank (24.12 «Поповнення своєї картки» 20 000 ₴): offer the accounts once
  const { rows: own } = await pool.query(`SELECT id FROM bank_inbox WHERE user_id = $1 AND status IN ('wait','ignored') AND NOT peer_asked
    AND type IS NOT NULL AND account_id IS NOT NULL AND created_at > now() - interval '2 days' ORDER BY occurred_at LIMIT 5`, [userId]);
  for (const x of own) await askTransferPeer(userId, token, rows[0].chat_id, x.id).catch((e) => console.error('[bank] peer ask', e?.message ?? e));
}
function resultLine(r: any) {
  if (r.status === 'saved') return `✅ ${money0(r.amount)} — ${r.categoryName ?? ''}${r.merchant ? ` (${r.merchant})` : ''}`;
  if (r.status === 'dup') return `↩︎ ${money0(r.amount)} вже записано — дубль не заношу`;
  if (r.status === 'error') return '⚠️ Не вдалося обробити: ' + r.error + '. Платіж чекає в застосунку.';
  // no payee in the notice: show the bank's own words, so it is clear what the payment is (Юрій, 07.12 «Що за 9 грн»)
  const what = r.merchant || (r.raw ? String(r.raw).replace(/\s+/g, ' ').trim().slice(0, 140) : '');
  return `🔔 ${r.type === 'income' ? 'Дохід' : 'Витрата'} ${money0(r.amount)}${what ? ` — ${what}` : ''}: на яку статтю?`;
}
/**
 * Category buttons, grouped in folders like «Деньги ОК» (Юрій, 06.12): the loose personal categories, ПВ objects
 * and folder buttons (📁 Дім, 📁 Сім'я, 📁 Ауді, 📁 Інвестиції). A folder button opens its own categories with «‹ Назад».
 * TALKO's built-in business categories are left out. Most used first; a folder counts everything inside it.
 * Telegram allows up to 100 buttons.
 */
async function catKeyboard(userId: string, id: number, cats: any[], folderId?: string) {
  const own = cats.filter((c: any) => !/^(exp|inc)_/.test(String(c.id)) && !/^відрядження$/i.test(String(c.name).trim()));
  const t = own[0]?.type === 'income' ? 'i' : 'e';
  const isPv = (c: any) => /пв-?\s*\d/i.test(String(c.name));
  const roots = new Set(own.filter((c: any) => !c.parentId && /особист/i.test(c.name)).map((c: any) => String(c.id)));
  const kids = (fid: string) => own.filter((c: any) => String(c.parentId ?? '') === fid);
  const folders = new Set(own.filter((c: any) => !c.parentId && !roots.has(String(c.id)) && !isPv(c) && kids(String(c.id)).length).map((c: any) => String(c.id)));
  const use = await usage(userId).catch(() => new Map<string, number>());
  const score = (c: any): number => (use.get(String(c.id)) ?? 0) + (folders.has(String(c.id)) ? kids(String(c.id)).reduce((s, k) => s + score(k), 0) : 0);
  const sort = (list: any[]) => list.map((c, i) => ({ c, i, s: score(c) })).sort((a, b) => b.s - a.s || a.i - b.i).map((x) => x.c);
  const btn = (c: any) => folders.has(String(c.id))
    ? { text: '📁 ' + c.name, callback_data: `f:${id}:${t}:${String(c.id).slice(0, 40)}` }
    : { text: c.name, callback_data: `c:${id}:${String(c.id).slice(0, 40)}` };
  if (folderId) {
    const f = own.find((c: any) => String(c.id) === folderId);
    const list = sort(kids(folderId)).slice(0, 96).map(btn);
    return { inline_keyboard: [[{ text: `📁 ${f?.name ?? ''}`, callback_data: 'noop' }], ...chunk(list, 3), [{ text: '‹ Назад', callback_data: `b:${id}:${t}` }]] };
  }
  const top = own.filter((c: any) => {
    const pid = String(c.parentId ?? '');
    if (roots.has(String(c.id))) return false;
    if (!pid) return true; // folders, ПВ objects and other top-level ones
    if (roots.has(pid)) return true;
    return !folders.has(pid) && !own.some((p: any) => String(p.id) === pid); // parent unknown → show loose
  });
  // the bank's +/− can be misread (Юрій, 07.12: «40 ₴ — Переказ зі своєї» showed income categories): one tap swaps the list
  const swap = { text: t === 'i' ? '↔️ Це витрата' : '↔️ Це дохід', callback_data: `s:${id}:${t === 'i' ? 'e' : 'i'}` };
  const move = { text: '🔁 Переказ між моїми', callback_data: `x:${id}` };
  return { inline_keyboard: [...chunk(sort(top).slice(0, 96).map(btn), 3), [swap, move]] };
}
/** How many times each category was used in TALKO in the last 90 days (also the bot's own entries); kept for 6 hours. */
const useCache = new Map<string, { at: number; m: Map<string, number> }>();
async function usage(userId: string): Promise<Map<string, number>> {
  const hit = useCache.get(userId);
  if (hit && Date.now() - hit.at < 6 * 3600_000) return hit.m;
  const day = (d: Date) => d.toISOString().slice(0, 10);
  const r: any = await TK.transactions(userId, { from: day(new Date(Date.now() - 90 * 86400_000)), to: day(new Date()), max: 5000, noOld: true });
  const m = new Map<string, number>();
  for (const t of r.items ?? []) if (t.categoryId) m.set(String(t.categoryId), (m.get(String(t.categoryId)) ?? 0) + 1);
  useCache.set(userId, { at: Date.now(), m });
  return m;
}
function countUse(userId: string, categoryId: string) {
  const m = useCache.get(userId)?.m; if (m) m.set(categoryId, (m.get(categoryId) ?? 0) + 1);
}

const ASK_ALWAYS = /кондитерськ/i;

// Юрій (07.12, 14:57): everything from card 5655 is recorded (a transfer 5655 → *0169 too, he says what it was for);
// only the internet card's own notices are ignored — Privat marks the card as «5*69» (money arriving on it, its purchases)
const INTERNET_CARD = (t: string) => /(^|[^\d*.,])\d\*69(?![\d.,])/.test(t) && !/(^|[^\d*.,])\d\*55(?![\d.,])/.test(t);

export type Pre = { amount: string; currency: string; type: 'income' | 'expense'; merchant: string; accountId: string };
async function processItem(userId: string, id: number, text: string, at: Date, pre?: Pre) {
  const [acc, cats] = await Promise.all([TK.accounts(userId), TK.categories(userId)]);
  const accounts = acc.accounts.map((a: any) => ({ id: String(a.id), name: String(a.name), currency: String(a.currency) }));
  let p: { amount: string | null; currency?: string | null; type: 'income' | 'expense' | null; merchant?: string | null; accountId?: string | null };
  let accountId: string | null; let currency: string; let pb: RegExpMatchArray | null = null;
  if (pre) {
    // monobank webhook (20.12): amount, payee and card come ready; the rest of the way is the same as for Приват
    p = { amount: pre.amount, currency: pre.currency, type: pre.type, merchant: pre.merchant, accountId: pre.accountId };
    currency = pre.currency; accountId = pre.accountId;
  } else {
    p = parseSms(text, accounts, cats.map((c: any) => ({ id: c.id, name: c.name, type: c.type })), { now: at }) as any;
    if (!p.amount) { await pool.query("UPDATE bank_inbox SET status = 'skip' WHERE id = $1", [id]); return { status: 'skip' as const }; } // not a payment (codes, news…)
    // Юрій's internet card *0169 (07.12): ignored — money put on it is recorded once, from Приват, with what it was for
    if (INTERNET_CARD(text)) { await pool.query("UPDATE bank_inbox SET status = 'card' WHERE id = $1", [id]); return { status: 'skip' as const }; }
    currency = p.currency ?? 'UAH';
    const privat = accounts.filter((a) => /^приват$/i.test(a.name.trim()) && a.currency === currency);
    accountId = p.accountId && accounts.some((a) => a.id === p.accountId && BANK_RE.test(a.name)) ? p.accountId : privat[0]?.id ?? null;
    // PrivatBank: «-279.89₴ Дім та ремонт. Щодня 4*55 20:14 Бал. 15 122.11₴» → bank category «Дім та ремонт», payee «Щодня»
    pb = text.match(/^\s*[-+]?[\d\s.,]+\s*(?:₴|грн|uah|\$|usd|€|eur)\s+([^.\n]+)\.\s*(.+?)\s+\d\*\d{2}\b/iu);
  }
  const merchant0 = (pb ? pb[2] : (p.merchant || '')).replace(/\s+/g, ' ').trim();
  // long bank payee → the place's own name (+ kind of business), for every bank (Юрій, 14.12); fixed comments win
  const merchant = fixedNote(merchant0) ?? fixedNote(text) ?? shortPayee(merchant0, pb?.[1] ?? '');
  const learned = (await pool.query('SELECT note FROM payee_notes WHERE user_id = $1 AND key = ANY($2) LIMIT 1', [userId, [keyOf(merchant), keyOf(merchant0)]])).rows[0]?.note as string | undefined;
  const fixed = learned ?? fixedNote(merchant0) ?? fixedNote(text) ?? null;
  const type = p.type;
  let categoryId: string | null = null; let projectName: string | undefined;
  // Юрій's own money (his name, «Мій Кредо IBAN», «поповнення свого рахунку», his own IBAN on the other side): no payee
  // rule and no old «covered» check — pairTransfers alone decides, one notice = one transfer (20.12: two 1 ₴ were merged)
  const ci = (await pool.query('SELECT counter_iban FROM bank_inbox WHERE id = $1', [id])).rows[0]?.counter_iban as string | null | undefined;
  const ownIban = !!ci && (await pool.query('SELECT 1 FROM own_ibans WHERE user_id = $1 AND iban = $2', [userId, sha256(ci)])).rows.length > 0;
  const ownMoney = ownIban || ME.test(merchant0) || ME.test(text);
  // no payee (Кредобанк SMS): no category rule — an empty key matched an old rule and 101 ₴ Кредо → Приват became «Комунальні» (21.12)
  // 24.12 Юрій: money coming IN is always asked — «переказ між рахунками чи дохід?» (no payee rule saves it by itself)
  if (type === 'expense' && !ownMoney && merchant0 && keyOf(merchant0) && !ASK_ALWAYS.test(merchant)) {
    const rule = await pool.query('SELECT category_id FROM payee_rules r WHERE user_id = $1 AND key = ANY($2) AND type = $3 AND NOT EXISTS (SELECT 1 FROM own_categories k WHERE k.user_id = r.user_id AND k.id = r.category_id AND k.archived) ORDER BY key = $4 DESC LIMIT 1', [userId, [keyOf(merchant), keyOf(merchant0)], type, keyOf(merchant)]);
    categoryId = rule.rows[0]?.category_id ?? null;
    if (!categoryId) { const c = categoryByPayee(merchant0, cats, type); if (c) categoryId = String(c.id); }
    if (!categoryId) {
      const hit = type === 'expense' ? RULES.find(([re]) => re.test(merchant) || re.test(text)) : /кешбек|cashback|кешбэк/i.test(text) ? [/./, 'Дивіденди'] as [RegExp, string] : undefined;
      if (hit) { categoryId = cats.find((c: any) => c.type === type && same(c.name, hit[1]))?.id ?? cats.find((c: any) => c.type === type && same(c.name, 'Витрати ' + hit[1]))?.id ?? null; projectName = hit[2]; }
    }
  }
  await pool.query('UPDATE bank_inbox SET type = $2, amount = $3, currency = $4, merchant = $5, account_id = $6, category_id = $7, fixed_note = $8 WHERE id = $1',
    [id, type, p.amount, currency, merchant, accountId, categoryId, fixed]);
  // money moved between Юрій's own accounts and already entered in the app as a transfer: not asked about (Юрій, 10.12)
  if (type && !ownMoney && await transferCovers(userId, { type, accountId, amount: p.amount!, at, id })) {
    await pool.query("UPDATE bank_inbox SET status = 'transfer' WHERE id = $1", [id]);
    return { status: 'skip' as const };
  }
  if (type && accountId && categoryId) {
    const r = await save(userId, id, { categoryId, projectName });
    return { status: r.status as string, amount: p.amount, merchant, type, categoryName: cats.find((c: any) => c.id === categoryId)?.name as string | undefined };
  }
  return { status: 'pending', amount: p.amount, merchant, raw: text, type, categoryName: undefined as string | undefined, cats: cats.filter((c: any) => c.type === (type ?? 'expense')) };
}

/** Writes an inbox item to TALKO (unless the same payment is already there). */
export async function save(userId: string, id: number, choice: { categoryId: string; accountId?: string; type?: 'income' | 'expense'; projectName?: string; remember?: boolean }) {
  const { rows } = await pool.query('SELECT * FROM bank_inbox WHERE id = $1 AND user_id = $2', [id, userId]);
  const it = rows[0]; if (!it) throw new IntegrationError('Не знайдено', 404);
  if (it.status === 'saved') return { status: 'saved', talkoId: it.talko_id };
  const type = (choice.type ?? it.type) as 'income' | 'expense';
  const accountId = choice.accountId ?? it.account_id;
  if (!type || !accountId) throw new IntegrationError('Оберіть рахунок і тип', 400);
  // TALKO keeps the exact amount with kopecks; the app and the bot show whole hryvnias
  const amount = (Math.round(num(it.amount) * 100) / 100).toFixed(2);
  const whole = Math.floor(num(it.amount));
  const at = new Date(it.occurred_at); const day = kyivDay(at);
  if (choice.remember !== false && it.merchant && keyOf(it.merchant) && !ASK_ALWAYS.test(it.merchant)) {
    await pool.query(`INSERT INTO payee_rules (user_id, key, type, category_id) VALUES ($1,$2,$3,$4) ON CONFLICT (user_id, key, type) DO UPDATE SET category_id = $4`,
      [userId, keyOf(it.merchant), type, choice.categoryId]);
  }
  // 27.12 Юрій «обов'язково звертав увагу на дату та час»: a payment is a duplicate ONLY when the date and the time agree.
  // 1) The very same notice seen twice (Приват chat + forwarded to the bot): the same text WITH its time in it
  //    («… 4*55 14:46 Бал. 16 573.84₴»), within a day. Text without a time (Mono lines) is never compared — a Mono
  //    payment is told apart by its own operation id (one row per id, webhook and statement alike).
  const hasTime = /(?:^|\D)([01]?\d|2[0-3]):[0-5]\d(?!\d)/.test(String(it.raw ?? ''));
  const { rows: twin } = hasTime ? await pool.query(`SELECT 1 FROM bank_inbox WHERE user_id = $1 AND id <> $2 AND status IN ('saved','dup')
    AND regexp_replace(raw, '\\s+', ' ', 'g') = regexp_replace($3, '\\s+', ' ', 'g')
    AND abs(extract(epoch FROM occurred_at - $4::timestamptz)) < 86400 LIMIT 1`, [userId, id, it.raw, it.occurred_at]) : { rows: [] as any[] };
  if (twin.length) {
    await pool.query("UPDATE bank_inbox SET status = 'dup', category_id = $2, type = $3, account_id = $4 WHERE id = $1", [id, choice.categoryId, type, accountId]);
    return { status: 'dup' };
  }
  // 2) Already entered by hand in the app: the same account, type and sum, the same day, and its time within an hour of
  //    the bank's time (an entry with no time at all is taken as that payment). Entries made from bank notices don't count.
  const list = await TK.transactions(userId, { from: day, to: day, accountId, type, max: 200 }).catch(() => null);
  if (list) {
    const cand = list.items.filter((x: any) => Math.floor(num(x.amount)) === whole);
    if (cand.length) {
      const ids = cand.map((x: any) => String(x.id));
      const [{ rows: fromBank }, { rows: times }] = await Promise.all([
        pool.query('SELECT talko_id FROM bank_inbox WHERE user_id = $1 AND id <> $2 AND talko_id = ANY($3)', [userId, id, ids]),
        pool.query("SELECT talko_id, to_char(at AT TIME ZONE 'Europe/Kyiv', 'HH24:MI') AS t FROM talko_tx_time WHERE user_id = $1 AND talko_id = ANY($2)", [userId, ids]),
      ]);
      const bankIds = new Set(fromBank.map((r: any) => String(r.talko_id)));
      const timeOf = new Map(times.map((r: any) => [String(r.talko_id), String(r.t)]));
      const mins = (t: string) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
      const bankT = mins(kyivTime(at));
      const hit = cand.some((x: any) => {
        if (bankIds.has(String(x.id))) return false;
        const t = (x.time as string | null) ?? timeOf.get(String(x.id)) ?? null;
        return !t || Math.abs(mins(t) - bankT) <= 60;
      });
      if (hit) {
        await pool.query("UPDATE bank_inbox SET status = 'dup', category_id = $2, type = $3, account_id = $4 WHERE id = $1", [id, choice.categoryId, type, accountId]);
        return { status: 'dup' };
      }
    }
  }
  let projectId: string | null = null;
  if (choice.projectName) projectId = (await TK.projects(userId).catch(() => [])).find((p: any) => same(String(p.name), choice.projectName!))?.id ?? null;
  // 10.12 Юрій: the app first — the entry is in the app now; TALKO gets it as the archive right after (or later, if it fails)
  await pool.query("UPDATE bank_inbox SET status = 'saved', category_id = $2, type = $3, account_id = $4, error = NULL, archive_error = NULL WHERE id = $1",
    [id, choice.categoryId, type, accountId]);
  const talkoId = await archiveOne(userId, id, projectId).catch(() => null);
  scheduleCheck(userId); // 27.12: compare the bank balance with the app a few minutes later
  return { status: 'saved', talkoId };
}

function descOf(it: any) {
  const fixed = it.fixed_note || fixedNote(String(it.merchant ?? ''));
  if (fixed) return fixed;
  const at = kyivTime(new Date(it.occurred_at));
  return it.note ? `${it.note}${it.merchant ? ' — ' + it.merchant : ''} (${at})` : `${it.merchant ? it.merchant + ' ' : ''}(${at})`;
}

/** Puts one recorded bank payment into the TALKO archive (once: an earlier write is looked for first). */
async function archiveOne(userId: string, id: number, projectId: string | null = null): Promise<string | null> {
  if (!(await OWN.isOwn(userId)) && process.env.TALKO_ARCHIVE_WRITES !== '1') return null; // no more writes to TALKO (14.12): kept in the app until the own books take it
  const { rows } = await pool.query("SELECT * FROM bank_inbox WHERE id = $1 AND user_id = $2 AND status = 'saved' AND talko_id IS NULL", [id, userId]);
  const it = rows[0]; if (!it) return null;
  const at = new Date(it.occurred_at);
  const input: TK.TalkoTxInput = { type: it.type, amount: (Math.round(num(it.amount) * 100) / 100).toFixed(2), accountId: it.account_id, categoryId: it.category_id, projectId, date: kyivDay(at), description: descOf(it) };
  try {
    let tid = it.archive_error ? await TK.findNewTransaction(userId, input).catch(() => null) : null;
    if (!tid) {
      let r: any = await TK.addTransaction(userId, input);
      if (r.status === 'needs_confirmation') r = await TK.addTransaction(userId, input, r.confirmationToken);
      tid = r.id ?? null;
    }
    if (!tid) throw new Error('запис не збережено');
    await pool.query('UPDATE bank_inbox SET talko_id = $2, archive_error = NULL WHERE id = $1', [id, tid]);
    // the bank notice joined an entry typed by hand with the same whole sum: the bank's kopecks win (19.12: 57 typed, bank 57.60)
    await pool.query(`UPDATE own_tx SET amount = $3::numeric, amount_base = NULL WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL
      AND floor(amount) = floor($3::numeric) AND amount <> $3::numeric`, [userId, String(tid), input.amount]).catch(() => {});
    await pool.query('INSERT INTO talko_tx_time (user_id, talko_id, at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [userId, String(tid), at]).catch(() => {});
    return String(tid);
  } catch (e: any) {
    await pool.query('UPDATE bank_inbox SET archive_error = $2 WHERE id = $1', [id, String(e?.message ?? e).slice(0, 300)]);
    throw e;
  }
}

/** A comment or category changed in the app after the entry was archived: the archive gets the change. */
async function syncArchived(userId: string, id: number) {
  if (!(await OWN.isOwn(userId)) && process.env.TALKO_ARCHIVE_WRITES !== '1') return;
  const { rows } = await pool.query("SELECT * FROM bank_inbox WHERE id = $1 AND user_id = $2 AND talko_id IS NOT NULL AND archive_dirty", [id, userId]);
  const it = rows[0]; if (!it) return;
  try {
    await TK.editTransaction(userId, String(it.talko_id), { categoryId: it.category_id, description: descOf(it) });
    await pool.query('UPDATE bank_inbox SET archive_dirty = false, archive_error = NULL WHERE id = $1', [id]);
  } catch (e: any) {
    await pool.query('UPDATE bank_inbox SET archive_error = $2 WHERE id = $1', [id, String(e?.message ?? e).slice(0, 300)]);
    throw e;
  }
}

/** Recorded bank payments (or their later changes) not yet in the TALKO archive are sent again (every 15 minutes). */
export async function archivePending() {
  const { rows } = await pool.query("SELECT id, user_id, talko_id FROM bank_inbox WHERE status = 'saved' AND (talko_id IS NULL OR archive_dirty) AND created_at > now() - interval '30 days' ORDER BY id LIMIT 50");
  // until the switch to the app's own books nothing more goes to TALKO (14.12); afterwards these go into the own books
  for (const r of rows) { if (!(await OWN.isOwn(r.user_id)) && process.env.TALKO_ARCHIVE_WRITES !== '1') continue; await (r.talko_id ? syncArchived(r.user_id, r.id) : archiveOne(r.user_id, r.id)).catch((e) => console.error('[bank] archive', r.id, e?.message ?? e)); }
}
export function startArchiver() {
  // a failure here must never take the server down (10.12: a missing column crashed it every 90 s)
  const tick = () => { if (!roundAllowed('bank-archive')) return; archivePending().catch((e) => console.error('[bank] archive round', e?.message ?? e)); };
  setTimeout(() => { tick(); setInterval(tick, 60 * 60_000).unref(); }, 90_000).unref();
}

/** An edit made in the app (comment, category) is what the bank row shows from now on. */
export async function followEdit(userId: string, txId: string, b: { description?: string; categoryId?: string }) {
  const d = b.description == null ? null : b.description.replace(/\s*\(\d{1,2}:\d{2}\)\s*$/, '').trim();
  await pool.query('UPDATE bank_inbox SET fixed_note = COALESCE($3, fixed_note), category_id = COALESCE($4, category_id) WHERE user_id = $1 AND talko_id = $2',
    [userId, txId, d, b.categoryId ?? null]);
}

/** «Запам'ятай» (Юрій, 15.12): the payee of a recorded bank payment always gets this comment (and category); its recorded payments too. */
export async function learnNote(userId: string, x: { accountId: string; amount: string; date: string; note: string; categoryId?: string | null }) {
  const { rows } = await pool.query(`SELECT id, merchant FROM bank_inbox WHERE user_id = $1 AND account_id = $2 AND type = 'expense' AND status = 'saved'
    AND floor(amount::numeric) = floor($3::numeric) AND (occurred_at AT TIME ZONE 'Europe/Kyiv')::date = $4::date ORDER BY id DESC`, [userId, x.accountId, x.amount, x.date]);
  if (!rows.length) throw new IntegrationError('платежу з банку з такою сумою й датою не знайшов', 404);
  if (rows.length > 1 && new Set(rows.map((r) => keyOf(r.merchant ?? ''))).size > 1) throw new IntegrationError('таких платежів кілька від різних отримувачів', 409);
  const merchant = String(rows[0].merchant ?? ''); const key = keyOf(merchant);
  if (!key) throw new IntegrationError('у платежу немає назви отримувача', 409);
  const note = x.note.replace(/\s+/g, ' ').trim().slice(0, 300);
  await pool.query('INSERT INTO payee_notes (user_id, key, note) VALUES ($1,$2,$3) ON CONFLICT (user_id, key) DO UPDATE SET note = $3', [userId, key, note]);
  if (x.categoryId) await pool.query(`INSERT INTO payee_rules (user_id, key, type, category_id) VALUES ($1,$2,'expense',$3) ON CONFLICT (user_id, key, type) DO UPDATE SET category_id = $3`, [userId, key, x.categoryId]);
  const all = (await pool.query("SELECT id, merchant, talko_id FROM bank_inbox WHERE user_id = $1 AND type = 'expense'", [userId])).rows.filter((r) => keyOf(r.merchant ?? '') === key);
  let n = 0;
  for (const r of all) {
    await pool.query('UPDATE bank_inbox SET fixed_note = $2, category_id = COALESCE($3, category_id) WHERE id = $1', [r.id, note, x.categoryId ?? null]);
    if (r.talko_id) n += (await pool.query('UPDATE own_tx SET description = $3, category_id = COALESCE($4, category_id) WHERE user_id = $1 AND id = $2 AND deleted_at IS NULL', [userId, String(r.talko_id), note, x.categoryId ?? null])).rowCount ?? 0;
  }
  return { merchant, changed: n };
}

/** Puts Юрій's comment in front of the recorded operation's description: what it was for first, then the payee and the bank's time. */
async function addComment(userId: string, id: number, comment: string): Promise<string> {
  const { rows } = await pool.query("SELECT talko_id, amount, merchant, occurred_at FROM bank_inbox WHERE id = $1 AND user_id = $2 AND status = 'saved'", [id, userId]);
  const it = rows[0];
  if (!it) return '⚠️ Не знайшов цю операцію — коментар не додано.';
  const c = comment.replace(/\s+/g, ' ').trim().slice(0, 300);
  // the comment is kept with the entry in the app; the archive gets it now or when the entry reaches it
  await pool.query('UPDATE bank_inbox SET note = $2, archive_dirty = (talko_id IS NOT NULL) WHERE id = $1', [id, c]);
  if (it.talko_id) await syncArchived(userId, id).catch(() => { /* the archive gets it on the next round */ });
  // 30.12 Юрій: no «✅ Коментар додано» reply — the comment is visible anyway; only a failure is told
  return '';
}

export async function inbox(userId: string) {
  await Promise.race([tidyInbox(userId).catch(() => {}), new Promise((r) => setTimeout(r, 4000))]);
  const { rows } = await pool.query(`SELECT id, raw, type, amount, currency, merchant, occurred_at AS "occurredAt", account_id AS "accountId", category_id AS "categoryId", status, error,
    talko_id AS "talkoId", note, fixed_note AS "fixedNote", archive_error AS "archiveError", archive_dirty AS "archiveDirty"
    FROM bank_inbox WHERE user_id = $1 AND (status = 'pending' OR (status IN ('saved','dup') AND created_at > now() - interval '3 days')) ORDER BY occurred_at DESC LIMIT 100`, [userId]);
  return rows;
}

/** Is there a transfer (entered in the app) that this bank notice is one side of? Same account, sum and day (±1). */
async function transferCovers(userId: string, x: { type: string; accountId: string | null; amount: string; at: Date; id?: number }) {
  const { rows } = await pool.query(
    "SELECT from_account_id, to_account_id, amount::text, amount_to::text FROM talko_transfer_log WHERE user_id = $1 AND op_date BETWEEN ($2::timestamptz AT TIME ZONE 'Europe/Kyiv')::date - 1 AND ($2::timestamptz AT TIME ZONE 'Europe/Kyiv')::date + 1",
    [userId, x.at.toISOString()]);
  const a = num(x.amount);
  const hits = rows.filter((t: any) => x.type === 'income'
    ? (!x.accountId || t.to_account_id === x.accountId) && num(t.amount_to ?? t.amount) === a
    : (!x.accountId || t.from_account_id === x.accountId) && num(t.amount) === a).length;
  if (!hits) return false;
  // 27.12: one transfer stands for ONE notice on each side — a second payment of the same sum the next day is a new payment
  const { rows: used } = await pool.query(`SELECT count(*)::int AS n FROM bank_inbox WHERE user_id = $1 AND status = 'transfer' AND type = $2
    AND ($3::text IS NULL OR account_id = $3) AND abs(extract(epoch FROM occurred_at - $4::timestamptz)) < 2 * 86400
    AND replace(replace(amount, ' ', ''), ',', '.')::numeric = $5 AND ($6::int IS NULL OR id <> $6)`, [userId, x.type, x.accountId, x.at.toISOString(), a, x.id ?? null]);
  return hits > used[0].n;
}
/**
 * Transfers made in the app (also ones still on the phone, not in TALKO yet): bank notices that are their two sides
 * stop waiting for a category. Returns how many were taken off the list.
 */
export async function coverByTransfers(userId: string, list: Array<{ fromAccountId: string; toAccountId: string; amount: string; amountTo?: string; date?: string }>) {
  const { rows } = await pool.query("SELECT id, type, amount, account_id, occurred_at FROM bank_inbox WHERE user_id = $1 AND status IN ('pending','wait') AND occurred_at > now() - interval '10 days'", [userId]);
  const done: Array<{ id: number; amount: string }> = [];
  for (const it of rows) {
    const day = new Date(it.occurred_at).getTime();
    const hit = list.some((t) => {
      const td = t.date ? Date.parse(t.date + 'T12:00:00Z') : Date.now();
      if (Math.abs(td - day) > 1.5 * 86400_000) return false;
      return it.type === 'income'
        ? (!it.account_id || it.account_id === t.toAccountId) && num(t.amountTo ?? t.amount) === num(it.amount)
        : (!it.account_id || it.account_id === t.fromAccountId) && num(t.amount) === num(it.amount);
    });
    if (hit) { await pool.query("UPDATE bank_inbox SET status = 'transfer' WHERE id = $1 AND status IN ('pending','wait')", [it.id]); done.push({ id: it.id, amount: it.amount }); }
  }
  if (done.length) {
    const { rows: b } = await pool.query('SELECT token_enc, chat_id FROM bank_bots WHERE user_id = $1', [userId]);
    if (b[0]?.chat_id) for (const d of done) await botCall(decrypt(b[0].token_enc), 'sendMessage', { chat_id: b[0].chat_id, text: `🔁 ${money0(d.amount)} — це ваш переказ між рахунками, вже є в застосунку. Не питаю.` }).catch(() => {});
  }
  return done.length;
}

export async function ignore(userId: string, id: number) {
  await pool.query("UPDATE bank_inbox SET status = 'ignored' WHERE id = $1 AND user_id = $2", [id, userId]);
}

// ---------- the user's own bot: forward PrivatBank notifications to it ----------

const API = 'https://api.telegram.org';
async function botCall(token: string, method: string, params: object = {}, signal?: AbortSignal): Promise<any> {
  const res = await fetch(`${API}/bot${token}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params), signal });
  const data: any = await res.json().catch(() => ({}));
  if (!res.ok || !data.ok) throw new IntegrationError(data.description ?? `Telegram HTTP ${res.status}`, res.status);
  return data.result;
}
const pollers = new Map<string, AbortController>();

export async function botStatus(userId: string) {
  const { rows } = await pool.query('SELECT username, chat_id, link_code, last_error FROM bank_bots WHERE user_id = $1', [userId]);
  const r = rows[0];
  return r ? { connected: true, username: r.username, linked: !!r.chat_id, linkCode: r.link_code, lastError: r.last_error } : { connected: false };
}

export async function setBot(userId: string, token: string) {
  token = token.trim();
  if (!/^\d+:[A-Za-z0-9_-]{30,}$/.test(token)) throw new IntegrationError('Невірний формат токена. Скопіюйте його з @BotFather повністю.', 400);
  const me = await botCall(token, 'getMe');
  await botCall(token, 'deleteWebhook').catch(() => {});
  const code = Math.random().toString(36).slice(2, 8);
  await pool.query(`INSERT INTO bank_bots (user_id, token_enc, username, link_code, chat_id, update_offset, last_error, updated_at) VALUES ($1,$2,$3,$4,NULL,0,NULL,now())
    ON CONFLICT (user_id) DO UPDATE SET token_enc = $2, username = $3, link_code = $4, chat_id = NULL, update_offset = 0, last_error = NULL, updated_at = now()`,
    [userId, encrypt(token), me.username, code]);
  startBot(userId);
  return botStatus(userId);
}

export async function removeBot(userId: string) {
  pollers.get(userId)?.abort(); pollers.delete(userId);
  await pool.query('DELETE FROM bank_bots WHERE user_id = $1', [userId]);
}

/** The bot sorts the waiting notices out by itself: own transfers paired, payees named like a category recorded.
 *  Runs when the app opens the list, at start, and on every message to the bot (21.12: it waited for a message). */
const tidied = new Map<string, number>();
export async function tidyInbox(userId: string) {
  if (Date.now() - (tidied.get(userId) ?? 0) < 20_000) return;
  tidied.set(userId, Date.now());
  const m = await pairTransfers(userId).catch((e) => { console.error('[bank] tidy', e?.message ?? e); return new Map<number, string>(); });
  const lines = [...new Set(m.values())].filter(Boolean);
  lines.push(...await autoByName(userId).catch((e) => { console.error('[bank] autoByName', e?.message ?? e); return [] as string[]; }));
  lines.push(...await settle2412(userId).catch((e) => { console.error('[bank] settle2412', e?.message ?? e); return [] as string[]; }));
  lines.push(...await settle0101(userId).catch((e) => { console.error('[bank] settle0101', e?.message ?? e); return [] as string[]; }));
  lines.push(...await settle2112(userId).catch((e) => { console.error('[bank] settle2112', e?.message ?? e); return [] as string[]; }));
  // 31.12: settle3012 (the lost 14:05 SMS) is done — it re-ran after each restart; now the 30.12 card → Кишеня move is set right
  await import('./smsHook.js').then((m) => m.settleMove3012(userId)).catch((e) => console.error('[bank] settleMove3012', e?.message ?? e));
  lines.push(...await repairMonoRepeats(userId).catch((e) => { console.error('[bank] repairMonoRepeats', e?.message ?? e); return [] as string[]; }));
  if (lines.length) await notifyOwners(lines.join('\n'));
  await reaskPending(userId).catch((e) => console.error('[bank] reask', e?.message ?? e));
}
/** 27.12 Юрій «Чого не записується 150₴ на статтю Нік»: a Mono payment equal in text to an earlier one (same sum, same payee,
 *  another day — Никита Сыночек 150 ₴ on 23.12, 26.12, 27.12) was taken for the same notice and left out as a repeat.
 *  Such rows are saved again now (the same-day/same-sum check in save() still guards against real doubles). */
async function repairMonoRepeats(userId: string): Promise<string[]> {
  const { rows } = await pool.query(`SELECT b.id, b.amount, b.merchant, b.category_id, b.type, b.account_id FROM bank_inbox b
    WHERE b.user_id = $1 AND b.status = 'dup' AND b.talko_id IS NULL AND b.raw LIKE 'monobank %' AND b.category_id IS NOT NULL AND b.account_id IS NOT NULL
      AND b.created_at > now() - interval '30 days'
      AND NOT EXISTS (SELECT 1 FROM bank_inbox o WHERE o.user_id = b.user_id AND o.id <> b.id AND o.status IN ('saved','dup')
        AND regexp_replace(o.raw, '\\s+', ' ', 'g') = regexp_replace(b.raw, '\\s+', ' ', 'g') AND abs(extract(epoch FROM o.occurred_at - b.occurred_at)) < 120)
    ORDER BY b.occurred_at`, [userId]);
  const out: string[] = [];
  for (const r of rows) {
    await pool.query("UPDATE bank_inbox SET status = 'pending' WHERE id = $1 AND status = 'dup'", [r.id]);
    try {
      const x = await save(userId, r.id, { categoryId: String(r.category_id), type: r.type, accountId: String(r.account_id), remember: false });
      if (x.status === 'saved') out.push(`✅ ${money0(r.amount)} — ${r.merchant ?? ''} записано (раніше помилково вважалося повтором)`);
    } catch (e: any) { console.error('[bank] repairMonoRepeats', r.id, e?.message ?? e); }
  }
  return out;
}
/** 24.12 Юрій: «Поповнення своєї картки» +20 000 ₴ on Приват = transfer from «Мої гроші» to Приват (one «Переказ», no income). */
/**
 * 30.12 Юрій «хай находить 2-й платіж»: Кредобанк SMS «30.12.26 14:05 Spysannia 10000.00 UAH. Zalyshok: 10905.00» (his
 * screenshot) never reached the server; only the 14:04 one (залишок 20 905) did. It goes in exactly as if the SMS had
 * come — once (the SMS key holds date, time, sum and balance), only next to that 14:04 SMS, and the bot asks the category.
 */
let settled3012 = false;
export let settle3012Note = '';
async function settle3012(userId: string) {
  if (settled3012 || Date.now() > Date.parse('2027-01-03T00:00:00Z')) return;
  settle3012Note = 'run ' + new Date().toISOString();
  const { rows } = await pool.query(`SELECT 1 FROM bank_inbox WHERE user_id = $1 AND chat_id = 'kredo' AND raw = 'Кредобанк −10000.00 UAH · залишок 20905.00'
    AND (occurred_at AT TIME ZONE 'Europe/Kyiv')::date = '2026-12-30'`, [userId]);
  if (!rows.length) { settle3012Note += ' · no 14:04 row'; return; }
  const { kredoFromText } = await import('./smsHook.js');
  try {
    const n = await kredoFromText(userId, '30.12.26 14:05 Spysannia 10000.00 UAH. Zalyshok: 10905.00 UAH. Overdraft: 0.00 UAH. Dostupno: 10905.00 UAH');
    settled3012 = true; settle3012Note += ' · parsed ' + n;
  } catch (e: any) { settle3012Note += ' · error ' + String(e?.message ?? e).slice(0, 200); }
}

async function settle2412(userId: string): Promise<string[]> {
  const { rows } = await pool.query(`SELECT * FROM bank_inbox WHERE user_id = $1 AND type = 'income' AND status IN ('pending','ignored','wait')
    AND (occurred_at AT TIME ZONE 'Europe/Kyiv')::date = '2026-12-24'`, [userId]);
  const x = rows.find((r: any) => Math.round(num(r.amount)) === 20000); if (!x) return [];
  const accs = (await TK.accounts(userId)).accounts as any[];
  const mine = accs.find((a: any) => /^мої\s+гроші$/i.test(String(a.name).trim()) && (a.currency ?? 'UAH') === 'UAH');
  const to = accs.find((a: any) => String(a.id) === String(x.account_id));
  if (!mine || !to || String(mine.id) === String(to.id)) return [`⚠️ 20 000 ₴: не знайшов рахунок «Мої гроші» або Приват`];
  const { rows: dup } = await pool.query(`SELECT 1 FROM own_transfers WHERE user_id = $1 AND deleted_at IS NULL AND from_account_id = $2 AND to_account_id = $3
    AND amount = 20000 AND op_date BETWEEN '2026-12-23' AND '2026-12-25'`, [userId, String(mine.id), String(to.id)]);
  if (!dup.length) await OWN.transfer(userId, { fromAccountId: String(mine.id), toAccountId: String(to.id), amount: '20000', date: '2026-12-24', description: '' }, 'ok');
  await pool.query("UPDATE bank_inbox SET status = 'transfer', peer_asked = true WHERE id = $1", [x.id]);
  return [dup.length ? `🔁 Переказ ${mine.name} → ${to.name} 20 000 ₴ уже був записаний — дубля немає` : `🔁 Переказ ${mine.name} → ${to.name} 20 000 ₴ записано (не дохід)`];
}
/** 01.01.2027 Юрій «Запиши» (Кредобанк screenshot): «Кишеня» interest «Депозит · Заощадження» +4.44 ₴ today → income 4 ₴
 *  on «Кредо», category «Дивіденди» (31.12 rule), comment like the 31.12 one. Written once (checked by its comment). */
const NOTE0101 = 'Відсотки «Кишеня» Кредобанк 01.01';
async function settle0101(userId: string): Promise<string[]> {
  if (Date.now() > Date.parse('2027-01-05T00:00:00Z')) return [];
  const { rows: had } = await pool.query("SELECT 1 FROM own_tx WHERE user_id = $1 AND description = $2 LIMIT 1", [userId, NOTE0101]);
  if (had.length) return [];
  const accs = (await TK.accounts(userId)).accounts as any[];
  const kr = accs.find((a: any) => String(a.name).trim() === 'Кредо' && (a.currency ?? 'UAH') === 'UAH');
  const cat = ((await TK.categories(userId).catch(() => [])) as any[]).find((c: any) => c.type === 'income' && String(c.name).trim() === 'Дивіденди');
  if (!kr || !cat) return [];
  await OWN.addTransaction(userId, { type: 'income', amount: '4', accountId: String(kr.id), categoryId: String(cat.id), date: '2027-01-01', description: NOTE0101 } as any);
  return ['💰 Відсотки «Кишені» 4 ₴ записано на Кредо (Дивіденди)'];
}
/** 21.12 Юрій (said twice, «Це повідомлення вже тобі казав», «забери його видали»): the two payments still asked about —
 *  Никита Сыночек 5 000 ₴ (Моно) → «Нікіта»; Приват +1 ₴ «Безготівкове зарахування» 09:15 → off the list (not an income;
 *  kept 'ignored', so the other bank's side can still pair it as a «Переказ»). Only pending rows, so it runs once. */
async function settle2112(userId: string): Promise<string[]> {
  const { rows } = await pool.query(`SELECT id, type, merchant, amount, raw FROM bank_inbox WHERE user_id = $1 AND status = 'pending'
    AND (occurred_at AT TIME ZONE 'Europe/Kyiv')::date = '2026-12-21'`, [userId]);
  const out: string[] = [];
  for (const r of rows) {
    const n = Math.floor(num(r.amount)); const who = nameKey(`${r.merchant ?? ''} ${r.raw ?? ''}`);
    if (n === 5000 && r.type !== 'income' && /нiкiт|nikit/.test(who)) {
      const cats = (await TK.categories(userId)) as any[];
      const parents = new Set(cats.map((c: any) => c.parentId).filter(Boolean));
      // 21.12 Юрій: «На статтю Нік» — the category is «Нік» (also accept «Нікіта» if it is ever named so)
      const hits = cats.filter((c: any) => c.type !== 'income' && /^нiк(iта)?$/.test(nameKey(String(c.name)).replace(/[^a-zа-я0-9]+/g, '')))
        .sort((a: any, b: any) => Number(parents.has(a.id)) - Number(parents.has(b.id)) || String(a.name).length - String(b.name).length);
      if (!hits.length) { out.push(`⚠️ 5 000 ₴ ${r.merchant}: не знайшов статтю «Нік» серед ${cats.length} статей`); continue; }
      let x: any;
      try { x = await save(userId, r.id, { categoryId: String(hits[0].id), type: 'expense' }); }
      catch (e: any) { out.push(`⚠️ 5 000 ₴ ${r.merchant} → ${hits[0].name}: ${e?.message ?? e}`); continue; }
      out.push(x.status === 'dup' ? `ℹ️ 5 000 ₴ Нікіта вже був записаний — повтор прибрано` : `✅ 5 000 ₴ — ${hits[0].name} (${r.merchant})`);
    } else if (n === 1 && r.type !== 'expense' && /безготiвков|bezghotivk|bezgotivk/.test(who)) {
      await pool.query("UPDATE bank_inbox SET status = 'ignored' WHERE id = $1 AND status = 'pending'", [r.id]);
      out.push('🗑 Приват +1 ₴ «Безготівкове зарахування» прибрано з питань');
    }
  }
  return out;
}
export async function startAllBots() {
  const { rows } = await pool.query('SELECT user_id FROM bank_bots');
  for (const r of rows) {
    startBot(r.user_id);
    tidyInbox(r.user_id).catch(() => {});
  }
}

function startBot(userId: string) {
  pollers.get(userId)?.abort();
  const ctrl = new AbortController(); pollers.set(userId, ctrl);
  (async () => {
    let backoff = 5000;
    // the bot row is read once and kept in memory: a database read on every long poll kept the free Neon
    // database awake day and night and used up its monthly limit (20.12). It is written only when something happens.
    let b: any = null;
    while (!ctrl.signal.aborted && !b) {
      const { rows } = await pool.query('SELECT * FROM bank_bots WHERE user_id = $1', [userId]).catch(() => ({ rows: null as any }));
      if (rows && !rows[0]) return;
      if (rows) b = rows[0]; else await new Promise((r) => setTimeout(r, 60_000));
    }
    if (!b) return;
    const token = decrypt(b.token_enc);
    let first = true; // the first good poll clears an error another (older) server copy may have left behind
    while (!ctrl.signal.aborted) {
      try {
        const ups: any[] = await botCall(token, 'getUpdates', { offset: Number(b.update_offset), timeout: 25, allowed_updates: ['message', 'callback_query'] }, ctrl.signal);
        for (const u of ups) {
          await onUpdate(userId, token, b, u).catch((e) => console.error('[bank-bot] update', e?.message ?? e));
          await pool.query('UPDATE bank_bots SET update_offset = $2 WHERE user_id = $1', [userId, u.update_id + 1]);
          b.update_offset = u.update_id + 1;
          if (u.message?.text?.startsWith('/start')) b.chat_id = (await pool.query('SELECT chat_id FROM bank_bots WHERE user_id = $1', [userId])).rows[0]?.chat_id;
        }
        if (b.last_error || first) { await pool.query('UPDATE bank_bots SET last_error = NULL WHERE user_id = $1 AND last_error IS NOT NULL', [userId]); b.last_error = null; first = false; }
        backoff = 5000;
      } catch (e: any) {
        if (ctrl.signal.aborted) return;
        const msg = String(e?.message ?? e).slice(0, 300);
        // «Conflict: terminated by other getUpdates request»: for a minute during a deploy the old and the new
        // server copy both ask Telegram; the old one stops by itself, so this is no error to show (20.12)
        const conflict = /terminated by other getUpdates|Conflict/i.test(msg);
        if (!conflict && b.last_error !== msg) { await pool.query('UPDATE bank_bots SET last_error = $2 WHERE user_id = $1', [userId, msg]).catch(() => {}); b.last_error = msg; }
        if (e instanceof IntegrationError && (e.status === 401 || e.status === 404)) return;
        await new Promise((r) => setTimeout(r, backoff)); backoff = Math.min(backoff * 2, 300_000);
      }
    }
  })();
}

// whole hryvnias, rounded: under 50 kopecks down, 50 and more up (Юрій 19.12)
function money0(a: unknown) { return `${Math.round(num(a)).toLocaleString('uk-UA')} ₴`; }

async function onUpdate(userId: string, token: string, b: any, u: any) {
  if (u.callback_query) {
    const q = u.callback_query; const chat = String(q.message?.chat?.id ?? '');
    if (!b.chat_id || chat !== String(b.chat_id)) return;
    const [kind, id, cat, folderArg] = String(q.data ?? '').split(':');
    // folder buttons only change the keyboard of the same message
    if (kind === 'f' || kind === 'b' || kind === 's' || kind === 'x' || kind === 'm' || kind === 'p' || kind === 'w' || kind === 'd' || kind === 'noop') {
      await botCall(token, 'answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
      if (kind === 'noop') return;
      const type = cat === 'i' ? 'income' : 'expense';
      if (kind === 's') {
        // income ↔ expense: the payment waits with the other type; its text and keyboard change
        const up = await pool.query("UPDATE bank_inbox SET type = $3 WHERE id = $1 AND user_id = $2 AND status = 'pending' RETURNING amount, merchant, raw", [Number(id), userId, type]);
        const row = up.rows[0]; if (!row) return;
        const cats = (await TK.categories(userId).catch(() => [])).filter((c: any) => c.type === type);
        await botCall(token, 'editMessageText', { chat_id: chat, message_id: q.message.message_id,
          text: resultLine({ status: 'pending', type, amount: row.amount, merchant: row.merchant, raw: row.raw }), reply_markup: await catKeyboard(userId, Number(id), cats) }).catch(() => {});
        return;
      }
      if (kind === 'x') {
        // money between Юрій's own cards is a «Переказ», not an expense or income: not written from here
        await pool.query("UPDATE bank_inbox SET status = 'ignored' WHERE id = $1 AND user_id = $2 AND status = 'pending'", [Number(id), userId]);
        await botCall(token, 'editMessageReplyMarkup', { chat_id: chat, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
        const paired = await pairTransfers(userId).catch(() => new Map<number, string>());
        if (paired.get(Number(id))) { await botCall(token, 'sendMessage', { chat_id: chat, text: paired.get(Number(id))! }); return; }
        // 24.12 Юрій: the bot offers the accounts — from which one (money in) or to which one (money out)
        await askTransferPeer(userId, token, chat, Number(id));
        return;
      }
      if (kind === 'p') {
        const w = (await pool.query("SELECT * FROM bank_inbox WHERE id = $1 AND user_id = $2 AND status IN ('ignored','pending','wait')", [Number(id), userId])).rows[0];
        const peer = w ? (await peerAccounts(userId, w))[Number(cat)] : undefined;
        await botCall(token, 'editMessageReplyMarkup', { chat_id: chat, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
        if (!w || !peer) { await botCall(token, 'sendMessage', { chat_id: chat, text: 'Цей платіж уже оброблено.' }); return; }
        const from = w.type === 'expense' ? w.account_id : String(peer.id); const to = w.type === 'expense' ? String(peer.id) : w.account_id;
        try {
          // 01.01: the other bank's notice may have written this transfer meanwhile — then it is not written twice
          const paired = await pairTransfers(userId).catch(() => new Map<number, string>());
          if (paired.get(Number(w.id))) { await botCall(token, 'sendMessage', { chat_id: chat, text: paired.get(Number(w.id))! }); return; }
          await OWN.transfer(userId, { fromAccountId: from, toAccountId: to, amount: String(num(w.amount)), date: kyivDay(new Date(w.occurred_at)), description: '' }, 'ok');
          await pool.query("UPDATE bank_inbox SET status = 'transfer', error = NULL WHERE id = $1", [w.id]);
          if (w.counter_iban) await pool.query('INSERT INTO own_ibans (user_id, iban, account_id) VALUES ($1,$2,$3) ON CONFLICT (user_id, iban) DO UPDATE SET account_id = $3', [userId, sha256(w.counter_iban), String(peer.id)]).catch(() => {});
          const accs = (await TK.accounts(userId)).accounts as any[]; const nm = (x: string) => accs.find((a: any) => String(a.id) === x)?.name ?? '?';
          await botCall(token, 'sendMessage', { chat_id: chat, text: `🔁 Переказ ${nm(from)} → ${nm(to)} ${money0(w.amount)} записано. Коли прийде сповіщення з іншого банку, другий раз не запишу.` });
        } catch (e: any) { await botCall(token, 'sendMessage', { chat_id: chat, text: '⚠️ Переказ не записано: ' + (e?.message ?? e) }); }
        return;
      }
      if (kind === 'd') {
        // income after all: the category buttons on the same message
        const row = (await pool.query("SELECT amount, merchant, raw FROM bank_inbox WHERE id = $1 AND user_id = $2 AND status = 'pending'", [Number(id), userId])).rows[0];
        if (!row) return;
        const cats = (await TK.categories(userId).catch(() => [])).filter((c: any) => c.type === 'income');
        await botCall(token, 'editMessageText', { chat_id: chat, message_id: q.message.message_id,
          text: resultLine({ status: 'pending', type: 'income', amount: row.amount, merchant: row.merchant, raw: row.raw }), reply_markup: await catKeyboard(userId, Number(id), cats) }).catch(() => {});
        return;
      }
      if (kind === 'w') {
        await pool.query("UPDATE bank_inbox SET status = 'wait' WHERE id = $1 AND user_id = $2 AND status IN ('ignored','pending')", [Number(id), userId]);
        await botCall(token, 'editMessageReplyMarkup', { chat_id: chat, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
        await botCall(token, 'sendMessage', { chat_id: chat, text: '⏳ Чекаю сповіщення з іншого банку — тоді запишу переказ сам.' });
        return;
      }
      if (kind === 'm') {
        // «✍️ Коментар»: the next text from Юрій becomes the comment of this operation
        await pool.query('UPDATE bank_bots SET await_comment = $2, await_comment_at = now() WHERE user_id = $1', [userId, Number(id)]);
        const w = (await pool.query('SELECT amount, merchant FROM bank_inbox WHERE id = $1', [Number(id)])).rows[0];
        await botCall(token, 'sendMessage', { chat_id: chat, text: `✍️ Напишіть коментар до ${w ? money0(w.amount) + (w.merchant ? ' — ' + w.merchant : '') : 'цієї операції'}: що це було (і від кого / кому).`, reply_markup: { force_reply: true } });
        return;
      }
      const cats = (await TK.categories(userId).catch(() => [])).filter((c: any) => c.type === type);
      const fid = kind === 'f' ? cats.find((c: any) => String(c.id).startsWith(folderArg ?? ''))?.id : undefined;
      const markup = await catKeyboard(userId, Number(id), cats, fid ? String(fid) : undefined);
      await botCall(token, 'editMessageReplyMarkup', { chat_id: chat, message_id: q.message.message_id, reply_markup: markup }).catch(() => {});
      return;
    }
    let text = '';
    try {
      const cats = await TK.categories(userId);
      const catId = cats.find((c: any) => String(c.id).startsWith(cat))?.id ?? cat;
      const r = await save(userId, Number(id), { categoryId: catId });
      if (r.status !== 'dup') countUse(userId, String(catId));
      const name = cats.find((c: any) => c.id === catId)?.name ?? '';
      text = r.status === 'dup' ? 'Вже записано — дубль не заношу' : `✅ Записано: ${name}. Наступні платежі цьому отримувачу підуть сюди самі.`;
    } catch (e: any) { text = '⚠️ Не записано: ' + (e?.message ?? e); }
    await botCall(token, 'answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
    await botCall(token, 'editMessageReplyMarkup', { chat_id: chat, message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    // after the category: a button to add a comment (Юрій, 07.12)
    await botCall(token, 'sendMessage', { chat_id: chat, text, ...(text.startsWith('✅') ? { reply_markup: { inline_keyboard: [[{ text: '✍️ Додати коментар', callback_data: `m:${id}` }]] } } : {}) });
    return;
  }
  const m = u.message; if (!m) return;
  const chat = String(m.chat.id);
  const text = String(m.text ?? m.caption ?? '').trim();
  if (text.startsWith('/start')) {
    const code = text.split(/\s+/)[1];
    if (!b.chat_id && code === b.link_code) {
      await pool.query('UPDATE bank_bots SET chat_id = $2 WHERE user_id = $1', [userId, chat]);
      await botCall(token, 'sendMessage', { chat_id: chat, text: '✅ Бот підключено до «Гроші ОК». Пересилайте сюди сповіщення ПриватБанку — я запишу витрати в застосунок «Гроші ОК».' });
    } else if (String(b.chat_id) !== chat) await botCall(token, 'sendMessage', { chat_id: chat, text: 'Відкрийте бота кнопкою з застосунку «Гроші ОК» (Меню → Сповіщення Привату).' });
    return;
  }
  if (!b.chat_id || chat !== String(b.chat_id)) return; // only the owner
  // any message first re-checks transfers between his own banks, so a payment that is really «Переказ» is never asked (20.12)
  const tl = [...new Set((await pairTransfers(userId).catch(() => new Map<number, string>())).values())].filter(Boolean);
  tl.push(...await autoByName(userId).catch(() => [] as string[]));
  if (tl.length) await botCall(token, 'sendMessage', { chat_id: chat, text: tl.join('\n') });
  // a screenshot or receipt: the bot cannot read pictures for free; the SMS text or the receipt to Claude is the fallback
  if (m.photo || /^image\//.test(String(m.document?.mime_type ?? ''))) {
    if (!tl.length) await botCall(token, 'sendMessage', { chat_id: chat, text: 'Картинки бот не читає. Перешліть сюди SMS банку текстом — запишу сам. Квитанцію можна надіслати Claude в «Гроші ОК».' });
    return;
  }
  if (!text) return;
  // a Кредобанк SMS forwarded or pasted here (when the iPhone automation did not send it): recorded the same way
  if (/\d{2}\.\d{2}\.\d{2}\s+\d{1,2}:\d{2}\s+(Spysannia|Zarakhuvannia|Списання|Зарахування)/i.test(text)) {
    const { kredoFromText } = await import('./smsHook.js');
    const n = await kredoFromText(userId, text);
    if (!n) await botCall(token, 'sendMessage', { chat_id: chat, text: 'Не знайшов рахунку «Кредо» для цього SMS.' });
    return;
  }
  if (/^\/(стан|stan|state|status)\b/i.test(text)) { await botCall(token, 'sendMessage', { chat_id: chat, text: await stateText(userId) }); return; }
  // the comment asked for with «✍️ Додати коментар»
  const wrow = (await pool.query(`SELECT await_comment, (await_comment_at > now() - interval '30 minutes') AS fresh,
      EXISTS (SELECT 1 FROM bank_inbox x WHERE x.user_id = $1 AND x.id > bank_bots.await_comment AND x.status IN ('saved','pending')) AS newer
      FROM bank_bots WHERE user_id = $1`, [userId]).catch(() => ({ rows: [] as any[] }))).rows[0];
  // a comment typed after a newer payment came, or long after the button, must not land on the old payment (14.12)
  const wait = wrow?.await_comment && wrow.fresh && !wrow.newer ? wrow.await_comment : null;
  if (wrow?.await_comment && !wait) await pool.query('UPDATE bank_bots SET await_comment = NULL WHERE user_id = $1', [userId]);
  // a reply to the bot's own «✍️ Напишіть коментар до 1 420 ₴ — …» goes to exactly that payment, whatever came after it
  // (17.12: the answer for 1 420 ₴ Думна Ангелина landed on 57 ₴ Таврія В that came later)
  const promptId = m.reply_to_message && !m.forward_origin && !m.forward_date ? await paymentOfPrompt(userId, String(m.reply_to_message.text ?? '')) : null;
  if (promptId) {
    await pool.query('UPDATE bank_bots SET await_comment = NULL WHERE user_id = $1', [userId]);
    { const said = await addComment(userId, promptId, text); if (said) await botCall(token, 'sendMessage', { chat_id: chat, text: said }); }
    return;
  }
  // a reply to the bot's «✅ 770 ₴ — …» line that is not a category = a comment for exactly that payment
  const repId = m.reply_to_message ? await paymentOfLine(userId, String(m.reply_to_message.text ?? '')) : null;
  if (wait && !m.forward_origin && !m.forward_date && !/^\s*[-+]?\d[\d\s.,]*\s*(₴|грн|uah|\$|€)/iu.test(text)) {
    await pool.query('UPDATE bank_bots SET await_comment = NULL WHERE user_id = $1', [userId]);
    { const said = await addComment(userId, Number(wait), text); if (said) await botCall(token, 'sendMessage', { chat_id: chat, text: said }); }
    return;
  }
  // a correction of a payment already recorded: «88 Анжеліка», or a reply to «✅ 88 ₴ — Здоров'я…» with the right category (Юрій, 05.12)
  if (text.length <= 60 && !m.forward_origin && !m.forward_date) {
    const fixed = await correctByText(userId, token, chat, text, String(m.reply_to_message?.text ?? ''));
    if (fixed) return;
  }
  // a short text without a sum while a payment waits for its category = the answer («Кафе», «кафе-ресторан»)
  if (!repId && text.length <= 60 && !/\d[\d\s]*[.,]?\d*\s*(₴|грн|uah|\$|€)/iu.test(text) && !m.forward_origin && !m.forward_date) {
    const answered = await answerByText(userId, token, chat, text);
    if (answered) return;
  }
  // a short text (no sum) with nothing waiting: a comment for the payment replied to, or for the latest payment
  // the bot reported in the last 2 hours; the answer names the payment, so it is always clear where it went
  if (text.length <= 200 && !/\d[\d\s]*[.,]?\d*\s*(₴|грн|uah|\$|€)/iu.test(text) && !m.forward_origin && !m.forward_date) {
    const target = repId ?? (await pool.query(`SELECT id FROM bank_inbox WHERE user_id = $1 AND status = 'saved' AND created_at > now() - interval '2 hours'
      ORDER BY created_at DESC LIMIT 1`, [userId])).rows[0]?.id;
    if (target) { { const said = await addComment(userId, Number(target), text); if (said) await botCall(token, 'sendMessage', { chat_id: chat, text: said }); } return; }
  }
  const fwd = m.forward_origin?.date ?? m.forward_date;
  // forwarded → time of the bank's message; pasted text → the time written in it (20:14), today or the day before
  const at = fwd ? new Date(Number(fwd) * 1000) : timeFromNotice(text, new Date(Number(m.date) * 1000));
  const results: string[] = []; let keyboardFor: { id: number; cats: any[] } | null = null;
  // several notifications pasted/forwarded together are split by line
  const parts = text.split(/\n(?=\s*[-+]?\d[\d\s.,]*\s*(?:₴|грн|uah|\$|€))/iu).map((x) => x.trim()).filter(Boolean);
  for (const [i, part] of parts.entries()) {
    const ins = await pool.query(`INSERT INTO bank_inbox (user_id, chat_id, msg_id, raw, occurred_at) VALUES ($1,$2,$3,$4,$5)
      ON CONFLICT (user_id, chat_id, msg_id) DO NOTHING RETURNING id`, [userId, 'bot:' + chat, Number(m.message_id) * 100 + i, part, at]);
    if (!ins.rows.length) continue;
    const id = ins.rows[0].id as number;
    try {
      const r: any = await processItem(userId, id, part, at);
      if (r.status === 'skip') results.push('Не схоже на платіж — пропускаю.');
      else if (r.status === 'saved') results.push(`✅ ${money0(r.amount)} — ${r.categoryName ?? ''}${r.merchant ? ` (${r.merchant})` : ''}`);
      else if (r.status === 'dup') results.push(`↩︎ ${money0(r.amount)} вже записано — дубль не заношу`);
      else { results.push(`🔔 ${money0(r.amount)}${r.merchant ? ` — ${r.merchant}` : ''}: на яку статтю?`); keyboardFor = { id, cats: r.cats ?? [] }; }
    } catch (e: any) {
      await pool.query("UPDATE bank_inbox SET status = 'pending', error = $2 WHERE id = $1", [id, String(e?.message ?? e).slice(0, 300)]);
      results.push('⚠️ Не вдалося обробити: ' + (e?.message ?? e) + '. Платіж чекає в застосунку.');
    }
  }
  if (!results.length) return;
  const markup = keyboardFor && parts.length === 1 ? await catKeyboard(userId, keyboardFor.id, keyboardFor.cats) : undefined;
  await botCall(token, 'sendMessage', { chat_id: chat, text: results.join('\n'), ...(markup ? { reply_markup: markup } : {}) });
}
/** The latest payment still waiting for a category (last 3 days). */
async function lastPending(userId: string) {
  const { rows } = await pool.query(`SELECT id, amount, merchant, type FROM bank_inbox WHERE user_id = $1 AND status = 'pending' AND error IS NULL
    AND created_at > now() - interval '3 days' ORDER BY created_at DESC LIMIT 1`, [userId]);
  return rows[0] as { id: number; amount: string; merchant: string | null; type: string | null } | undefined;
}
const normCat = (s: string) => s.toLowerCase().replace(/[’ʼ`']/g, '').replace(/ё/g, 'е').replace(/[^0-9a-zа-яіїєґ]+/giu, ' ').trim();
const FILLER = new Set(['я', 'це', 'на', 'в', 'у', 'до', 'стаття', 'статтю', 'статті', 'запиши', 'занеси', 'туди', 'будь', 'ласка']);
/** Category named in free text: exact name, then a name that starts with / contains the words (Кафе → Кафе-ресторан). */
export function matchCategory(text: string, cats: Array<{ id: string; name: string }>) {
  // «продукти» is the old name of «Харчі» (renamed 05.12)
  const words = normCat(text).split(' ').filter((w) => w && !FILLER.has(w)).map((w) => /^продукт/.test(w) ? 'харчі' : w);
  if (!words.length) return undefined;
  const q = words.join(' ');
  const named = cats.map((c) => ({ c, n: normCat(c.name) }));
  const exact = named.filter((x) => x.n === q);
  if (exact.length === 1) return exact[0].c;
  const pref = named.filter((x) => x.n.startsWith(q) || words.every((w) => x.n.split(' ').some((nw) => nw.startsWith(w))));
  if (pref.length === 1) return pref[0].c;
  const inside = named.filter((x) => q.includes(x.n) && x.n.length >= 3).sort((a, b) => b.n.length - a.n.length);
  if (inside.length && (inside.length === 1 || inside[0].n.length > inside[1].n.length)) return inside[0].c;
  return undefined;
}
/** Text answer to «на яку статтю?»: records the waiting payment, or asks again with the buttons. */
async function answerByText(userId: string, token: string, chat: string, text: string): Promise<boolean> {
  const it = await lastPending(userId);
  if (!it) return false;
  // «?», «…», «ок» and the like are not a category: the question is shown again, without «Не знайшов статтю»
  const noWord = !/[0-9a-zа-яіїєґ]{2,}/i.test(text);
  const all = await TK.categories(userId);
  const type = it.type === 'income' ? 'income' : 'expense';
  const own = all.filter((c: any) => c.type === type && !/^(exp|inc)_/.test(String(c.id)) && !/^відрядження$/i.test(String(c.name).trim()));
  const parents = new Set(own.map((c: any) => c.parentId).filter(Boolean));
  const pickable = own.filter((c: any) => !parents.has(c.id) || /пв-?\s*\d/i.test(c.name));
  const sc = splitComment(text);
  const cat = noWord ? undefined : matchCategory(sc.name || text, pickable.map((c: any) => ({ id: String(c.id), name: String(c.name) })));
  const what = `${money0(it.amount)}${it.merchant ? ` — ${it.merchant}` : ''}`;
  if (!cat) {
    await botCall(token, 'sendMessage', { chat_id: chat, text: `${noWord ? '' : `Не знайшов статтю «${text}». `}${what}: на яку статтю? Натисніть кнопку або напишіть назву.`, reply_markup: await catKeyboard(userId, it.id, own) });
    return true;
  }
  try {
    const r = await save(userId, it.id, { categoryId: cat.id });
    if (r.status !== 'dup') countUse(userId, cat.id);
    if (r.status !== 'dup' && sc.comment) await addComment(userId, it.id, sc.comment);
    await botCall(token, 'sendMessage', { chat_id: chat, text: r.status === 'dup' ? `↩︎ ${what} вже записано — дубль не заношу` : `✅ ${what} — ${cat.name}${sc.comment ? `, коментар: ${sc.comment}` : ''}` });
  } catch (e: any) { await botCall(token, 'sendMessage', { chat_id: chat, text: '⚠️ Не записано: ' + (e?.message ?? e) }); }
  return true;
}
/** «… на ПВ-3 комент (Нова пошта передача доків)»: the category words and the comment, apart. */
export function splitComment(text: string): { name: string; comment: string } {
  const strip = (c: string) => c.trim().replace(/^[(«"“'](.*)[)»"”']$/su, '$1').trim();
  const k = text.match(/^(.*?)[\s,;.]*(?:коментар\w*|комент\w*|коммент\w*|примітк\w*|опис)\s*[:\-–—]?\s*(.+)$/isu);
  if (k && k[2].trim()) return { name: k[1].trim(), comment: strip(k[2]) };
  const p = text.match(/^(.*?)\s*\(([^()]+)\)\s*$/su);
  if (p && p[1].trim()) return { name: p[1].trim(), comment: p[2].trim() };
  return { name: text, comment: '' };
}
/** «88 Анжеліка» / reply «Анжеліка» to the bot's «✅ 88 ₴ — …»: moves the recorded payment to that category (and puts a comment, if one is given). */
async function correctByText(userId: string, token: string, chat: string, text: string, replied: string): Promise<boolean> {
  const own = text.match(/^\s*(\d[\d\s]*)(?:[.,]\d{1,2})?\s*(?:₴|грн)?\s+(\D.*)$/iu) ?? text.match(/^\s*(\D.*?)\s+(\d[\d\s]*)(?:[.,]\d{1,2})?\s*(?:₴|грн)?\s*$/iu);
  const rep = replied.match(/^\s*✅\s*([\d\s ]+)\s*₴/u);
  let whole: number | null = null; let name = '';
  if (own) { const [n, w] = /^\s*\d/.test(text) ? [own[1], own[2]] : [own[2], own[1]]; whole = Number(n.replace(/\s/g, '')); name = w; }
  else if (rep && !/\d/.test(text)) { whole = Number(rep[1].replace(/[\s ]/g, '')); name = text; }
  if (!whole || !name.trim()) return false;
  const sc = splitComment(name); name = sc.name || name; const comment = sc.comment;
  // the latest payment of that sum the bot recorded in the last 3 days
  const { rows } = await pool.query(`SELECT id, amount, merchant, type, account_id, category_id, talko_id, occurred_at FROM bank_inbox WHERE user_id = $1 AND status = 'saved'
    AND created_at > now() - interval '3 days' AND $2 IN (floor(replace(replace(amount, ' ', ''), ',', '.')::numeric), round(replace(replace(amount, ' ', ''), ',', '.')::numeric)) ORDER BY occurred_at DESC LIMIT 1`, [userId, whole]);
  const it = rows[0]; if (!it) return false;
  const all = await TK.categories(userId);
  const type = it.type === 'income' ? 'income' : 'expense';
  const own2 = all.filter((c: any) => c.type === type && !/^(exp|inc)_/.test(String(c.id)) && !/^відрядження$/i.test(String(c.name).trim()));
  const parents = new Set(own2.map((c: any) => c.parentId).filter(Boolean));
  const pickable = own2.filter((c: any) => !parents.has(c.id) || /пв-?\s*\d/i.test(c.name));
  const cat = matchCategory(name, pickable.map((c: any) => ({ id: String(c.id), name: String(c.name) })));
  const what = `${money0(it.amount)}${it.merchant ? ` — ${it.merchant}` : ''}`;
  // a reply with words that are no category is a comment for that payment (handled by the caller)
  if (!cat && !own) return false;
  if (!cat) { await botCall(token, 'sendMessage', { chat_id: chat, text: `Не знайшов статтю «${name.trim()}» для ${what}. Напишіть назву статті ще раз.` }); return true; }
  if (cat.id === it.category_id && !comment) { await botCall(token, 'sendMessage', { chat_id: chat, text: `${what} вже в статті «${cat.name}».` }); return true; }
  try {
    // the app's entry changes now (category and comment together); the archive too if it already holds it (else it gets them when archived)
    await pool.query('UPDATE bank_inbox SET category_id = $2, note = COALESCE($3, note), archive_dirty = (talko_id IS NOT NULL) WHERE id = $1',
      [it.id, cat.id, comment ? comment.replace(/\s+/g, ' ').trim().slice(0, 300) : null]);
    if (it.talko_id) await syncArchived(userId, it.id).catch(() => { /* the archive gets it on the next round */ });
    if (cat.id !== it.category_id) countUse(userId, cat.id);
    const parts = [cat.id !== it.category_id ? `стаття змінена на «${cat.name}»` : `стаття «${cat.name}»`, ...(comment ? [`коментар: ${comment}`] : [])];
    await botCall(token, 'sendMessage', { chat_id: chat, text: `✏️ ${what}: ${parts.join(', ')}` });
  } catch (e: any) { await botCall(token, 'sendMessage', { chat_id: chat, text: '⚠️ Не виправлено: ' + (e?.message ?? e) }); }
  return true;
}
function timeFromNotice(text: string, sent: Date): Date {
  const t = text.match(/(?:^|\s)(\d{1,2}):(\d{2})(?:\s|$)/m);
  if (!t) return sent;
  const day = kyivDay(sent);
  const offset = (d: Date) => { const k = new Date(d.toLocaleString('en-US', { timeZone: 'Europe/Kyiv' })); return k.getTime() - new Date(d.toLocaleString('en-US', { timeZone: 'UTC' })).getTime(); };
  let at = new Date(Date.parse(`${day}T${t[1].padStart(2, '0')}:${t[2]}:00Z`) - offset(sent));
  if (at.getTime() > sent.getTime() + 60_000) at = new Date(at.getTime() - 24 * 3600_000); // later than now → it was yesterday
  return at;
}
function chunk<T>(a: T[], n: number): T[][] { return Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n)); }

/** A short message from the server to every linked «Гроші ОК» bot chat (limit warnings). */
export async function notifyOwners(text: string) {
  const { rows } = await pool.query('SELECT token_enc, chat_id FROM bank_bots WHERE chat_id IS NOT NULL');
  for (const r of rows) await botCall(decrypt(r.token_enc), 'sendMessage', { chat_id: r.chat_id, text }).catch(() => {});
}

/**
 * A monobank payment (webhook or statement) goes the same way as a Приват notice: payee rules, duplicate check,
 * bot message with category buttons. One row per monobank operation id, so a repeat is ignored.
 */
export async function handleMono(userId: string, accountId: string, item: { id: string; time: number; amount: number; description?: string; comment?: string; currencyCode?: number; operationAmount?: number; counterIban?: string }): Promise<boolean> {
  if (!item?.id || !item.amount) return false;
  const at = new Date(Number(item.time) * 1000);
  const type: 'income' | 'expense' = item.amount < 0 ? 'expense' : 'income';
  const amount = (Math.abs(item.amount) / 100).toFixed(2);
  const merchant = String(item.description ?? '').replace(/\s+/g, ' ').trim();
  const raw = `monobank ${type === 'expense' ? '−' : '+'}${amount} ₴ ${merchant}${item.comment ? ' · ' + item.comment : ''}`;
  return handleReady(userId, 'mono', String(item.id), raw, at, { amount, currency: 'UAH', type, merchant, accountId }, item.counterIban);
}

/** A payment that arrives already parsed (monobank, Кредобанк SMS): one inbox row per key, then the Приват way. */
export async function handleReady(userId: string, chat: string, key: string, raw: string, at: Date, pre: Pre, counterIban?: string): Promise<boolean> {
  // 30.12: the old rolling hash lost precision past 2^53, so different payments got the same number and the second was
  // silently dropped as «already there» (Кредо 10 000 ₴ at 14:04 and 14:05 collided). Now: 52 bits of sha256 of the key,
  // and a payment with the very same text at the very same time is the one already kept (rows stored under the old numbers).
  const h = parseInt(createHash('sha256').update(key).digest('hex').slice(0, 13), 16);
  const same = await pool.query('SELECT 1 FROM bank_inbox WHERE user_id = $1 AND chat_id = $2 AND raw = $3 AND occurred_at = $4 LIMIT 1', [userId, chat, raw, at]);
  if (same.rows.length) return false;
  const ins = await pool.query(`INSERT INTO bank_inbox (user_id, chat_id, msg_id, raw, occurred_at) VALUES ($1,$2,$3,$4,$5)
    ON CONFLICT (user_id, chat_id, msg_id) DO NOTHING RETURNING id`, [userId, chat, h, raw, at]);
  if (!ins.rows.length) return false;
  const id = ins.rows[0].id as number;
  if (counterIban) await pool.query('UPDATE bank_inbox SET counter_iban = $2 WHERE id = $1', [id, String(counterIban).replace(/\s/g, '').toUpperCase().slice(0, 34)]);
  let r: any;
  try { r = await processItem(userId, id, raw, at, pre); }
  catch (e: any) { await pool.query("UPDATE bank_inbox SET status = 'pending', error = $2 WHERE id = $1", [id, String(e?.message ?? e).slice(0, 300)]); r = { status: 'error', error: e?.message ?? String(e) }; }
  await notifyBot(userId, id, r).catch((e) => console.error('[bank] notify', e?.message ?? e));
  return true;
}

/**
 * Money between Юрій's own banks (Кредо → Моно, Моно → Кредо, Приват ↔ …): the debit on one bank and the credit on the
 * other become ONE «Переказ» in the app, never an expense or income, never twice (Юрій, 20.12). Pairs: opposite types,
 * same amount, different accounts in the same currency, within 2 days (Кредо SMS can come much later), closest first, and at least one side is Юрій himself
 * (his name as payee) or has no payee (Кредобанк SMS). Returns the inbox ids that became a transfer, with a line each.
 */
const SELF = /луцюк\s+ю|юрій\s+луцюк|lutsiuk|lutsyuk|luts?iuk\s+y|(?:^|[^a-zа-яіїєґ'’])(?:мій|моя|мой)(?![a-zа-яіїєґ'’])|iban|на свою карт|між власними|своїх рахунк|переказ|переведення|transfer|monobank|моно|кредобанк|kredo|приватбанк|privat|безготівков|зарахуван|поповнен/i;
// Юрій himself as payee — stricter than SELF: only these are held back without the other side
// (JS \\b does not see Cyrillic letters, so word edges are spelled out: «Мій Кредо IBAN» was missed, 20.12)
const ME = /луцюк\s+ю|юрій\s+луцюк|lutsiuk|lutsyuk|(?:^|[^a-zа-яіїєґ'’])(?:мій|моя|мой|мои|мої)(?![a-zа-яіїєґ'’])|на свою карт|між власними|своїх рахунк|свого рахунк|власними коштами|svoho rakhunk|vlasnymy koshtamy/i;
// 01.01 Юрій «Чого задвоїлась сума?» (two Моно → Кредо 12 500): pairTransfers runs from many places (bank notice, bot
// message, button, app screen). Two runs at the same moment both found no transfer yet and both wrote one. Now one at a time.
const pairing = new Map<string, Promise<unknown>>();
export async function pairTransfers(userId: string): Promise<Map<number, string>> {
  const prev = pairing.get(userId) ?? Promise.resolve();
  const run = prev.catch(() => {}).then(() => pairTransfersNow(userId));
  pairing.set(userId, run);
  try { return await run; } finally { if (pairing.get(userId) === run) pairing.delete(userId); }
}
async function pairTransfersNow(userId: string): Promise<Map<number, string>> {
  await repairTransfers(userId).catch((e) => console.error('[bank] repair', e?.message ?? e));
  const out = new Map<number, string>();
  const { rows } = await pool.query(`SELECT id, type, amount, account_id, occurred_at, merchant, counter_iban, raw FROM bank_inbox
    WHERE user_id = $1 AND status IN ('pending','ignored','wait') AND account_id IS NOT NULL AND type IN ('income','expense')
      AND occurred_at > now() - interval '3 days' ORDER BY occurred_at`, [userId]);
  if (!rows.length) return out;
  const acc = (await TK.accounts(userId)).accounts as any[];
  const byId = new Map(acc.map((a: any) => [String(a.id), a]));
  const used = new Set<number>();
  const { rows: ibr } = await pool.query('SELECT iban, account_id FROM own_ibans WHERE user_id = $1', [userId]);
  const ibanAcc = (x: any) => x.counter_iban ? ibr.find((r: any) => r.iban === sha256(x.counter_iban))?.account_id as string | undefined : undefined;
  for (const e of rows.filter((r: any) => r.type === 'expense')) {
    if (used.has(e.id)) continue;
    const t0 = new Date(e.occurred_at).getTime();
    const i = rows.filter((r: any) => r.type === 'income' && !used.has(r.id) && r.account_id !== e.account_id
      && num(r.amount) === num(e.amount)
      && Math.abs(new Date(r.occurred_at).getTime() - new Date(e.occurred_at).getTime()) <= 48 * 3600_000
      && byId.get(r.account_id)?.currency === byId.get(e.account_id)?.currency
      // a known IBAN on either side fixes which account the other side must be
      && (!ibanAcc(e) || ibanAcc(e) === r.account_id) && (!ibanAcc(r) || ibanAcc(r) === e.account_id)
      && (SELF.test(e.merchant ?? '') || SELF.test(r.merchant ?? '') || ME.test(String(e.raw ?? '')) || ME.test(String(r.raw ?? '')) || !e.merchant || !r.merchant))
      .sort((a: any, b: any) => Math.abs(new Date(a.occurred_at).getTime() - t0) - Math.abs(new Date(b.occurred_at).getTime() - t0))[0];
    if (!i) continue;
    const date = kyivDay(new Date(e.occurred_at));
    const already = await OWN.findTransfer(userId, { fromAccountId: e.account_id, toAccountId: i.account_id, amount: String(e.amount), date });
    if (!already) await OWN.transfer(userId, { fromAccountId: e.account_id, toAccountId: i.account_id, amount: String(e.amount), date, description: '' }, 'ok');
    await pool.query("UPDATE bank_inbox SET status = 'transfer' WHERE id = ANY($1)", [[e.id, i.id]]);
    used.add(e.id); used.add(i.id);
    // the IBAN each side names is the other side's account: remembered for one-sided transfers later
    for (const [x, other] of [[e, i], [i, e]] as any[]) if (x.counter_iban) await pool.query('INSERT INTO own_ibans (user_id, iban, account_id) VALUES ($1,$2,$3) ON CONFLICT (user_id, iban) DO UPDATE SET account_id = $3', [userId, sha256(x.counter_iban), other.account_id]).catch(() => {});
    const line = `🔁 Переказ ${byId.get(e.account_id)?.name ?? '?'} → ${byId.get(i.account_id)?.name ?? '?'} ${money0(e.amount)}${already ? ' (вже був у застосунку)' : ' записано'}`;
    out.set(e.id, line); out.set(i.id, line);
  }
  // one side only, but clearly Юрій's own money (his name, «Мій Кредо IBAN»…): never asked as an expense or income
  // the other account is known only by its IBAN (learnt from earlier pairs) — a payee name like «Мій Кредо IBAN» can be
  // wrong (20.12: that template sent money to Приват), so names are never used to pick the account
  const { rows: ib } = await pool.query('SELECT iban, account_id FROM own_ibans WHERE user_id = $1', [userId]);
  const ibans = new Map(ib.map((r: any) => [r.iban, String(r.account_id)]));
  // no IBAN on the notice (a statement row can come without one): the account this same payee went to before, by IBAN,
  // when it was always the same one («Мій Кредо IBAN» → Кредо)
  const { rows: seen } = await pool.query(`SELECT account_id, type, merchant, counter_iban FROM bank_inbox WHERE user_id = $1 AND counter_iban IS NOT NULL
    AND coalesce(merchant, '') <> '' AND occurred_at > now() - interval '60 days'`, [userId]);
  const byName = (x: any) => {
    const to = new Set(seen.filter((r: any) => r.account_id === x.account_id && r.type === x.type && keyOf(r.merchant) === keyOf(x.merchant ?? ''))
      .map((r: any) => ibans.get(sha256(r.counter_iban))).filter(Boolean));
    return to.size === 1 ? [...to][0] as string : undefined;
  };
  const target = (x: any) => { const id = (x.counter_iban ? ibans.get(sha256(x.counter_iban)) : undefined) ?? (x.merchant && keyOf(x.merchant) ? byName(x) : undefined); return id ? byId.get(id) : undefined; };
  for (const x of rows) {
    // his own account's IBAN on the other side = his own money, whatever the payee text says (20.12: 3 ₴ «Поповнення свого рахунку»)
    // the bank's comment counts too: Приват «Безготівкове зарахування» + «Lutsiuk Yurii … Popovnennia svoho rakhunku vlasnymy koshtamy» (20.12)
    const me = ME.test(x.merchant ?? '') || ME.test(String(x.raw ?? '')) || !!target(x);
    // Кредобанк SMS have no payee: only checked against a transfer already in the app (the other bank's side)
    // a neutral payee («Безготівкове зарахування» on Приват, 20.12) is checked against transfers in the app too
    if (used.has(x.id) || (!me && x.merchant && !SELF.test(x.merchant))) continue;
    const day = new Date(x.occurred_at);
    // a) the transfer is already in the app (made by hand, or from the other bank's side earlier)
    const { rows: tr } = await pool.query(`SELECT from_account_id, to_account_id FROM own_transfers WHERE user_id = $1 AND deleted_at IS NULL
      AND ${x.type === 'income' ? 'to_account_id' : 'from_account_id'} = $2 AND coalesce(${x.type === 'income' ? 'amount_to' : 'amount'}, amount) = $3::numeric
      AND op_date BETWEEN $4::date - 2 AND $4::date + 2`, [userId, x.account_id, String(x.amount), kyivDay(day)]);
    // one transfer covers ONE notice on each side: two 1 ₴ Моно → Приват are two transfers, never one (20.12)
    const { rows: cl } = await pool.query(`SELECT count(*)::int AS n FROM bank_inbox WHERE user_id = $1 AND status = 'transfer' AND account_id = $2
      AND type = $3 AND NULLIF(regexp_replace(amount, '[^0-9.]', '', 'g'), '')::numeric = $4::numeric AND occurred_at BETWEEN $5::timestamptz - interval '2 days' AND $5::timestamptz + interval '2 days'`,
      [userId, x.account_id, x.type, String(x.amount), day.toISOString()]);
    if (tr.length > (cl[0]?.n ?? 0)) {
      await pool.query("UPDATE bank_inbox SET status = 'transfer' WHERE id = $1", [x.id]); used.add(x.id);
      out.set(x.id, `🔁 ${money0(x.amount)} — переказ ${byId.get(tr[0].from_account_id)?.name ?? '?'} → ${byId.get(tr[0].to_account_id)?.name ?? '?'} уже в застосунку`);
      continue;
    }
    if (!me) continue;
    // b) the other side's IBAN is one of Юрій's accounts: the transfer is written now
    const t = target(x);
    if (t && String(t.id) !== x.account_id) {
      const from = x.type === 'expense' ? x.account_id : String(t.id); const to = x.type === 'expense' ? String(t.id) : x.account_id;
      await OWN.transfer(userId, { fromAccountId: from, toAccountId: to, amount: String(x.amount), date: kyivDay(day), description: '' }, 'ok');
      await pool.query("UPDATE bank_inbox SET status = 'transfer' WHERE id = $1", [x.id]); used.add(x.id);
      out.set(x.id, `🔁 Переказ ${byId.get(from)?.name ?? '?'} → ${byId.get(to)?.name ?? '?'} ${money0(x.amount)} записано`);
      continue;
    }
    // c) the other bank's side has not come yet: wait quietly (empty line = no question to Юрій)
    // the other bank's side has not come yet: it waits off the question list (21.12: own 1 ₴/3 ₴ sat there as questions)
    await pool.query("UPDATE bank_inbox SET status = 'wait' WHERE id = $1 AND status = 'pending'", [x.id]);
    out.set(x.id, '');
  }
  return out;
}

/**
 * Every bank payment that names one of Юрій's own IBANs is its OWN transfer: one notice = one transfer, amounts never
 * summed. A notice marked 'transfer' with no transfer of its own behind it (20.12: a test undone by hand left 1 ₴ rows
 * marked 'transfer' with nothing in the app) goes back to the queue, and the one-sided step below writes it again.
 */
async function repairTransfers(userId: string) {
  // a Кредобанк SMS (no payee) the bot saved as an expense/income although the other bank shows Юрій's own money of the
  // same amount within 2 days: the bot's own wrong entry is taken back and the two become one «Переказ» (21.12, 101 ₴)
  const { rows: ks } = await pool.query(`SELECT k.id, k.talko_id FROM bank_inbox k WHERE k.user_id = $1 AND k.chat_id = 'kredo' AND k.status = 'saved'
      AND coalesce(k.merchant, '') = '' AND k.talko_id IS NOT NULL AND k.occurred_at > now() - interval '3 days'
      AND EXISTS (SELECT 1 FROM bank_inbox o WHERE o.user_id = k.user_id AND o.id <> k.id AND o.status IN ('pending','ignored','wait') AND o.type IS NOT NULL AND o.type <> k.type
        AND o.account_id IS NOT NULL AND o.account_id <> k.account_id AND NULLIF(regexp_replace(o.amount, '[^0-9.]', '', 'g'), '')::numeric = NULLIF(regexp_replace(k.amount, '[^0-9.]', '', 'g'), '')::numeric
        AND abs(extract(epoch FROM o.occurred_at - k.occurred_at)) <= 172800)`, [userId]);
  for (const k of ks) {
    const { rows: o } = await pool.query(`SELECT o.merchant, o.raw, o.counter_iban FROM bank_inbox o, bank_inbox k WHERE k.id = $1 AND o.user_id = k.user_id AND o.id <> k.id
      AND o.status IN ('pending','ignored','wait') AND o.type <> k.type AND o.account_id <> k.account_id AND NULLIF(regexp_replace(o.amount, '[^0-9.]', '', 'g'), '')::numeric = NULLIF(regexp_replace(k.amount, '[^0-9.]', '', 'g'), '')::numeric
      AND abs(extract(epoch FROM o.occurred_at - k.occurred_at)) <= 172800`, [k.id]);
    if (!o.some((x: any) => SELF.test(x.merchant ?? '') || ME.test(String(x.raw ?? '')) || !!x.counter_iban)) continue;
    await OWN.deleteTransaction(userId, String(k.talko_id)).catch(() => {});
    await pool.query("UPDATE bank_inbox SET status = 'pending', talko_id = NULL, category_id = NULL WHERE id = $1", [k.id]);
  }
  const { rows } = await pool.query(`SELECT id, type, amount, account_id, occurred_at, counter_iban FROM bank_inbox
    WHERE user_id = $1 AND status IN ('transfer','dup') AND counter_iban IS NOT NULL AND account_id IS NOT NULL
      AND occurred_at > now() - interval '3 days' ORDER BY occurred_at`, [userId]);
  if (!rows.length) return;
  const { rows: ib } = await pool.query('SELECT iban, account_id FROM own_ibans WHERE user_id = $1', [userId]);
  const ibans = new Map(ib.map((r: any) => [r.iban, String(r.account_id)]));
  const { rows: tr } = await pool.query(`SELECT id, from_account_id, to_account_id, amount, amount_to, op_date::text AS d FROM own_transfers
    WHERE user_id = $1 AND deleted_at IS NULL AND op_date >= current_date - 4`, [userId]);
  const usedFrom = new Set<string>(); const usedTo = new Set<string>();
  for (const x of rows) {
    const other = ibans.get(sha256(x.counter_iban)); if (!other || other === String(x.account_id)) continue;
    const out = x.type === 'expense';
    const from = out ? String(x.account_id) : other; const to = out ? other : String(x.account_id);
    const day = kyivDay(new Date(x.occurred_at)); const used = out ? usedFrom : usedTo;
    const t = tr.find((t: any) => !used.has(t.id) && t.from_account_id === from && t.to_account_id === to
      && num(out ? t.amount : (t.amount_to ?? t.amount)) === num(x.amount)
      && Math.abs(new Date(t.d).getTime() - new Date(day).getTime()) <= 2 * 86400_000);
    if (t) { used.add(t.id); continue; }
    await pool.query("UPDATE bank_inbox SET status = 'pending', error = NULL WHERE id = $1", [x.id]);
  }
}

/** A payee named like one of Юрій's categories is that category (21.12: «Никита Сыночек» → «Нікіта»), Russian or Ukrainian spelling. */
const nameKey = (t: string) => t.toLowerCase().replace(/[’'`ʼ]/g, '').replace(/[іїиыйy]/g, 'i').replace(/[єеэё]/g, 'e').replace(/ґ/g, 'г').replace(/[ьъ]/g, '');
function categoryByPayee(merchant: string, cats: any[], type: string) {
  const words = nameKey(merchant).split(/[^a-zа-я0-9]+/).filter((w) => w.length >= 3);
  if (!words.length) return undefined;
  const parents = new Set(cats.map((c: any) => c.parentId).filter(Boolean));
  // every word of the category's name (emoji and signs dropped) starts a word of the payee: «Нікіта» ~ «Никита Сыночек»
  const fits = (c: any) => {
    const cw = nameKey(String(c.name)).split(/[^a-zа-я0-9]+/).filter((w) => w.length >= 3);
    return cw.length > 0 && cw.join('').length >= 4 && cw.every((w) => words.some((pw) => pw === w || (w.length >= 4 && pw.startsWith(w))));
  };
  const own = cats.filter((c: any) => c.type === type && !/^(exp|inc)_/.test(String(c.id)) && fits(c));
  const leaves = own.filter((c: any) => !parents.has(c.id));
  if (leaves.length === 1) return leaves[0];
  if (!leaves.length && own.length === 1) return own[0];
  if (own.length) console.log('[bank] payee', merchant, '→ several categories:', own.map((c: any) => c.name).join(', '));
  return undefined;
}
/** Waiting payments whose payee names a category: recorded there at once (for ones asked before the rule existed). */
async function autoByName(userId: string): Promise<string[]> {
  const { rows } = await pool.query(`SELECT id, type, merchant, amount FROM bank_inbox WHERE user_id = $1 AND status = 'pending' AND type = 'expense'
    AND coalesce(merchant, '') <> '' AND created_at > now() - interval '3 days'`, [userId]);
  if (!rows.length) return [];
  const cats = await TK.categories(userId); const out: string[] = [];
  for (const r of rows) {
    if (ME.test(r.merchant) || ASK_ALWAYS.test(r.merchant)) continue;
    const c = categoryByPayee(r.merchant, cats, r.type); if (!c) continue;
    const x = await save(userId, r.id, { categoryId: String(c.id) }).catch((e) => { console.error('[bank] auto save', r.merchant, e?.message ?? e); return null; });
    if (x && x.status !== 'dup') out.push(`✅ ${money0(r.amount)} — ${c.name} (${r.merchant})`);
  }
  return out;
}

/** «/стан»: bank account balances in the app (exact), transfers and bank notices of the last 2 days — to compare with the banks. */
async function stateText(userId: string) {
  const acc = (await TK.accounts(userId)).accounts as any[];
  const byId = new Map(acc.map((a: any) => [String(a.id), a]));
  const banks = acc.filter((a: any) => /^(приват|моно|кредо)$/i.test(String(a.name).trim()));
  const { rows: tr } = await pool.query(`SELECT from_account_id, to_account_id, amount::text, op_date::text FROM own_transfers
    WHERE user_id = $1 AND deleted_at IS NULL AND op_date >= current_date - 1 ORDER BY created_at`, [userId]);
  const { rows: ib } = await pool.query(`SELECT type, amount, merchant, status, account_id, occurred_at FROM bank_inbox
    WHERE user_id = $1 AND occurred_at > now() - interval '2 days' AND status NOT IN ('skip','card') ORDER BY occurred_at`, [userId]);
  const st: Record<string, string> = { saved: '✅', transfer: '🔁', pending: '❓', ignored: '⏸', dup: '↩︎', error: '⚠️', wait: '⏳' };
  const hm = (d: Date) => d.toLocaleString('uk-UA', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  return [
    '💳 Залишки в застосунку:', ...banks.map((a: any) => `${a.name}: ${Number(a.balance).toFixed(2)} ₴`),
    '', '🔁 Перекази за 2 дні:', ...(tr.length ? tr.map((t: any) => `${t.op_date.slice(8, 10)}.${t.op_date.slice(5, 7)} ${byId.get(t.from_account_id)?.name ?? '?'} → ${byId.get(t.to_account_id)?.name ?? '?'} ${Number(t.amount).toFixed(2)}`) : ['немає']),
    '', '🔔 Сповіщення банків за 2 дні:', ...(ib.length ? ib.map((x: any) => `${st[x.status] ?? x.status} ${hm(new Date(x.occurred_at))} ${byId.get(x.account_id)?.name ?? ''} ${x.type === 'income' ? '+' : '−'}${Number(x.amount).toFixed(2)} ${x.merchant ?? ''}`.trim()) : ['немає']),
  ].join('\n').slice(0, 4000);
}

/** A message to one user's bot chat (login codes, security alerts). false when no bot is linked or sending failed. */
export async function notifyUser(userId: string, text: string): Promise<boolean> {
  const { rows } = await pool.query('SELECT token_enc, chat_id FROM bank_bots WHERE user_id = $1 AND chat_id IS NOT NULL', [userId]);
  if (!rows[0]) return false;
  try { await botCall(decrypt(rows[0].token_enc), 'sendMessage', { chat_id: rows[0].chat_id, text }); return true; } catch { return false; }
}
