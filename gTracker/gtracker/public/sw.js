// All In Tracker — service worker
//
// Caches same-origin static assets the first time they're requested,
// rather than a hardcoded file list — Vite's production build gives its
// JS/CSS output hashed, ever-changing filenames (e.g. assets/main-a1b2c3.js),
// so a fixed precache list would silently go stale after every build. This
// cache-first-with-background-refresh strategy adapts automatically: the
// exact files it ends up holding are just whatever a visitor has loaded.
// Firebase Auth/Firestore calls (a different origin) are left alone.

const CACHE_VERSION = 'v2';
const CACHE_NAME = `all-in-tracker-${CACHE_VERSION}`;

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const cached = await cache.match(req);
      const networkFetch = fetch(req).then((res) => {
        if (res.ok) cache.put(req, res.clone());
        return res;
      }).catch(() => cached);
      return cached || networkFetch;
    })
  );
});
