const CACHE="buzzer-v1";
self.addEventListener("install",e=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(["./","index.html","qrcode.js","manifest.json","icon.svg"])));self.skipWaiting();});
self.addEventListener("fetch",e=>{const u=new URL(e.request.url);
  if(u.pathname.startsWith("/api/"))return;
  e.respondWith(fetch(e.request).then(r=>{const copy=r.clone();caches.open(CACHE).then(c=>c.put(e.request,copy));return r;}).catch(()=>caches.match(e.request)));});
