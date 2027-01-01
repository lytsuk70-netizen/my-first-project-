import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles.css';
import './pullRefresh';
import './noSideways';
import { hookTyping } from './sounds';
import { startSnapshots } from './snapshot';
import { ErrorBoundary, reportError } from './ErrorBoundary';
hookTyping();
// iOS shows :active (the press highlight) only when the page listens to touches
document.addEventListener('touchstart', () => {}, { passive: true });

window.addEventListener('error', (e) => reportError('window', e.error ?? e.message));
window.addEventListener('unhandledrejection', (e) => reportError('promise', (e as PromiseRejectionEvent).reason));
createRoot(document.getElementById('root')!).render(<StrictMode><ErrorBoundary><App /></ErrorBoundary></StrictMode>);
// 01.01.2027: if nothing is on the screen 8 s after start (black screen), open the app again once
setTimeout(() => {
  const root = document.getElementById('root');
  if (root && !root.textContent?.trim() && !sessionStorage.getItem('gok.blank')) { sessionStorage.setItem('gok.blank', '1'); reportError('blank', new Error('empty screen after 8 s')); location.reload(); }
}, 8000);
startSnapshots();

// open instantly from the phone's cache, even when the server is asleep (see public/sw.js)
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  window.addEventListener('load', () => {
    // safety net: if the page came without its styles (stale cache), drop the cache and load fresh once
    const styled = [...document.styleSheets].some((s) => { try { return s.cssRules.length > 20; } catch { return true; } });
    if (!styled && !sessionStorage.getItem('gok.fix')) {
      sessionStorage.setItem('gok.fix', '1');
      Promise.all([caches.keys().then((ks) => Promise.all(ks.map((k) => caches.delete(k)))), navigator.serviceWorker.getRegistrations().then((rs) => Promise.all(rs.map((r) => r.unregister())))])
        .finally(() => location.reload());
      return;
    }
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}

/**
 * New version check: the app opens from the cache, so after an update it would show the old version once more.
 * On start and whenever the app comes back to the screen, compare the page on the server with the running one;
 * if it changed, drop the cached page and reload — the new version appears right away.
 */
const runningScript = (document.querySelector('script[type="module"][src*="/assets/"]') as HTMLScriptElement | null)?.getAttribute('src') ?? '';
let lastCheck = 0;
async function checkForUpdate() {
  if (!runningScript || Date.now() - lastCheck < 30_000) return;
  lastCheck = Date.now();
  try {
    const html = await (await fetch('/?v=' + Date.now(), { cache: 'no-store' })).text();
    const fresh = html.match(/\/assets\/index-[^"']+\.js/)?.[0];
    if (!fresh || fresh === runningScript) return;
    if (sessionStorage.getItem('gok.updated') === fresh) return; // reload at most once per version
    sessionStorage.setItem('gok.updated', fresh);
    // 26.12: the service worker has already fetched the new page in the background (with its files): wait until it is in
    // the phone's cache, then reload — the new version opens from the phone at once, not from the (slow to wake) server.
    // If it is not there in 8 s, drop the old page so the reload takes the new one from the server.
    const inCache = async () => { for (const k of await caches.keys()) { if (!k.startsWith('gok-shell')) continue; const r = await (await caches.open(k)).match('/'); if (r && (await r.text()).includes(fresh)) return true; } return false; };
    let ready = false;
    for (let n = 0; n < 16 && !(ready = await inCache().catch(() => false)); n++) await new Promise((r) => setTimeout(r, 500));
    if (!ready) await caches.keys().then((ks) => Promise.all(ks.filter((k) => k.startsWith('gok-shell')).map((k) => caches.open(k).then((c) => c.delete('/'))))).catch(() => {});
    location.reload();
  } catch { /* offline: keep the cached version */ }
}
if (location.protocol === 'https:') {
  window.addEventListener('load', () => { setTimeout(checkForUpdate, 1500); });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkForUpdate(); });
}

