/*
 * «Гроші ОК» offline shell: the app opens at once from the phone's cache, even while the free
 * server is asleep or there is no network. The cached copy is refreshed in the background.
 * API calls (/api/…) are never cached here — the app keeps its own data cache and sync queue.
 *
 * A page is put into the cache only together with every /assets/ file it needs, and the page is
 * served from the cache only when all of them are there — otherwise a new version could open
 * without its styles (v1 had that bug).
 */
const CACHE = 'gok-shell-v104';
// the last picture of the «Витрати» screen, saved by the app (snapshot.ts); kept across versions
const SNAP = 'gok-snap';
// app icons and the category pictures (public/cat) — kept on the phone so everything shows without internet
const STATIC = [...['coin','register','arpeggio','click','drop','wood','swoosh','pingpong','bubble','tap','tick','key','trash','crumple','pop','erase','dot'].map((n) => '/snd/' + n + '.wav'), '/manifest.webmanifest', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/favicon-32.png', '/icon.svg',
  '/cat/audi.png', '/cat/g41.png', '/cat/kafe.png', '/cat/produkty.png', '/cat/produkty.svg', '/cat/pv3.png', '/cat/tvaryny.png', '/cat/zeekr.png', '/cat/do-angliyska.png', '/cat/do-blago.png', '/cat/do-borzhnyky.png', '/cat/do-dim.png', '/cat/do-fop.png', '/cat/do-g21a.png', '/cat/do-garazh41.png', '/cat/do-hobi.png', '/cat/do-investytsii.png', '/cat/do-komertsiya4.png', '/cat/do-kontent.png', '/cat/do-lif.png', '/cat/do-odyag.png', '/cat/do-osvita.png', '/cat/do-parking12.png', '/cat/do-podarunky.png', '/cat/do-podatky.png', '/cat/do-pv5.png', '/cat/do-saientologiya.png', '/cat/do-simya.png', '/cat/do-transport.png', '/cat/do-vidpochynok.png', '/cat/do-vulytsia.png', '/cat/do-zdorovya.png', '/cat/do-zkz.png'];

const assetsOf = (html) => [...new Set(html.match(/\/assets\/[^"'\s)>]+/g) || [])];

async function hasAll(cache, html) {
  for (const u of assetsOf(html)) if (!(await cache.match(u))) return false;
  return true;
}

/** Cache a fresh page together with its assets; the page goes in last. */
async function storePage(cache, resp) {
  const html = await resp.clone().text();
  await Promise.all(assetsOf(html).map(async (u) => {
    if (await cache.match(u)) return;
    const r = await fetch(u);
    if (!r.ok) throw new Error('asset ' + u);
    await cache.put(u, r);
  }));
  await cache.put('/', new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
}

self.addEventListener('install', (e) => {
  e.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.all(STATIC.map((u) => cache.add(u).catch(() => {})));
    const r = await fetch('/', { cache: 'no-store' }).catch(() => null);
    if (r && r.ok) await storePage(cache, r).catch(() => {});
    await self.skipWaiting();
  })());
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== CACHE && k !== SNAP).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin || url.pathname.startsWith('/api/') || url.pathname === '/restore') return;

  if (req.mode === 'navigate') {
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match('/');
      const fresh = fetch('/', { cache: 'no-store' }).then(async (r) => { if (r.ok) await storePage(cache, r.clone()).catch(() => {}); return r; }).catch(() => null);
      if (cached) {
        const html = await cached.clone().text();
        if (await hasAll(cache, html)) {
          e.waitUntil(fresh);
          // 25.12 Юрій «Довго завантажується»: show the last «Витрати» screen at once, while the app itself starts
          const snap = await caches.open(SNAP).then((c) => c.match('/__snap')).then((r) => r ? r.text() : '').catch(() => '');
          if (!snap || !html.includes('<div id="root"></div>')) return cached;
          return new Response(html.replace('<div id="root"></div>', '<div id="root">' + snap + '</div>'), { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
        }
      }
      return (await fresh) || cached || new Response('Немає зв’язку', { status: 503 });
    })());
    return;
  }
  // built files have content hashes in their names: cache forever
  if (url.pathname.startsWith('/assets/') || url.pathname.startsWith('/cat/') || STATIC.includes(url.pathname)) {
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      const cached = await cache.match(url.pathname);
      if (cached) return cached;
      const r = await fetch(req);
      if (r.ok) cache.put(url.pathname, r.clone());
      return r;
    })());
  }
});
