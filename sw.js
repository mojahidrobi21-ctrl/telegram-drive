// Telegram Drive service worker v2.2 — NETWORK-FIRST app shell so
// updates reach iOS home-screen apps reliably; cache is only an
// offline fallback. Telegram API calls are never intercepted.
const CACHE = 'telegram-drive-v2.2';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'manifest.webmanifest',
  'icons/icon.svg'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (url.hostname.endsWith('telegram.org')) return;
  if (e.request.method !== 'GET') return;
  if (url.origin !== self.location.origin) return;
  // Network first: always try fresh HTML/JS/CSS so a new version is
  // picked up on the next open; fall back to cache when offline.
  e.respondWith(
    fetch(e.request).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
      }
      return res;
    }).catch(() =>
      caches.match(e.request, { ignoreSearch: true })
        .then((hit) => hit || caches.match('index.html')))
  );
});

/* Background Sync (Android Chrome): nudge open pages to resume the
   upload queue. Bonus wake-up, not a guarantee. */
self.addEventListener('sync', (e) => {
  if (e.tag === 'td-upload-queue') {
    e.waitUntil(self.clients.matchAll({ includeUncontrolled: true }).then((cs) =>
      cs.forEach((c) => c.postMessage({ type: 'td-sync-queue' }))));
  }
});
