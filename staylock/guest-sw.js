// StayLock guest key + admin app: keep the pages working with no internet.
// Network first (always the newest page), saved copy when offline.
const CACHE = 'staylock-guest-v31';
const KEEP = ['./guest.html', './guest.webmanifest', './guest-icon-192.png', './admin.html', './staylock-logo.svg', './staylock-icon-192.png', 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(KEEP).catch(() => {})));
  self.skipWaiting();
});
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => {
  const r = e.request;
  if (r.method !== 'GET' || /supabase\.co\//.test(r.url)) return; // live data is never cached
  // the page itself always comes fresh from the internet (no stale browser copy); the saved copy is only for offline
  const fresh = r.mode === 'navigate' || /(guest|admin)\.html/.test(r.url) ? fetch(r.url, { cache: 'no-store' }) : fetch(r);
  e.respondWith(fresh.then((res) => {
    if (res.ok || res.type === 'opaque') { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(r, copy)); }
    return res;
  }).catch(() => caches.match(r, { ignoreSearch: true }).then((m) => m || caches.match(/admin\.html/.test(r.url) ? './admin.html' : './guest.html'))));
});
