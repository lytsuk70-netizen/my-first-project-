/**
 * 25.12 Юрій «Довго завантажується»: the app takes about a second to start on the phone (its code is large),
 * and the screen stayed black meanwhile. Now the app keeps a picture of the «Витрати» screen in the phone's
 * cache; the service worker (public/sw.js) puts it into the page, so the screen shows at once and the live
 * app replaces it a moment later. Only the «Витрати» tab is saved, because the app always opens on it.
 */
const SNAP = 'gok-snap';
let timer = 0;

function take() {
  if ((window as unknown as { __gokTab?: string }).__gokTab !== 'expense' || !('caches' in window)) return;
  const root = document.getElementById('root');
  if (!root || !root.querySelector('.m-entry.exp') || root.querySelector('.m-hist, .m-picker-top')) return; // 26.12: never keep a History screen as the start picture
  const copy = root.cloneNode(true) as HTMLElement;
  copy.querySelectorAll('.overlay, .sheet, .m-modal, [class*="toast"], [role="dialog"]').forEach((el) => el.remove());
  const html = copy.innerHTML;
  if (!html || html.length > 4_000_000) return;
  caches.open(SNAP).then((c) => c.put('/__snap', new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }))).catch(() => {});
}

export function startSnapshots() {
  const root = document.getElementById('root');
  if (!root || location.protocol !== 'https:') return;
  new MutationObserver(() => { window.clearTimeout(timer); timer = window.setTimeout(take, 2500); })
    .observe(root, { childList: true, subtree: true, characterData: true });
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') take(); });
}
