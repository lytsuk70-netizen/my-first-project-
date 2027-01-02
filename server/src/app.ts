import express, { type Request, type Response, type NextFunction } from 'express';
import cookieParser from 'cookie-parser';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z, ZodError } from 'zod';
import { pool, dbHost, dbUrlCheck } from './db.js';
import { usage } from './dbUsage.js';
import { MoneyError } from './engine/money.js';
import { parseVoice } from './engine/parser.js';
import * as auth from './auth.js';
import * as L from './services/ledger.js';
import * as C from './services/catalog.js';
import * as R from './services/reports.js';
import * as X from './services/excel.js';
import { runVoiceCommand, periodRange } from './services/voice.js';
import { interpret } from './engine/commands.js';
import * as TG from './integrations/telegram.js';
import * as MONO from './integrations/monobank.js';
import * as HOOK from './integrations/webhook.js';
import { deleteIntegration } from './integrations/store.js';
import * as MCP from './integrations/mcp.js';
import * as BK from './backup.js';
import * as OR from './integrations/ownRestore.js';
import * as OLDH from './integrations/oldHistory.js';
import * as TK from './integrations/talko.js';
import * as TQ from './integrations/transferQueue.js';
import * as OWNX from './integrations/own.js';
import * as OWN from './integrations/own.js';
import * as OI from './integrations/ownImport.js';
import * as BTG from './integrations/bankTelegram.js';
import * as TF from './twoFactor.js';
import * as MIR from './integrations/talkoMirror.js';
import * as MH from './integrations/monoHook.js';
import * as SMSH from './integrations/smsHook.js';
import { IntegrationError } from './integrations/http.js';

type H = (req: Request, res: Response) => Promise<unknown>;
const h = (fn: H) => (req: Request, res: Response, next: NextFunction) => { fn(req, res).catch(next); };
const uid = (req: Request) => (req as any).user.id as string;

/**
 * The phone resends a queued change until it gets an answer; clientId makes that safe:
 * a change that TALKO already took is answered from the stored result instead of being written twice.
 */
async function once(user: string, clientId: string | undefined, fn: () => Promise<any>) {
  if (!clientId) return fn();
  const ins = await pool.query('INSERT INTO talko_client_ops (user_id, client_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [user, clientId]);
  if (!ins.rowCount) {
    const { rows } = await pool.query('SELECT status, result, created_at FROM talko_client_ops WHERE user_id = $1 AND client_id = $2', [user, clientId]);
    const row = rows[0];
    // an «add» once taken as saved without an id never reached TALKO: it is sent again
    if (row?.status === 'done' && !(row.result && row.result.status === 'saved' && row.result.id === null)) return row.result;
    if (row && Date.now() - new Date(row.created_at).getTime() < 10 * 60_000) { const e: any = new IntegrationError('Ще записується в TALKO', 503); throw e; }
    await pool.query('UPDATE talko_client_ops SET created_at = now() WHERE user_id = $1 AND client_id = $2', [user, clientId]);
  }
  try {
    const r = await fn();
    // a change TALKO did not finish (still asking for confirmation) is not «done»: the next try must really go again
    // (14.12: four transfers hung on the phone for days, every retry got the same cached answer)
    if (r && typeof r === 'object' && r.status === 'needs_confirmation') {
      await pool.query('DELETE FROM talko_client_ops WHERE user_id = $1 AND client_id = $2', [user, clientId]).catch(() => {});
      return r;
    }
    await pool.query("UPDATE talko_client_ops SET status = 'done', result = $3 WHERE user_id = $1 AND client_id = $2", [user, clientId, JSON.stringify(r ?? null)]);
    return r;
  } catch (e) {
    await pool.query('DELETE FROM talko_client_ops WHERE user_id = $1 AND client_id = $2', [user, clientId]).catch(() => {});
    throw e;
  }
}

// ---------- validation schemas ----------
const uuid = z.string().uuid();
const amount = z.union([z.string(), z.number()]).transform(String);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const dateTime = z.string().refine((s) => !Number.isNaN(Date.parse(s)), 'Invalid date');
const currency = z.string().regex(/^[A-Z]{3}$/);
const accountType = z.enum(['cash', 'bank', 'card', 'savings', 'debt', 'other']);
const text = (max: number) => z.string().max(max);

const txSchema = z.object({
  type: z.enum(['income', 'expense']),
  accountId: uuid,
  amount,
  categoryId: uuid,
  projectId: uuid.nullable().optional(),
  occurredAt: dateTime.optional(),
  comment: text(500).optional(),
  details: text(2000).optional(),
  source: z.enum(['manual', 'voice', 'sms']).optional(),
});
const transferSchema = z.object({
  fromAccountId: uuid,
  toAccountId: uuid,
  amountSent: amount,
  amountReceived: amount.optional().nullable().transform((v) => v || undefined),
  rate: amount.optional().nullable().transform((v) => v || undefined),
  rateBase: currency.optional(),
  occurredAt: dateTime.optional(),
  comment: text(500).optional(),
});
const accountSchema = z.object({
  name: text(60).min(1),
  type: accountType,
  currency,
  initialBalance: amount.optional().default('0'),
  description: text(500).optional(),
  smsKeywords: text(200).optional(),
});

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'microphone=(self), camera=(self)');
    // 25.12: always HTTPS, never inside another site's frame, no foreign scripts sent the session cookie
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'");
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    next();
  });
  app.use(express.json({ limit: '16mb' }));
  app.use(cookieParser());

  // Claude connector (MCP over Streamable HTTP). Token in the path (claude.ai custom connector) or as Bearer.
  app.all(['/mcp', '/mcp/:token'], h(async (req, res) => { await MCP.handleMcp(req, res); }));

  // monobank webhook: GET is monobank's check of the address, POST is a payment. Answer at once, work after.
  app.get('/api/hooks/mono/:key', (_req, res) => { res.status(200).send('ok'); });
  app.post('/api/hooks/mono/:key', (req, res) => {
    res.status(200).send('ok');
    MH.onEvent(String(req.params.key), req.body).catch((e) => console.error('[mono hook]', e?.message ?? e));
  });

  // Кредобанк SMS from an iPhone «Команди» automation: JSON {text} or plain text. Codes are dropped unread.
  // any body works: JSON {text}, form, or the bare SMS as «Файл» (Shortcuts sends it with any content type)
  app.get('/api/hooks/sms/:key', (req, res) => {
    const textIn = typeof req.query.text === 'string' ? req.query.text : '';
    res.status(200).json({ ok: true });
    SMSH.onSms(String(req.params.key), textIn.slice(0, 2000), 'GET').catch((e) => console.error('[sms hook]', e?.message ?? e));
  });
  app.post('/api/hooks/sms/:key', express.urlencoded({ extended: false, limit: '8kb' }), express.text({ type: () => true, limit: '8kb' }), (req, res) => {
    const b: any = req.body;
    const textIn = typeof b === 'string' ? b : String(b?.text ?? b?.message ?? b?.body ?? b?.['Вміст'] ?? Object.values(b ?? {}).find((v) => typeof v === 'string' && /Zalyshok/i.test(v)) ?? '');
    res.status(200).json({ ok: true });
    SMSH.onSms(String(req.params.key), textIn.slice(0, 2000), `POST ${String(req.headers['content-type'] ?? '').split(';')[0] || '-'}`).catch((e) => console.error('[sms hook]', e?.message ?? e));
  });

  // SMS forwarding (Android forwarder apps, iPhone Shortcuts): token in the URL, JSON {text} or plain text body.
  app.post('/api/hooks/ingest/:token', express.text({ type: ['text/*'], limit: '64kb' }), h(async (req, res) => {
    if (HOOK.rateLimited(req.params.token)) return res.status(429).json({ error: 'too_many' });
    const userId = await HOOK.userForWebhookToken(req.params.token);
    if (!userId) return res.status(404).json({ error: 'not_found' });
    const body: any = req.body;
    const text = typeof body === 'string' ? body : [body?.from ?? body?.sender, body?.text ?? body?.message ?? body?.body].filter(Boolean).join('\n');
    if (!text || text.length > 4000) return res.status(400).json({ error: 'invalid', message: 'text is required' });
    const r = await C.ingest(userId, text, { source: 'webhook' });
    res.json({ ok: true, id: r.id, duplicate: r.alreadyImported, amount: r.draft.amount, currency: r.draft.currency });
  }));

  const api = express.Router();
  api.use(auth.requireJson);

  api.get('/health', async (_req, res) => {
    const startErr = (globalThis as any).__gokStartError as string | null | undefined;
    try { await pool.query('SELECT 1'); } catch (e: any) {
      res.status(500).json({ error: 'database', host: dbHost, code: e?.code ?? null, message: String(e?.message || (e?.errors ?? []).map((x: any) => x?.message).join('; ') || e).replace(/\/\/[^@\s]*@/g, '//***@'), startError: startErr ?? null, url: dbUrlCheck });
      return;
    }
    if (startErr) { res.status(500).json({ error: 'start', startError: startErr }); return; }
    res.json({ ok: true, dbUsage: usage() });
  });

  // ---------- auth ----------
  api.get('/auth/me', h(async (req, res) => {
    const user = await auth.sessionUser(req);
    const users = (await pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n;
    res.json({ user, needsSetup: users === 0, registrationOpen: users === 0 || process.env.ALLOW_REGISTRATION === 'true', settings: user ? await L.getSettings(user.id) : null });
  }));
  const credentials = z.object({ email: z.string().email().max(200), password: z.string().min(8).max(200), language: z.enum(['uk', 'en']).optional(), timezone: text(64).optional(), baseCurrency: currency.optional() });
  api.post('/auth/register', h(async (req, res) => {
    const body = credentials.parse(req.body);
    const users = (await pool.query('SELECT count(*)::int AS n FROM users')).rows[0].n;
    if (users > 0 && process.env.ALLOW_REGISTRATION !== 'true') return res.status(403).json({ error: 'forbidden', message: 'Реєстрацію закрито' });
    const exists = (await pool.query('SELECT 1 FROM users WHERE email=$1', [body.email.toLowerCase()])).rowCount;
    if (exists) return res.status(409).json({ error: 'conflict', message: 'Такий користувач уже існує' });
    const id = await auth.registerUser(body.email, body.password, body);
    await auth.createSession(res, id);
    res.status(201).json({ ok: true });
  }));
  api.post('/auth/login', h(async (req, res) => {
    const ip = req.ip ?? 'unknown';
    const device = TF.deviceOf(req.headers['user-agent'], req.ip);
    if (!auth.throttle(ip)) return res.status(429).json({ error: 'too_many', message: 'Забагато спроб. Спробуйте за 15 хвилин.' });
    const body = z.object({ email: z.string().max(200), password: z.string().max(200) }).parse(req.body);
    const u = (await pool.query('SELECT id, password_hash FROM users WHERE email=$1', [body.email.toLowerCase().trim()])).rows[0];
    if (u && TF.locked(u.id)) return res.status(429).json({ error: 'locked', message: 'Вхід тимчасово заблоковано. Спробуйте за годину.' });
    if (!u || !(await auth.verifyPassword(body.password, u.password_hash))) {
      auth.recordFailure(ip);
      if (u) await TF.wrongPassword(u.id, device);
      return res.status(401).json({ error: 'unauthorized', message: 'Невірний email або пароль' });
    }
    auth.clearFailures(ip);
    TF.rightPassword(u.id);
    // 25.12 second step: a code in the owner's Telegram bot (skipped only while no bot is linked yet)
    const ticket = await TF.startSecondStep(u.id, device);
    if (ticket) return res.json({ ok: false, needCode: true, ticket, message: 'Код надіслано в Telegram-бот «Гроші ОК»' });
    await auth.createSession(res, u.id);
    await TF.signedIn(u.id, device);
    res.json({ ok: true });
  }));
  api.post('/auth/login/code', h(async (req, res) => {
    const ip = req.ip ?? 'unknown';
    if (!auth.throttle(ip)) return res.status(429).json({ error: 'too_many', message: 'Забагато спроб. Спробуйте за 15 хвилин.' });
    const body = z.object({ ticket: z.string().max(100), code: z.string().trim().max(10) }).parse(req.body);
    const r = TF.checkCode(body.ticket, body.code);
    if (!r.userId) { auth.recordFailure(ip); return res.status(401).json({ error: 'unauthorized', message: r.error }); }
    auth.clearFailures(ip);
    await auth.createSession(res, r.userId);
    await TF.signedIn(r.userId, TF.deviceOf(req.headers['user-agent'], req.ip));
    res.json({ ok: true });
  }));
  api.post('/auth/logout', h(async (req, res) => { await auth.destroySession(req, res); res.json({ ok: true }); }));

  // everything below requires a session
  api.use(auth.requireAuth);

  // any change (not a read) means the next backup copy on Google Drive is due
  api.use((req, _res, next) => { if (req.method !== 'GET' && !req.path.startsWith('/backup')) BK.markDirty(uid(req)); next(); });
  api.get('/sms-hook', h(async (req, res) => {
    const k = await SMSH.hookKey(uid(req));
    const base = (process.env.RENDER_EXTERNAL_URL || `https://${req.get('host')}`).replace(/\/$/, '');
    res.json({ ...k, key: undefined, url: `${base}/api/hooks/sms/${k.key}` });
  }));
  api.get('/mono', h(async (req, res) => res.json(await MH.status(uid(req)))));
  // 30.12: every Кредобанк SMS of the last days with its status (also 'transfer'/'wait'/'ignored', which the inbox list leaves out)
  api.get('/bank-inbox/kredo', h(async (req, res) => res.json({ settle: BTG.settle3012Note, rows: (await pool.query("SELECT id, raw, status, occurred_at, created_at, talko_id, gap, error FROM bank_inbox WHERE user_id = $1 AND chat_id = 'kredo' AND occurred_at > now() - interval '4 days' ORDER BY occurred_at", [uid(req)])).rows, hook: (await pool.query('SELECT last_hit, last_hit_kind, hits, last_event FROM sms_hooks WHERE user_id = $1', [uid(req)])).rows[0] ?? null })));
  api.get('/mono/statement', h(async (req, res) => res.json(await MH.statementView(uid(req), String(req.query.card ?? ''), Number(req.query.days ?? 10)))));
  // 27.12: the last bank-vs-app balance comparison of each account (what the bot reported)
  // 01.01.2027 Юрій «Чого чорний екран»: the phone reports its errors here (and the last ones can be read back)
  api.post('/client-error', h(async (req, res) => {
    const b = z.object({ message: z.string().max(2000), stack: z.string().max(8000).optional(), where: z.string().max(200).optional() }).parse(req.body);
    const n = (await pool.query("SELECT count(*)::int AS n FROM client_errors WHERE user_id = $1 AND at > now() - interval '1 hour'", [uid(req)])).rows[0].n;
    if (n < 50) await pool.query('INSERT INTO client_errors (user_id, message, stack, where_, ua) VALUES ($1,$2,$3,$4,$5)', [uid(req), b.message, b.stack ?? null, b.where ?? null, String(req.get('user-agent') ?? '').slice(0, 300)]);
    console.error('[client]', b.where ?? '', b.message);
    res.json({ ok: true });
  }));
  api.get('/client-errors', h(async (req, res) => res.json((await pool.query('SELECT at, where_, message, stack, ua FROM client_errors WHERE user_id = $1 ORDER BY at DESC LIMIT 30', [uid(req)])).rows)));
  api.get('/balance-checks', h(async (req, res) => res.json((await pool.query('SELECT account_id, diff::float8 AS diff, bank::float8 AS bank, card, at FROM balance_checks WHERE user_id = $1', [uid(req)])).rows)));
  api.post('/mono', h(async (req, res) => {
    const b = z.object({ token: z.string().trim().min(20).max(200) }).parse(req.body);
    const base = process.env.RENDER_EXTERNAL_URL || `https://${req.get('host')}`;
    res.json(await MH.connect(uid(req), b.token, base.replace(/\/$/, '')));
  }));
  api.delete('/mono', h(async (req, res) => res.json(await MH.disconnect(uid(req)))));
  api.get('/backup', h(async (req, res) => res.json(await BK.status(uid(req)))));
  api.post('/backup', h(async (req, res) => {
    const b = z.object({ url: z.string().url().max(500).refine((u) => /^https:\/\/script\.google\.com\/macros\/s\/[\w-]+\/exec$/.test(u), 'Посилання має бути на кшталт https://script.google.com/macros/s/…/exec') }).parse(req.body);
    res.json(await BK.setUrl(uid(req), b.url));
  }));
  api.post('/backup/now', h(async (req, res) => res.json(await BK.run(uid(req)))));
  api.get('/talko/voice-learn', h(async (req, res) => { const r = await pool.query('SELECT data FROM voice_learn WHERE user_id = $1', [uid(req)]); res.json({ data: r.rows[0]?.data ?? {} }); }));
  api.put('/talko/voice-learn', h(async (req, res) => {
    const b = z.object({ data: z.record(z.string().max(120), z.object({ kind: z.enum(['acc', 'cat']), id: z.string().max(100), n: z.number().int().min(0), strong: z.boolean(), at: z.number() })) }).parse(req.body);
    if (Object.keys(b.data).length > 3000) return res.status(400).json({ error: 'too_many' });
    await pool.query('INSERT INTO voice_learn (user_id, data, at) VALUES ($1,$2::jsonb,now()) ON CONFLICT (user_id) DO UPDATE SET data = EXCLUDED.data, at = now()', [uid(req), JSON.stringify(b.data)]);
    res.json({ ok: true });
  }));
  api.post('/backup/phone', h(async (req, res) => { const b = z.object({ ops: z.array(z.any()).max(2000) }).parse(req.body); await BK.savePhone(uid(req), b.ops); res.json({ ok: true }); }));

  api.post('/auth/password', h(async (req, res) => {
    const body = z.object({ current: z.string(), next: z.string().min(8).max(200) }).parse(req.body);
    const u = (await pool.query('SELECT password_hash FROM users WHERE id=$1', [uid(req)])).rows[0];
    if (!(await auth.verifyPassword(body.current, u.password_hash))) return res.status(400).json({ error: 'invalid', message: 'Поточний пароль невірний' });
    await pool.query('UPDATE users SET password_hash=$2, updated_at=now() WHERE id=$1', [uid(req), await auth.hashPassword(body.next)]);
    // 25.12: a new password signs out every other device (this phone stays signed in)
    await pool.query("DELETE FROM sessions WHERE user_id = $1 AND token_hash <> encode(sha256(convert_to($2, 'UTF8')), 'hex')", [uid(req), String(req.cookies?.[auth.COOKIE] ?? '')]);
    await BTG.notifyUser(uid(req), '🔑 Пароль до «Гроші ОК» змінено. Усі інші пристрої вийшли з акаунта.').catch(() => false);
    res.json({ ok: true });
  }));

  // ---------- settings & reference ----------
  api.get('/currencies', h(async (_req, res) => {
    const c = await L.currencies();
    res.json(Object.entries(c).map(([code, v]) => ({ code, ...v })));
  }));
  api.get('/settings', h(async (req, res) => res.json(await L.getSettings(uid(req)))));
  api.put('/settings', h(async (req, res) => {
    const body = z.object({ baseCurrency: currency.optional(), language: z.enum(['uk', 'en']).optional(), timezone: text(64).optional() }).parse(req.body);
    if (body.timezone) {
      const tz = await auth.normalizeTimezone(body.timezone);
      if (!tz) return res.status(400).json({ error: 'invalid', message: 'Unknown timezone' });
      body.timezone = tz;
    }
    if (body.baseCurrency) await L.dec(body.baseCurrency);
    const s = await L.getSettings(uid(req));
    await pool.query('UPDATE settings SET base_currency=$2, language=$3, timezone=$4, updated_at=now() WHERE user_id=$1',
      [uid(req), body.baseCurrency ?? s.base_currency, body.language ?? s.language, body.timezone ?? s.timezone]);
    res.json(await L.getSettings(uid(req)));
  }));

  // ---------- accounts ----------
  api.get('/accounts', h(async (req, res) => res.json(await L.listAccounts(uid(req)))));
  api.post('/accounts', h(async (req, res) => res.status(201).json({ id: await L.createAccount(uid(req), accountSchema.parse(req.body)) })));
  api.put('/accounts/:id', h(async (req, res) => {
    await L.updateAccount(uid(req), uuid.parse(req.params.id), accountSchema.partial().extend({ isArchived: z.boolean().optional(), sortOrder: z.number().int().optional() }).parse(req.body));
    res.json({ ok: true });
  }));
  api.post('/accounts/:id/correct', h(async (req, res) => {
    const body = z.object({ actualBalance: amount, comment: text(500).optional() }).parse(req.body);
    res.json({ transactionId: await L.correctBalance(uid(req), uuid.parse(req.params.id), body.actualBalance, body.comment) });
  }));
  api.get('/net-worth', h(async (req, res) => res.json(await L.netWorth(uid(req), typeof req.query.date === 'string' ? isoDate.parse(req.query.date) : undefined))));

  // ---------- transactions ----------
  api.get('/transactions', h(async (req, res) => {
    const q = z.object({
      kinds: z.string().optional(), accountId: uuid.optional(), categoryId: uuid.optional(), projectId: uuid.optional(), currency: currency.optional(),
      from: isoDate.optional(), to: isoDate.optional(), q: text(100).optional(), limit: z.coerce.number().int().optional(), offset: z.coerce.number().int().optional(),
      deleted: z.enum(['true', 'false']).optional(),
    }).parse(req.query);
    const kinds = q.kinds ? z.array(z.enum(['income', 'expense', 'transfer', 'correction'])).parse(q.kinds.split(',')) : undefined;
    res.json(await R.feed(uid(req), { ...q, kinds, deleted: q.deleted === 'true' }));
  }));
  api.post('/transactions', h(async (req, res) => res.status(201).json({ id: await L.createTransaction(uid(req), txSchema.parse(req.body)) })));
  api.put('/transactions/:id', h(async (req, res) => { await L.updateTransaction(uid(req), uuid.parse(req.params.id), txSchema.partial().parse(req.body)); res.json({ ok: true }); }));
  api.delete('/transactions/:id', h(async (req, res) => { await L.deleteTransaction(uid(req), uuid.parse(req.params.id)); res.json({ ok: true }); }));
  api.post('/transactions/:id/restore', h(async (req, res) => { await L.restoreTransaction(uid(req), uuid.parse(req.params.id)); res.json({ ok: true }); }));
  api.post('/transactions/:id/duplicate', h(async (req, res) => res.status(201).json({ id: await L.duplicateTransaction(uid(req), uuid.parse(req.params.id)) })));
  api.get('/transactions/:id/attachments', h(async (req, res) => res.json(await C.listAttachments(uid(req), uuid.parse(req.params.id)))));
  api.post('/transactions/:id/attachments', h(async (req, res) => {
    const body = z.object({ filename: text(200).min(1), mimeType: z.enum(['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf']), dataBase64: z.string().min(4) }).parse(req.body);
    res.status(201).json({ id: await C.addAttachment(uid(req), uuid.parse(req.params.id), body) });
  }));
  api.get('/attachments/:id', h(async (req, res) => {
    const a = await C.getAttachment(uid(req), uuid.parse(req.params.id));
    res.setHeader('Content-Type', a.mime_type);
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(a.filename)}`);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(a.data);
  }));
  api.delete('/attachments/:id', h(async (req, res) => { await C.deleteAttachment(uid(req), uuid.parse(req.params.id)); res.json({ ok: true }); }));

  // ---------- transfers ----------
  api.get('/transfers', h(async (req, res) => res.json(await L.listTransfers(uid(req), { deleted: req.query.deleted === 'true' }))));
  api.post('/transfers', h(async (req, res) => res.status(201).json({ id: await L.createTransfer(uid(req), transferSchema.parse(req.body)) })));
  api.put('/transfers/:id', h(async (req, res) => { await L.updateTransfer(uid(req), uuid.parse(req.params.id), transferSchema.parse(req.body)); res.json({ ok: true }); }));
  api.delete('/transfers/:id', h(async (req, res) => { await L.deleteTransfer(uid(req), uuid.parse(req.params.id)); res.json({ ok: true }); }));

  // ---------- categories & projects ----------
  api.get('/categories', h(async (req, res) => res.json(await C.listCategories(uid(req)))));
  const catSchema = z.object({ name: text(60).min(1), type: z.enum(['income', 'expense']), icon: text(16).optional(), color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(), parentId: uuid.nullable().optional() });
  api.post('/categories', h(async (req, res) => res.status(201).json({ id: await C.createCategory(uid(req), catSchema.parse(req.body)) })));
  api.put('/categories/:id', h(async (req, res) => {
    await C.updateCategory(uid(req), uuid.parse(req.params.id), catSchema.omit({ type: true }).partial().extend({ isArchived: z.boolean().optional() }).parse(req.body));
    res.json({ ok: true });
  }));
  api.delete('/categories/:id', h(async (req, res) => res.json({ result: await C.deleteCategory(uid(req), uuid.parse(req.params.id)) })));
  api.post('/categories/reorder', h(async (req, res) => { await C.reorderCategories(uid(req), z.object({ ids: z.array(uuid).max(500) }).parse(req.body).ids); res.json({ ok: true }); }));
  api.get('/projects', h(async (req, res) => res.json(await C.listProjects(uid(req)))));
  const projSchema = z.object({ name: text(80).min(1), description: text(500).optional(), isArchived: z.boolean().optional() });
  api.post('/projects', h(async (req, res) => res.status(201).json({ id: await C.upsertProject(uid(req), null, projSchema.parse(req.body)) })));
  api.put('/projects/:id', h(async (req, res) => res.json({ id: await C.upsertProject(uid(req), uuid.parse(req.params.id), projSchema.partial().parse(req.body)) })));

  // ---------- exchange rates ----------
  api.get('/rates', h(async (req, res) => res.json(await C.listRates(uid(req)))));
  api.post('/rates', h(async (req, res) => res.status(201).json({ id: await C.addRate(uid(req), z.object({ date: isoDate, base: currency, quote: currency, rate: amount }).parse(req.body)) })));
  api.delete('/rates/:id', h(async (req, res) => { await C.deleteRate(uid(req), uuid.parse(req.params.id)); res.json({ ok: true }); }));

  // ---------- reports ----------
  api.get('/reports', h(async (req, res) => {
    const q = z.object({ from: isoDate, to: isoDate }).parse(req.query);
    res.json(await R.report(uid(req), q.from, q.to));
  }));
  api.get('/reports/monthly', h(async (req, res) => res.json(await R.monthly(uid(req), z.coerce.number().int().min(1).max(60).default(12).parse(req.query.months ?? 12)))));
  api.get('/summary', h(async (req, res) => res.json(await R.quickSummary(uid(req), z.enum(['income', 'expense']).parse(req.query.type)))));

  // ---------- voice & SMS ----------
  api.post('/parse/voice', h(async (req, res) => {
    const body = z.object({ text: text(500).min(1), defaultType: z.enum(['income', 'expense']).optional() }).parse(req.body);
    const ctx = await C.parseContext(uid(req));
    const s = await L.getSettings(uid(req));
    res.json(parseVoice(body.text, ctx.accounts, ctx.categories, { defaultType: body.defaultType, lang: s.language }));
  }));
  api.post('/import/messages', h(async (req, res) => {
    const body = z.object({ text: text(50000).min(1), source: z.enum(['sms', 'share', 'paste']).optional(), tzOffsetMinutes: z.number().int().min(-900).max(900).optional() }).parse(req.body);
    res.json(await C.importMessages(uid(req), body.text, body));
  }));
  api.get('/import/messages', h(async (req, res) => res.json(await C.listImported(uid(req), typeof req.query.status === 'string' ? req.query.status : undefined))));
  const withFiles = async (userId: string, messageId: string, txId: string) => { await TG.attachDraftFiles(userId, messageId, txId).catch((e) => console.error('receipt attach failed', e.message)); return txId; };
  api.post('/import/messages/:id/confirm', h(async (req, res) => {
    const id = uuid.parse(req.params.id);
    res.status(201).json({ id: await withFiles(uid(req), id, await C.confirmImported(uid(req), id, txSchema.parse(req.body))) });
  }));
  api.post('/import/messages/:id/ignore', h(async (req, res) => { await C.ignoreImported(uid(req), uuid.parse(req.params.id)); res.json({ ok: true }); }));

  api.get('/import/count', h(async (req, res) => res.json({ pending: await C.pendingCount(uid(req)) })));
  api.post('/import/messages/:id/confirm-draft', h(async (req, res) => {
    const id = uuid.parse(req.params.id);
    res.status(201).json({ id: await withFiles(uid(req), id, await C.confirmDraft(uid(req), id)) });
  }));
  api.post('/import/confirm-all', h(async (req, res) => {
    const r = await C.confirmAllReady(uid(req));
    for (const c of r.created) await withFiles(uid(req), c.messageId, c.transactionId);
    res.json({ confirmed: r.confirmed, skipped: r.skipped });
  }));

  // ---------- voice control ----------
  api.post('/voice/command', h(async (req, res) => {
    const body = z.object({ text: text(500).min(1), defaultType: z.enum(['income', 'expense']).optional() }).parse(req.body);
    res.json(await runVoiceCommand(uid(req), body.text, body.defaultType));
  }));

  // ---------- bank connections ----------
  api.get('/integrations', h(async (req, res) => res.json({
    telegram: await TG.telegramStatus(uid(req)), monobank: await MONO.monobankStatus(uid(req)), webhook: await HOOK.webhookStatus(uid(req)), mcp: await MCP.mcpStatus(uid(req)),
  })));
  api.post('/integrations/telegram', h(async (req, res) => res.json(await TG.configureTelegram(uid(req), z.object({ token: text(200).min(10) }).parse(req.body).token))));
  api.post('/integrations/telegram/link-code', h(async (req, res) => res.json(await TG.newLinkCode(uid(req)))));
  api.delete('/integrations/telegram/chats/:chatId', h(async (req, res) => { await TG.unlinkChat(uid(req), z.string().regex(/^-?\d+$/).parse(req.params.chatId)); res.json({ ok: true }); }));
  api.post('/integrations/monobank', h(async (req, res) => res.json(await MONO.configureMonobank(uid(req), z.object({ token: text(200).min(10) }).parse(req.body).token))));
  api.put('/integrations/monobank/mapping', h(async (req, res) => res.json(await MONO.setMonobankMapping(uid(req), z.record(z.string(), uuid.nullable()).parse(req.body.mapping ?? {})))));
  api.post('/integrations/monobank/sync', h(async (req, res) => {
    const days = z.coerce.number().int().min(1).max(31).optional().parse(req.body.days);
    MONO.syncMonobank(uid(req), { initialDays: days }).catch(() => {}); // runs in background (API allows 1 request/min)
    res.status(202).json(await MONO.monobankStatus(uid(req)));
  }));
  api.post('/integrations/webhook', h(async (req, res) => res.json({ token: await HOOK.createWebhookToken(uid(req)) })));
  api.post('/integrations/mcp', h(async (req, res) => res.json({ token: await MCP.createMcpToken(uid(req)) })));
  api.delete('/integrations/:kind', h(async (req, res) => {
    const kind = z.enum(['telegram', 'monobank', 'webhook', 'mcp']).parse(req.params.kind);
    if (kind === 'telegram') TG.stopPoller(uid(req));
    await deleteIntegration(uid(req), kind);
    res.json({ ok: true });
  }));

  // ---------- TALKO CRM (system of record) ----------
  api.get('/talko/status', h(async (req, res) => res.json(await TK.talkoStatus(uid(req)))));
  api.post('/talko/connect', h(async (req, res) => {
    const b = z.object({ url: text(500).min(8), apiKey: text(500).min(10) }).parse(req.body);
    res.json(await TK.configureTalko(uid(req), b.url, b.apiKey));
  }));
  api.delete('/talko', h(async (req, res) => { await TK.disconnectTalko(uid(req)); res.json({ ok: true }); }));
  api.get('/talko/accounts', h(async (req, res) => {
    const r: any = await TK.accounts(uid(req), true);
    // transfers saved in the app but not in the archive yet already count (14.12: the app is first)
    const d = await TQ.pendingDeltas(uid(req));
    if (d.size) for (const a of r.accounts ?? []) {
      const x = d.get(String(a.id)); if (!x) continue;
      a.balance = TK.money(Number(a.balance) + x, String(a.currency ?? 'UAH'));
    }
    res.json(r);
  }));
  // bank notifications from the user's own Telegram (PrivatBank)
  api.get('/bank-tg', h(async (req, res) => res.json(await BTG.status(uid(req)))));
  api.post('/bank-tg/start', h(async (req, res) => {
    const b = z.object({ apiId: z.coerce.number().int().positive(), apiHash: z.string().regex(/^[0-9a-f]{32}$/i, 'api_hash — 32 символи з my.telegram.org'), phone: text(30).min(8) }).parse(req.body);
    res.json(await BTG.startLogin(uid(req), b));
  }));
  api.post('/bank-tg/code', h(async (req, res) => {
    const b = z.object({ code: text(12).optional(), password: z.string().max(200).optional() }).parse(req.body);
    res.json(await BTG.finishLogin(uid(req), b));
  }));
  api.post('/bank-tg/qr', h(async (req, res) => {
    const b = z.object({ apiId: z.coerce.number().int().positive(), apiHash: z.string().regex(/^[0-9a-f]{32}$/i, 'api_hash — 32 символи з my.telegram.org') }).parse(req.body);
    res.json(await BTG.startQr(uid(req), b));
  }));
  api.get('/bank-tg/qr', h(async (req, res) => res.json(await BTG.qrStatus(uid(req)))));
  api.post('/bank-tg/qr/password', h(async (req, res) => res.json(await BTG.qrPassword(uid(req), z.object({ password: z.string().min(1).max(200) }).parse(req.body).password))));
  api.post('/bank-tg/resend', h(async (req, res) => res.json(await BTG.resendCode(uid(req)))));
  api.get('/bank-bot', h(async (req, res) => res.json(await BTG.botStatus(uid(req)))));
  api.post('/bank-bot', h(async (req, res) => res.json(await BTG.setBot(uid(req), z.object({ token: text(200).min(20) }).parse(req.body).token))));
  api.delete('/bank-bot', h(async (req, res) => { await BTG.removeBot(uid(req)); res.json({ ok: true }); }));
  api.delete('/bank-tg', h(async (req, res) => { await BTG.logout(uid(req)); res.json({ ok: true }); }));
  api.get('/bank-inbox', h(async (req, res) => res.json(await BTG.inbox(uid(req)))));
  api.post('/bank-inbox/:id', h(async (req, res) => {
    const b = z.object({ categoryId: text(200).min(1), accountId: text(200).optional(), type: z.enum(['income', 'expense']).optional(), remember: z.boolean().optional() }).parse(req.body);
    res.json(await BTG.save(uid(req), Number(req.params.id), b));
  }));
  // transfers entered on the phone (sent or still waiting): bank notices that are their sides are not asked about
  api.post('/bank-inbox/cover', h(async (req, res) => {
    const b = z.object({ transfers: z.array(z.object({ fromAccountId: text(200), toAccountId: text(200), amount, amountTo: amount.optional(), date: isoDate.optional() })).max(100) }).parse(req.body);
    res.json({ covered: await BTG.coverByTransfers(uid(req), b.transfers) });
  }));
  api.post('/bank-inbox/:id/ignore', h(async (req, res) => { await BTG.ignore(uid(req), Number(req.params.id)); res.json({ ok: true }); }));
  api.get('/talko/categories', h(async (req, res) => res.json(await TK.categories(uid(req), true))));
  api.post('/talko/categories', h(async (req, res) => {
    const b = z.object({ name: text(100).min(1), type: z.enum(['income', 'expense']), parentId: text(200).nullable().optional(), clientId: text(80).optional() }).parse(req.body);
    res.json(await once(uid(req), b.clientId, () => TK.createCategory(uid(req), b)));
  }));
  api.patch('/talko/categories/:id', h(async (req, res) => {
    const b = z.object({ parentId: text(200).nullable().optional(), name: text(100).optional(), archived: z.boolean().optional(), confirmationToken: text(500).optional(), autoConfirm: z.boolean().optional(), clientId: text(80).optional() }).parse(req.body);
    res.json(await once(uid(req), b.clientId, async () => {
      let r: any = await TK.updateCategory(uid(req), String(req.params.id), b, b.confirmationToken);
      // the phone already showed the change: confirm it here (the user's tap was the confirmation)
      if (b.autoConfirm && r.status === 'needs_confirmation') r = await TK.updateCategory(uid(req), String(req.params.id), b, r.confirmationToken);
      return r;
    }));
  }));
  api.get('/talko/categories/:id/usage', h(async (req, res) => res.json(await TK.categoryUsage(uid(req), String(req.params.id)))));
  api.delete('/talko/categories/:id', h(async (req, res) => {
    const clientId = typeof req.query.clientId === 'string' ? req.query.clientId.slice(0, 80) : undefined;
    const moveTo = typeof req.query.moveTo === 'string' && req.query.moveTo ? req.query.moveTo.slice(0, 200) : undefined;
    res.json(await once(uid(req), clientId, () => TK.deleteCategory(uid(req), String(req.params.id), moveTo)));
  }));
  api.get('/talko/projects', h(async (req, res) => res.json(await TK.projects(uid(req)).catch(() => []))));
  api.get('/talko/transactions', h(async (req, res) => {
    const q = z.object({ from: isoDate.optional(), to: isoDate.optional(), type: z.enum(['income', 'expense']).optional(), accountId: text(200).optional(),
      categoryId: text(200).optional(), projectId: text(200).optional(), q: text(100).optional(), max: z.coerce.number().int().min(1).max(20000).optional(), noOld: z.literal('1').optional() }).parse(req.query);
    const r: any = await TK.transactions(uid(req), { ...q, noOld: !!q.noOld });
    // time the app recorded the entry (TALKO keeps only the day); a time written in the comment wins — it is the bank's time
    if (r.items.length) {
      const { rows } = await pool.query("SELECT talko_id, to_char(at AT TIME ZONE 'Europe/Kyiv', 'HH24:MI') AS t FROM talko_tx_time WHERE user_id = $1 AND talko_id = ANY($2)",
        [uid(req), r.items.map((x: any) => String(x.id))]).catch(() => ({ rows: [] as any[] }));
      const tm = new Map(rows.map((x: any) => [x.talko_id, x.t]));
      for (const x of r.items) x.time = x.time ?? tm.get(String(x.id)) ?? null;
      const files = await pool.query('SELECT talko_id, count(*)::int AS n FROM talko_tx_files WHERE user_id = $1 AND talko_id = ANY($2) GROUP BY talko_id',
        [uid(req), r.items.map((x: any) => String(x.id))]).catch(() => ({ rows: [] as any[] }));
      const fm = new Map(files.rows.map((x: any) => [x.talko_id, x.n]));
      for (const x of r.items) x.files = fm.get(String(x.id)) ?? 0;
      r.items.sort((a: any, b: any) => String(b.localDate).localeCompare(String(a.localDate)) || String(b.time ?? '').localeCompare(String(a.time ?? '')));
    }
    res.json(r);
  }));
  // 02.01.2027: «Звіт» and «Графік» like «Деньги ОК» — any period, chosen accounts and categories
  api.get('/talko/stats', h(async (req, res) => {
    const q = z.object({ from: isoDate, to: isoDate, type: z.enum(['income', 'expense']).default('expense'), unit: z.enum(['day', 'month', 'year']).default('day'),
      accounts: text(4000).optional(), cats: text(8000).optional(), cur: z.enum(['UAH', 'USD', 'EUR']).default('UAH'), ranges: text(20000).optional() }).parse(req.query);
    const list = (s?: string) => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : undefined);
    // 02.01.2027 several periods at once: ranges=2023-01-01:2023-12-31,2025-01-01:2025-12-31
    const ranges = list(q.ranges)?.map((r) => r.split(':')).filter((r) => r.length === 2 && r.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))) as [string, string][] | undefined;
    res.json(await OWN.stats(uid(req), { ...q, accounts: list(q.accounts), cats: list(q.cats), ranges }));
  }));
  api.get('/talko/report', h(async (req, res) => { const q = z.object({ from: isoDate, to: isoDate }).parse(req.query); res.json(await TK.report(uid(req), q.from, q.to)); }));
  api.post('/talko/transactions', h(async (req, res) => {
    const b = z.object({ type: z.enum(['income', 'expense']), amount: amount, accountId: text(200).min(1), categoryId: text(200).min(1), projectId: text(200).nullable().optional(),
      date: text(40).optional(), description: text(500).default(''), counterparty: text(200).optional(), confirmationToken: text(500).optional(), autoConfirm: z.boolean().optional(),
      clientId: text(80).optional(), clientTime: text(40).optional(), retry: z.boolean().optional() }).parse(req.body);
    const n = b.amount.replace(/\s/g, '').replace(',', '.');
    if (!/^\d+(\.\d{1,2})?$/.test(n) || Number(n) <= 0) return res.status(400).json({ error: 'invalid', message: 'Невірна сума' });
    const r = await once(uid(req), b.clientId, async () => {
      // sent again by the phone: if an earlier try did reach TALKO, use that entry instead of writing a second one
      if (b.retry) {
        const had = await TK.findNewTransaction(uid(req), { ...b, amount: n }).catch(() => null);
        if (had) return { status: 'saved', id: had };
      }
      let x: any = await TK.addTransaction(uid(req), { ...b, amount: n }, b.confirmationToken);
      // one-tap entry: the tap is the confirmation, so confirm on the server in the same request (one round trip from the phone)
      if (b.autoConfirm && x.status === 'needs_confirmation') x = await TK.addTransaction(uid(req), { ...b, amount: n }, x.confirmationToken);
      if (x.status === 'saved' && x.id) {
        const at = b.clientTime && !Number.isNaN(Date.parse(b.clientTime)) ? b.clientTime : null;
        await pool.query('INSERT INTO talko_tx_time (user_id, talko_id, at) VALUES ($1,$2,COALESCE($3::timestamptz, now())) ON CONFLICT DO NOTHING', [uid(req), String(x.id), at]).catch((e) => console.error('tx time', e));
      }
      return { status: x.status, id: x.id ?? null, confirmationToken: x.confirmationToken, preview: x.preview };
    });
    res.json(r);
  }));
  // Voice in TALKO mode: the same interpreter, matched against TALKO's accounts and categories.
  api.patch('/talko/transactions/:id', h(async (req, res) => {
    const b = z.object({ description: text(500).optional(), date: isoDate.optional(), categoryId: text(200).optional(), amount: z.string().regex(/^\d+(\.\d{1,2})?$/).optional(),
      time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(), day: isoDate.optional() }).parse(req.body);
    const r = await TK.editTransaction(uid(req), String(req.params.id), b);
    if (b.description != null || b.categoryId) await BTG.followEdit(uid(req), String(req.params.id), b).catch(() => { /* not a bank payment */ });
    // TALKO keeps only the day: the time lives in the app's own table
    if (b.time && (b.day || b.date)) {
      await pool.query(
        "INSERT INTO talko_tx_time (user_id, talko_id, at) VALUES ($1,$2,(($3::date + $4::time) AT TIME ZONE 'Europe/Kyiv')) ON CONFLICT (user_id, talko_id) DO UPDATE SET at = EXCLUDED.at",
        [uid(req), String(req.params.id), (b.date ?? b.day)!.slice(0, 10), b.time]);
    }
    res.json(r);
  }));
  // a file kept in the app's own database is opened through our server
  const ownUrl = (f: any) => (String(f.url).startsWith('own:') ? { ...f, url: `/api/talko/files/${f.id}/raw` } : f);
  api.get('/talko/transactions/:id/files', h(async (req, res) => {
    const { rows } = await pool.query('SELECT id::int AS id, name, url, content_type AS "contentType" FROM talko_tx_files WHERE user_id = $1 AND talko_id = $2 ORDER BY id', [uid(req), String(req.params.id)]);
    res.json(rows.map(ownUrl));
  }));
  // the file itself, through our server: the phone can then share it (TALKO storage gives no CORS)
  api.get('/talko/files/:fid/raw', h(async (req, res) => {
    const { rows } = await pool.query('SELECT name, url, content_type AS "contentType" FROM talko_tx_files WHERE user_id = $1 AND id = $2', [uid(req), Number(req.params.fid) || 0]);
    const f = rows[0];
    if (!f) { res.status(404).json({ message: 'Файл не знайдено' }); return; }
    if (String(f.url).startsWith('own:')) {
      // kept in the app's own database
      const o = await OWN.fileBytes(uid(req), String(f.url));
      if (!o) { res.status(404).json({ message: 'Файл не знайдено' }); return; }
      res.setHeader('Content-Type', f.contentType || o.contentType);
      res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`);
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.send(o.data); return;
    }
    const r = await fetch(f.url);
    if (!r.ok) { res.status(502).json({ message: 'TALKO не віддав файл' }); return; }
    const buf = Buffer.from(await r.arrayBuffer());
    res.setHeader('Content-Type', f.contentType || r.headers.get('content-type') || 'application/octet-stream');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(f.name)}`);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(buf);
  }));
  api.post('/talko/transactions/:id/files', h(async (req, res) => {
    const b = z.object({ name: text(200).min(1), contentType: text(100), data: z.string().min(10).max(15_000_000), clientId: text(80).optional() }).parse(req.body);
    res.json(await once(uid(req), b.clientId, async () => {
      let f;
      try { f = await TK.uploadFile(uid(req), b); }
      catch (e: any) { console.error('[files] upload to TALKO failed:', b.name, b.contentType, b.data.length, '-', e?.message ?? e); throw e; }
      const { rows } = await pool.query('INSERT INTO talko_tx_files (user_id, talko_id, name, url, file_id, content_type) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id::int AS id, name, url, content_type AS "contentType"',
        [uid(req), String(req.params.id), b.name, f.url, f.fileId, b.contentType]);
      return ownUrl(rows[0]);
    }));
  }));
  api.delete('/talko/transactions/:id/files/:fileId', h(async (req, res) => {
    // removes the link from the entry (TALKO keeps the stored copy — it has no file delete)
    await pool.query('DELETE FROM talko_tx_files WHERE user_id = $1 AND talko_id = $2 AND id = $3', [uid(req), String(req.params.id), Number(req.params.fileId) || 0]);
    res.json({ ok: true });
  }));
  api.delete('/talko/transactions/:id', h(async (req, res) => {
    const clientId = typeof req.query.clientId === 'string' ? req.query.clientId.slice(0, 80) : undefined;
    res.json(await once(uid(req), clientId, async () => {
      try { return await TK.deleteTransaction(uid(req), String(req.params.id)); }
      catch (e: any) { if (/не знайден|not found|видален|deleted/i.test(String(e.message))) return { status: 'deleted', already: true }; throw e; }
    }));
  }));
  api.post('/talko/voice', h(async (req, res) => {
    const b = z.object({ text: text(500).min(1), defaultType: z.enum(['income', 'expense']).optional() }).parse(req.body);
    const [acc, cats] = await Promise.all([TK.accounts(uid(req)), TK.categories(uid(req))]);
    const s = await L.getSettings(uid(req));
    const cmd = interpret(b.text, acc.accounts.map((a: any) => ({ id: a.id, name: a.name, currency: a.currency })), cats.map((c: any) => ({ id: c.id, name: c.name, type: c.type })), { lang: s.language, defaultType: b.defaultType });
    let answer = '';
    if (cmd.intent === 'balance') {
      const list = cmd.accountId ? acc.accounts.filter((a: any) => a.id === cmd.accountId) : acc.accounts;
      answer = list.map((a: any) => `${a.name}: ${a.balance} ${a.currency}`).join('; ');
    } else if (cmd.intent === 'total') {
      const today = new Intl.DateTimeFormat('en-CA', { timeZone: s.timezone }).format(new Date());
      const range = periodRange(cmd.period, today);
      const r = await TK.report(uid(req), range.from, range.to);
      const sec = r[cmd.type];
      const v = cmd.categoryId ? (sec.byCategory.find((c: any) => c.id === cmd.categoryId)?.total ?? '0.00') : sec.total;
      answer = `${cmd.type === 'expense' ? 'Витрачено' : 'Отримано'} ${v} ${r.baseCurrency} (${range.from} — ${range.to}).`;
    }
    res.json({ command: cmd, answer });
  }));
  api.post('/talko/transfers', h(async (req, res) => {
    const b = z.object({ fromAccountId: text(200).min(1), toAccountId: text(200).min(1), amount, amountTo: amount.optional(), description: text(500).optional(), date: isoDate.optional(), confirmationToken: text(500).optional(), autoConfirm: z.boolean().optional(), clientId: text(80).optional(), retry: z.boolean().optional() }).parse(req.body);
    if (b.fromAccountId === b.toAccountId) return res.status(400).json({ error: 'invalid', message: 'Рахунки мають відрізнятися' });
    // a USD/EUR account on one side and another currency on the other: the rate (= the received sum) is required, nothing is assumed (Юрій, 05.12)
    if (!b.amountTo) {
      const accs: any[] = (await TK.accounts(uid(req))).accounts;
      const cf = accs.find((a) => String(a.id) === b.fromAccountId)?.currency, ct = accs.find((a) => String(a.id) === b.toAccountId)?.currency;
      if (cf && ct && cf !== ct) return res.status(400).json({ error: 'rate_required', message: 'Вкажіть курс: скільки зараховано на рахунок у його валюті' });
    }
    BTG.coverByTransfers(uid(req), [b]).catch((e) => console.error('cover', e));
    // the app first (14.12): saved here at once, the archive gets it in the background; own books write at once anyway
    if (!(await OWNX.isOwn(uid(req)))) return res.json(await TQ.saveFirst(uid(req), b));
    const r = await once(uid(req), b.clientId, async () => {
    // sent again by the phone: an earlier try may have reached TALKO although the answer was lost — never a second copy
    if (b.retry) {
      const had = await TK.findTransfer(uid(req), b);
      if (had) {
        await pool.query('INSERT INTO talko_transfer_log (user_id, talko_id, from_account_id, to_account_id, amount, amount_to, description, op_date) SELECT $1,$2,$3,$4,$5,$6,$7,COALESCE($8::date, CURRENT_DATE) WHERE NOT EXISTS (SELECT 1 FROM talko_transfer_log WHERE user_id = $1 AND talko_id = $2)',
          [uid(req), String(had.id), b.fromAccountId, b.toAccountId, b.amount, b.amountTo ?? null, b.description ?? '', b.date ?? null]).catch((e) => console.error('transfer log', e));
        TK.forgetTransfers(uid(req));
        return { status: 'saved' };
      }
    }
    let r: any = await TK.transfer(uid(req), b, b.confirmationToken);
    // the ✓ on the transfers screen is the confirmation: finish the preview → confirm steps here, in one request
    for (let i = 0; i < 4 && b.autoConfirm && r.status === 'needs_confirmation'; i++) r = await TK.transfer(uid(req), b, r.confirmationToken);
    if (r.status === 'saved') {
      TK.forgetTransfers(uid(req));
      const x: any = r.result ?? {};
      await pool.query(
        'INSERT INTO talko_transfer_log (user_id, talko_id, from_account_id, to_account_id, amount, amount_to, description, op_date) VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8::date, CURRENT_DATE))',
        [uid(req), String(x.transferId ?? x.id ?? x.transfer?.id ?? '') || null, b.fromAccountId, b.toAccountId, b.amount, b.amountTo ?? null, b.description ?? '', b.date ?? null],
      ).catch((e) => console.error('transfer log', e));
    }
    if (r.status !== 'saved') console.error('[talko] transfer still unconfirmed', JSON.stringify(r.preview ?? r).slice(0, 500));
    return { status: r.status, confirmationToken: r.confirmationToken, preview: r.preview,
      ...(r.status !== 'saved' ? { message: String(r.preview?.message ?? r.preview?.note ?? r.preview?.error ?? 'не підтверджено').slice(0, 200) } : {}) };
    });
    res.json(r);
  }));
  // transfers: TALKO's own (any made there) + those queued/made in the app; edit / delete like «Деньги ОК» → Переводи → Редагування
  const kyivDate = (iso: string) => new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'Europe/Kyiv' });
  const trOut = (t: any) => ({ id: 't:' + t.id, talkoId: String(t.id), fromAccountId: String(t.fromAccountId), toAccountId: String(t.toAccountId),
    amount: String(t.amount), amountTo: t.amountTo !== undefined && t.currencyTo !== t.currency ? String(t.amountTo) : null, description: String(t.description ?? ''), date: kyivDate(t.date) });
  /** The last 60 days, or one whole year (the archive's older years). */
  async function allTransfers(userId: string, year?: string) {
    if (year) return (await TK.listTransfers(userId, { from: `${year}-01-01`, to: `${year}-12-31` })).map(trOut);
    const [{ rows: log }, tk] = await Promise.all([
      pool.query("SELECT id::int AS id, talko_id, pending_archive, from_account_id, to_account_id, amount::text, amount_to::text, description, to_char(op_date, 'YYYY-MM-DD') AS date FROM talko_transfer_log WHERE user_id = $1 AND op_date >= CURRENT_DATE - 60 ORDER BY op_date DESC, id DESC LIMIT 200", [userId]),
      TK.listTransfers(userId, { from: new Date(Date.now() - 61 * 86400_000).toISOString().slice(0, 10), noOld: true }).catch(() => [] as any[]),
    ]);
    const since = kyivDate(new Date(Date.now() - 60 * 86400_000).toISOString());
    const out = tk.filter((t: any) => kyivDate(t.date) >= since).map(trOut);
    const used = new Set<string>();
    for (const r of log) {
      // the same transfer already in TALKO's list → TALKO's row wins
      const twin = out.find((t) => !used.has(t.id) && ((r.talko_id && t.talkoId === String(r.talko_id)) ||
        (t.fromAccountId === r.from_account_id && t.toAccountId === r.to_account_id && Number(t.amount) === Number(r.amount) && t.date === r.date)));
      if (twin) { used.add(twin.id); continue; }
      // in the app's log but not in TALKO: shown, marked, so it is never taken for a posted transfer (09.12)
      out.push({ id: 'log:' + r.id, talkoId: r.talko_id ? String(r.talko_id) : '', fromAccountId: r.from_account_id, toAccountId: r.to_account_id, amount: r.amount, amountTo: r.amount_to,
        description: r.pending_archive ? String(r.description ?? '') : '⚠️ не проведено в TALKO' + (r.description ? ' · ' + r.description : ''), date: r.date });
    }
    return out.sort((a, b) => b.date.localeCompare(a.date));
  }
  api.put('/talko/transfers/:id', h(async (req, res) => {
    const b = z.object({ amount: amount.optional(), amountTo: amount.optional(), description: text(500).optional(), date: isoDate.optional(),
      fromAccountId: z.string().min(1).max(100).optional(), toAccountId: z.string().min(1).max(100).optional() }).parse(req.body);
    const id = String(req.params.id);
    if (id.startsWith('log:')) {
      if (b.fromAccountId || b.toAccountId) await pool.query('UPDATE talko_transfer_log SET from_account_id = COALESCE($3, from_account_id), to_account_id = COALESCE($4, to_account_id) WHERE id = $1 AND user_id = $2', [Number(id.slice(4)), uid(req), b.fromAccountId ?? null, b.toAccountId ?? null]);
      const u = await pool.query('UPDATE talko_transfer_log SET amount = COALESCE($3, amount), amount_to = COALESCE($4, amount_to), description = COALESCE($5, description), op_date = COALESCE($6::date, op_date) WHERE id = $1 AND user_id = $2 AND pending_archive',
        [Number(id.slice(4)), uid(req), b.amount ?? null, b.amountTo ?? null, b.description ?? null, b.date ?? null]);
      if (u.rowCount) return res.json({ ok: true });
      return res.status(409).json({ error: 'not_in_talko', message: 'Цей переказ уже змінюється — спробуйте за хвилину.' });
    }
    const talkoId = id.replace(/^t:/, '');
    await TK.editTransfer(uid(req), talkoId, b);
    TK.forgetTransfers(uid(req));
    await pool.query('UPDATE talko_transfer_log SET amount = COALESCE($3, amount), amount_to = COALESCE($4, amount_to), description = COALESCE($5, description), op_date = COALESCE($6::date, op_date) WHERE talko_id = $1 AND user_id = $2',
      [talkoId, uid(req), b.amount ?? null, b.amountTo ?? null, b.description ?? null, b.date ?? null]);
    if (b.fromAccountId || b.toAccountId) await pool.query('UPDATE talko_transfer_log SET from_account_id = COALESCE($3, from_account_id), to_account_id = COALESCE($4, to_account_id) WHERE talko_id = $1 AND user_id = $2', [talkoId, uid(req), b.fromAccountId ?? null, b.toAccountId ?? null]);
    res.json({ ok: true });
  }));
  api.delete('/talko/transfers/:id', h(async (req, res) => {
    const id = String(req.params.id);
    if (id.startsWith('log:')) {
      // only in the app's list (never reached TALKO): nothing moves in TALKO, the row just goes
      await pool.query('DELETE FROM talko_transfer_log WHERE id = $1 AND user_id = $2', [Number(id.slice(4)), uid(req)]);
      return res.json({ ok: true, talko: false });
    }
    const talkoId = id.replace(/^t:/, '');
    await TK.deleteTransaction(uid(req), talkoId);
    TK.forgetTransfers(uid(req));
    await pool.query('DELETE FROM talko_transfer_log WHERE talko_id = $1 AND user_id = $2', [talkoId, uid(req)]);
    res.json({ ok: true, talko: true });
  }));
  api.get('/talko/transfers', h(async (req, res) => {
    const { year } = z.object({ year: z.string().regex(/^\d{4}$/).optional() }).parse(req.query);
    res.json(await allTransfers(uid(req), year));
  }));
  // the app's own books instead of TALKO (Юрій, 13.12): status, a trial copy with the balance check, the switch
  api.get('/own/status', h(async (req, res) => res.json(await OI.ownStatus(uid(req)))));
  api.post('/own/import', h(async (req, res) => res.json(await OI.importFromTalko(uid(req)))));
  api.post('/own/switch', h(async (req, res) => res.json(await OI.switchToOwn(uid(req)))));
  // 20.12: a new empty database is filled from the Google Drive copy (page /restore); refused when the books are not empty
  api.post('/own/restore', h(async (req, res) => res.json(await OR.restoreFromCopy(uid(req), req.body))));
  // the history of «Деньги ОК» (Юрій, 23.12): a trial run with real figures first, then «Так, перенести»; can be taken out again
  api.post('/own/accounts/:id/archive', h(async (req, res) => {
    const { archived } = z.object({ archived: z.boolean() }).parse(req.body);
    const r = await OWN.archiveAccount(uid(req), String(req.params.id), archived); await BK.markDirty(uid(req)); res.json(r);
  }));
  api.get('/own/old-history', h(async (req, res) => res.json(await OLDH.oldStatus(uid(req)))));
  api.post('/own/old-history/check', h(async (req, res) => res.json(await OLDH.importOld(uid(req), req.body, false))));
  api.post('/own/old-history', h(async (req, res) => { const r = await OLDH.importOld(uid(req), req.body, true); await BK.markDirty(uid(req)); res.json(r); }));
  api.delete('/own/old-history', h(async (req, res) => { const r = await OLDH.removeOld(uid(req)); await BK.markDirty(uid(req)); res.json(r); }));
  // TALKO accounts ФОП / ПВ / Баня fed from the app (Юрій, 14.12): list first, «Так» in the app, then background sync
  api.get('/talko-mirror', h(async (req, res) => res.json({ ...(await MIR.state(uid(req))), plan: await MIR.plan(uid(req)) })));
  api.post('/talko-mirror/enable', h(async (req, res) => res.json(await MIR.enable(uid(req)))));
  api.post('/talko-mirror/sync', h(async (req, res) => { MIR.kick(uid(req)); res.json({ ok: true }); }));

  // ---------- Excel ----------
  const xlsx = (res: Response, name: string, buf: Buffer) => {
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(buf);
  };
  api.get('/export/xlsx', h(async (req, res) => {
    const q = z.object({ from: isoDate, to: isoDate }).parse(req.query);
    xlsx(res, `groshi-ok-${q.from}_${q.to}.xlsx`, await X.exportReportXlsx(uid(req), q.from, q.to));
  }));
  api.get('/import/template.xlsx', h(async (req, res) => xlsx(res, 'groshi-ok-template.xlsx', await X.importTemplateXlsx(uid(req)))));
  const fileSchema = z.object({ filename: text(200).min(1), dataBase64: z.string().min(4).max(15_000_000), tzOffsetMinutes: z.number().int().min(-900).max(900).optional() });
  api.post('/import/excel/preview', h(async (req, res) => {
    const b = fileSchema.parse(req.body);
    res.json(await X.previewImport(uid(req), b.filename, b.dataBase64, b));
  }));
  api.post('/import/excel/commit', h(async (req, res) => {
    const b = fileSchema.extend({ createMissing: z.boolean().default(false), includeDuplicates: z.boolean().default(false) }).parse(req.body);
    res.json(await X.commitImport(uid(req), b.filename, b.dataBase64, b));
  }));

  // ---------- export & audit ----------
  api.get('/export/json', h(async (req, res) => {
    res.setHeader('Content-Disposition', `attachment; filename="groshi-ok-backup-${new Date().toISOString().slice(0, 10)}.json"`);
    res.json(await C.exportAll(uid(req)));
  }));
  api.get('/export/csv', h(async (req, res) => {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="groshi-ok-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(await C.exportCsv(uid(req)));
  }));
  api.get('/audit', h(async (req, res) => res.json(await C.auditLog(uid(req)))));

  // /api/restore: the same page at an address the old service worker never intercepts
  app.get('/api/restore', (_req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.type('html').send(RESTORE_PAGE); });
  app.use('/api', api);
  app.use('/api', (_req, res) => res.status(404).json({ error: 'not_found', message: 'Not found' }));

  // restore page (20.12): pick the Google Drive copy file, it goes to /api/own/restore
  app.get('/restore', (_req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.type('html').send(RESTORE_PAGE); });

  // ---------- static web app ----------
  const here = dirname(fileURLToPath(import.meta.url));
  const webDist = [join(here, '..', '..', 'web', 'dist'), join(here, '..', '..', '..', 'web', 'dist')].find((p) => existsSync(p));
  if (webDist) {
    // the service worker and the page must always be checked for a new version; hashed /assets are immutable
    app.get(['/sw.js', '/'], (req, res, next) => { res.setHeader('Cache-Control', 'no-cache'); next(); });
    app.use('/assets', express.static(join(webDist, 'assets'), { maxAge: '365d', immutable: true }));
    app.use(express.static(webDist, { index: false, maxAge: '1h', setHeaders: (res, p) => { if (p.endsWith('sw.js') || p.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); } }));
    app.get('*', (_req, res) => { res.setHeader('Cache-Control', 'no-cache'); res.sendFile(join(webDist, 'index.html')); });
  }

  // ---------- errors ----------
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof ZodError) return res.status(400).json({ error: 'invalid', message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
    if (err instanceof IntegrationError) return res.status(err.status === 429 ? 429 : err.status >= 500 ? 503 : 400).json({ error: 'integration', message: err.message });
    if (err instanceof MoneyError || err instanceof L.Invalid) return res.status(400).json({ error: 'invalid', message: err.message });
    if (err instanceof L.NotFound) return res.status(404).json({ error: 'not_found', message: err.message });
    if (err?.code === '23505') return res.status(409).json({ error: 'conflict', message: 'Запис з такою назвою вже існує' });
    if (err?.code === '23514' || err?.code === '23503' || err?.code === 'P0001') return res.status(400).json({ error: 'invalid', message: err.message });
    if (err?.type === 'entity.too.large') return res.status(413).json({ error: 'too_large', message: 'Request too large' });
    console.error(err);
    // the error code (e.g. a database code like 42P01) helps find the cause without exposing data
    res.status(500).json({ error: 'server_error', message: 'Внутрішня помилка сервера', code: String(err?.code ?? err?.name ?? '').slice(0, 40), detail: err instanceof TypeError ? String(err.message).slice(0, 160) : undefined });
  });
  return app;
}

const RESTORE_PAGE = `<!doctype html><html lang="uk"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Відновлення «Гроші ОК»</title><style>body{font:17px -apple-system,system-ui,sans-serif;background:#000;color:#fff;max-width:520px;margin:40px auto;padding:0 18px}
.b{display:block;width:100%;padding:14px;border-radius:12px;border:0;background:#0a84ff;color:#fff;font-size:17px;margin-top:16px}.f{color:#aaa;font-size:15px}
pre{white-space:pre-wrap;background:#1c1c1e;padding:12px;border-radius:10px;font-size:14px}</style></head><body>
<h2>Відновлення з копії</h2><p class="f">Оберіть найновіший файл <b>groshi-ok_….json</b> з папки «Гроші ОК — копії» на Google Диску. Спершу увійдіть у застосунок у цьому ж браузері.</p>
<input type="file" id="f" accept=".json,application/json" onchange="document.getElementById('go').click()" style="font-size:20px;padding:12px;border:2px solid #0a84ff;border-radius:10px"><button class="b" id="go">Відновити</button><pre id="out"></pre>
<script>
document.getElementById('go').onclick=async()=>{const o=document.getElementById('out');const file=document.getElementById('f').files[0];
if(!file){o.textContent='Оберіть файл копії';return}o.textContent='Відновлюю…';
try{const txt=await file.text();const r=await fetch('/api/own/restore',{method:'POST',credentials:'same-origin',headers:{'Content-Type':'application/json','X-Requested-With':'groshi-ok'},body:txt});
const j=await r.json().catch(()=>({}));if(r.status===401){o.innerHTML='Спершу увійдіть у застосунок: <a href="/" style="color:#0a84ff">відкрити</a>, потім поверніться сюди.';return}
if(!r.ok){o.textContent='Помилка: '+(j.message||r.status);return}
o.textContent=(j.ok?'✅ Готово, усі залишки збігаються з копією.':'⚠️ Відновлено, але є розбіжності:\\n'+j.mismatches.join('\\n'))+'\\nРахунків: '+j.accounts+', статей: '+j.categories+', операцій: '+j.operations+', переказів: '+j.transfers+', файлів: '+j.files+'\\nКопія від: '+new Date(j.from).toLocaleString('uk-UA');
if(j.ok)o.innerHTML+='<br><a href="/" style="color:#0a84ff">Відкрити застосунок</a>';}catch(e){o.textContent='Помилка: '+e.message}};
</script></body></html>`;
