import { createApp } from './app.js';
import { migrate } from './migrate.js';
import { pool } from './db.js';
import { startDbUsage } from './dbUsage.js';
import { startAllTelegram } from './integrations/telegram.js';
import { startMonobankScheduler } from './integrations/monobank.js';
import { startScheduler as startBackups } from './backup.js';
import { startTransferArchiver } from './integrations/transferQueue.js';
import { startTalkoMirror } from './integrations/talkoMirror.js';
import { startClaudeInbox } from './integrations/claudeInbox.js';
import { backfillIbans, startMonoWatch } from './integrations/monoHook.js';
import { startAll as startBankTelegram, startAllBots as startBankBots, startArchiver as startBankArchiver } from './integrations/bankTelegram.js';

// a forgotten promise in a background job must not stop the whole app for Юрій
process.on('unhandledRejection', (e: any) => console.error('[unhandled]', e?.message ?? e));
const port = Number(process.env.PORT ?? 3000);

/** Last start-up problem, shown on /api/health (password masked) so it can be read from a phone. */
export let startError: string | null = null;
function startIntegrations() {
  startDbUsage();
  if (process.env.DISABLE_INTEGRATIONS === 'true') return;
  startAllTelegram().catch((e) => console.error('telegram start failed', e));
  startMonobankScheduler();
  startBankTelegram().catch((e) => console.error('bank telegram start failed', e));
  startBankBots().catch((e) => console.error('bank bot start failed', e));
  startBankArchiver();
  startTransferArchiver();
  startTalkoMirror();
  startClaudeInbox();
  setTimeout(() => backfillIbans().catch((e) => console.error('mono iban backfill', e?.message ?? e)), 30_000);
  startMonoWatch();
  startBackups();
}
// A database problem must not stop the web server: it keeps answering (health shows why) and retries.
async function bootDb(): Promise<void> {
  try {
    await migrate();
    startError = null;
    (globalThis as any).__gokStartError = null;
    startIntegrations();
  } catch (e: any) {
    startError = String(e?.code ? `${e.code} ${e.message || (e?.errors ?? []).map((x: any) => x?.message).join('; ')}` : e?.message ?? e).replace(/\/\/[^@\s]*@/g, '//***@');
    (globalThis as any).__gokStartError = startError;
    console.error('database start failed, retry in 60 s:', startError);
    setTimeout(bootDb, 60_000);
  }
}
await bootDb();
const server = createApp().listen(port, () => console.log(`Гроші ОК: http://localhost:${port}`));

const shutdown = () => server.close(() => pool.end().then(() => process.exit(0)));
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// Render's free plan sleeps after 15 idle minutes and then needs ~50 s to wake. While running, the
// server visits its own public page every 10 minutes so it stays awake (one service fits the free 750 h).
// Only the static page is requested, so the database is not woken.
const selfUrl = process.env.RENDER_EXTERNAL_URL;
if (selfUrl && process.env.KEEP_AWAKE !== 'off') {
  setInterval(() => { fetch(selfUrl + '/manifest.webmanifest', { signal: AbortSignal.timeout(30_000) }).catch(() => {}); }, 10 * 60_000).unref();
}
