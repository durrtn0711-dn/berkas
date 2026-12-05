'use strict';
const scope = new URL(self.registration.scope);
const prefix = 'berkas-pribadi-shell-' + scope.pathname + '-';
const version = prefix + '2';
const files = ['index.html','style.css','core.js','offline.js','manifest.webmanifest','rabbit-192.png','rabbit-512.png','rabbit-maskable-512.png'];
const urls = new Set(files.map(name => new URL(name,scope).href));

self.addEventListener('install',event => event.waitUntil((async () => {
  const cache = await caches.open(version);
  await cache.addAll([...urls].map(url => new Request(url,{cache:'reload'})));
  await self.skipWaiting();
})()));

self.addEventListener('activate',event => event.waitUntil((async () => {
  const keys = await caches.keys();
  await Promise.all(keys.filter(key => key.startsWith(prefix) && key !== version).map(key => caches.delete(key)));
  await self.clients.claim();
})()));

self.addEventListener('fetch',event => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  const asset = url.origin === scope.origin && urls.has(url.href);
  const home = event.request.mode === 'navigate' && url.origin === scope.origin &&
    (url.pathname === scope.pathname || url.pathname === scope.pathname+'index.html');
  if (!asset && !home) return;
  event.respondWith((async () => {
    const cached = await (await caches.open(version)).match(home ? new URL('index.html',scope).href : url.href);
    return cached || fetch(event.request);
  })());
});
