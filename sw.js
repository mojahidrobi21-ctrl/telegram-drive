// Telegram Drive service worker — caches the app shell so it installs and
// opens fast/offline. Telegram API calls are never cached.
const CACHE = 'telegram-drive-v2.1';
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
  // Never intercept Telegram API / file downloads.
  if (url.hostname.endsWith('telegram.org')) return;
  if (e.request.method !== 'GET') return;
  e.respondWith(
    caches.match(e.request, { ignoreSearch: true }).then((hit) => {
      const net = fetch(e.request).then((res) => {
        if (res.ok && url.origin === self.location.origin) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      }).catch(() => hit);
      return hit || net;
    })
  );
});

/* Background Sync (Android Chrome): nudge open pages to resume the
   upload queue. The File objects live in the page, so this is a bonus
   wake-up, not a guarantee — resume-after-repick covers the rest. */
self.addEventListener('sync', (e) => {
  if (e.tag === 'td-upload-queue') {
    e.waitUntil(self.clients.matchAll({ includeUncontrolled: true }).then((cs) =>
      cs.forEach((c) => c.postMessage({ type: 'td-sync-queue' }))));
  }
});
