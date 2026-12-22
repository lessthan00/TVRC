// Minimal PWA service worker: enables installability without caching stale /api/* or SSE.
const CACHE_NAME = 'tvrc-shell-v1';

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/') || event.request.method !== 'GET') {
    return; // Always go straight to network for APIs and SSE
  }
  event.respondWith(
    fetch(event.request).catch(() => caches.match(event.request))
  );
});
