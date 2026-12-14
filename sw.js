const CACHE = 'squash-scorer-v29';
const SHELL = [
  './', './index.html', './config.js', './scorer.js', './styles.css', './icon-192.png', './icon-512.png', './manifest.webmanifest', './court-art.png', './LICENSE.txt',
];
const assetURLs = new Set(SHELL.map(path => new URL(path, self.registration.scope).href));

self.addEventListener('install', event => {
  event.waitUntil(caches.open(CACHE).then(cache => cache.addAll(SHELL.map(path => new Request(path, { cache: 'reload' })))));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) {
      if (key.startsWith('squash-scorer-') && key !== CACHE) await caches.delete(key);
    }
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  url.search = '';
  if (!assetURLs.has(url.href)) return;
  event.respondWith(caches.open(CACHE).then(async cache => await cache.match(url.href) ?? fetch(request)));
});
self.addEventListener('message', event => {
  if (event.data?.type !== 'CHECK_CACHE' || !event.ports[0]) return;
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    const assets = await Promise.all(SHELL.map(path => cache.match(path)));
    event.ports[0].postMessage({ type: assets.every(Boolean) ? 'OFFLINE_READY' : 'CACHE_INCOMPLETE' });
  })());
});
