const CACHE_NAME = 'classifield-network-2a0a72ec0c5836d6';
const APP_SHELL = ['/','/index.html','/interface-rebuilt.css?v=20261202-auto-e2ee','/theme-init.js','/app.js','/e2ee.bundle.js','/manifest.webmanifest','/logo.png','/logo-mark.png','/logo-mark-192.png','/logo-mark-512.png'];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))))
  );
  self.clients.claim();
});

// O código da aplicação (HTML, JS e CSS) vem primeiro da rede, para que ninguém fique preso numa versão
// antiga do protocolo E2EE; a cache serve de reserva quando não há ligação. O resto usa a cache primeiro.
const CODE_PATHS = new Set(['/', '/index.html', '/app.js', '/e2ee.bundle.js', '/theme-init.js', '/interface-rebuilt.css']);

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/')) return;
  if (event.request.mode === 'navigate' || CODE_PATHS.has(url.pathname)) {
    event.respondWith(
      fetch(event.request, { cache: 'no-cache' }).then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return response;
      }).catch(() => caches.match(event.request).then((cached) => cached || caches.match('/index.html')))
    );
    return;
  }
  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request))
  );
});
