'use strict';
const scope = new URL(self.registration.scope);
const prefix = 'berkas-pribadi-shell-' + scope.pathname + '-';
const cacheName = prefix+'3-pages';
const assets = new Set(['index.html','style.css','core.js','drive.js','app.js','manifest.webmanifest',
  'rabbit-192.png','rabbit-512.png','rabbit-maskable-512.png'].map(name => new URL(name,scope).href));

self.addEventListener('install',event=>event.waitUntil((async()=>{
  const cache=await caches.open(cacheName);
  await cache.addAll([...assets].map(url=>new Request(url,{cache:'reload'})));
  await self.skipWaiting();
})()));
self.addEventListener('activate',event=>event.waitUntil((async()=>{
  const keys=await caches.keys();
  await Promise.all(keys.filter(key=>key.startsWith(prefix)&&key!==cacheName).map(key=>caches.delete(key)));
  await self.clients.claim();
})()));
self.addEventListener('fetch',event=>{
  if(event.request.method!=='GET')return;
  const url=new URL(event.request.url);
  const home=event.request.mode==='navigate' && url.origin===scope.origin &&
    [scope.pathname,scope.pathname+'index.html'].includes(url.pathname);
  if(!home&&!assets.has(url.href))return;
  event.respondWith((async()=>{
    const cache=await caches.open(cacheName);
    return await cache.match(home?new URL('index.html',scope).href:url.href)||fetch(event.request);
  })());
});
