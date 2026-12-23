/**
 * Pull to refresh (Юрій, 10.12): drag any screen down from its top and let go — the app reloads its data in place.
 * Works wherever the list under the finger is already at its top; drags on the calculator
 * and moved category tiles are left alone.
 */
const SKIP = '.m-pad, .m-padtab-wrap, .m-catgrid.editing, input, textarea, select, .sheet';
const NEED = 90;
let start: { x: number; y: number } | null = null;
let pulled = 0;
let tip: HTMLDivElement | null = null;

function scrollerOf(el: Element | null): Element | null {
  for (let e = el; e && e !== document.body; e = e.parentElement) {
    const oy = getComputedStyle(e).overflowY;
    if ((oy === 'auto' || oy === 'scroll') && e.scrollHeight > e.clientHeight + 1) return e;
  }
  return document.scrollingElement;
}
function show(d: number) {
  if (!tip) {
    tip = document.createElement('div');
    tip.style.cssText = 'position:fixed;left:50%;top:calc(env(safe-area-inset-top) + 6px);transform:translateX(-50%);z-index:9999;background:#2c2c2e;color:#fff;font:600 14px -apple-system,system-ui,sans-serif;padding:7px 14px;border-radius:16px;pointer-events:none;transition:opacity .15s';
    document.body.appendChild(tip);
  }
  tip.style.opacity = String(Math.min(1, d / 40));
  tip.textContent = d >= NEED ? '↻ Відпустіть, щоб оновити' : '↓ Потягніть, щоб оновити';
}
function hide() { if (tip) { tip.remove(); tip = null; } shift(0, true); }
// 23.12 Юрій: the screen itself follows the finger a little, so it is clear that the app is refreshing
function shift(px: number, animate = false) {
  const el = document.getElementById('root'); if (!el) return;
  el.style.transition = animate ? 'transform .25s ease-out' : 'none';
  el.style.transform = px > 0 ? `translateY(${px}px)` : '';
}
const damp = (dy: number) => Math.min(120, dy * 0.45);

document.addEventListener('touchstart', (e) => {
  pulled = 0; start = null;
  if (e.touches.length !== 1) return;
  const t = e.target as Element;
  if (t.closest?.(SKIP) || document.querySelector('.m-catgrid.editing')) return;
  const s = scrollerOf(t);
  if (s && s.scrollTop > 0) return;
  start = { x: e.touches[0].clientX, y: e.touches[0].clientY };
}, { passive: true });

document.addEventListener('touchmove', (e) => {
  if (!start) return;
  const dy = e.touches[0].clientY - start.y, dx = Math.abs(e.touches[0].clientX - start.x);
  if (dy <= 0 || dx > dy) { pulled = 0; hide(); if (dx > 20) start = null; return; }
  pulled = dy;
  if (dy > 15) { show(dy); shift(damp(dy)); }
}, { passive: true });

document.addEventListener('touchend', () => {
  const go = start && pulled >= NEED;
  start = null; pulled = 0;
  if (!go) { hide(); return; }
  if (tip) tip.textContent = '↻ Оновлюю…';
  shift(56, true); // stays down while refreshing
  // 21.12 Юрій: no full reload (black screen) — the app refreshes its data on the same page; reload only outside the app screens
  const r = (window as any).__gokRefresh as undefined | (() => Promise<void>);
  if (!r) { setTimeout(() => location.reload(), 150); return; }
  navigator.serviceWorker?.getRegistration?.().then((g) => g?.update()).catch(() => {});
  Promise.race([r(), new Promise((ok) => setTimeout(ok, 8000))]).finally(() => setTimeout(hide, 300));
}, { passive: true });
document.addEventListener('touchcancel', () => { start = null; pulled = 0; hide(); }, { passive: true });
