// claude-proxy service worker: makes the panel installable and opens the shell instantly.
//
// Only the static app is cached. Everything live — /api (incl. the chat stream and the live
// socket), /gateway, /routing, /v1, /healthz — goes straight to the network and is never
// stored: a cached API answer would show stale limits or another session's data.
//
// - hashed build files (/assets/*) are immutable: cache-first;
// - navigations: network-first, falling back to the cached index.html when offline, so a
//   flaky connection still opens the app (the API calls then fail visibly, as they should);
// - icons/manifest: stale-while-revalidate.
const VERSION = 'cp-v1';
const SHELL = '/index.html';
const LIVE = /^\/(api|gateway|routing|v1|healthz)(\/|$)/;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((c) => c.add(new Request(SHELL, { cache: 'reload' }))).catch(() => {}));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== VERSION) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || LIVE.test(url.pathname)) return;

  if (req.mode === 'navigate') {
    event.respondWith((async () => {
      try {
        const res = await fetch(req);
        // keep the freshest shell for offline starts (SPA routes all serve index.html)
        if (res.ok && (res.headers.get('content-type') || '').includes('text/html')) {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(SHELL, copy));
        }
        return res;
      } catch {
        return (await caches.match(SHELL)) || Response.error();
      }
    })());
    return;
  }

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith((async () => {
      const hit = await caches.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
      return res;
    })());
    return;
  }

  event.respondWith((async () => {
    const hit = await caches.match(req);
    const net = fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then((c) => c.put(req, copy)); }
      return res;
    }).catch(() => hit || Response.error());
    return hit || net;
  })());
});
