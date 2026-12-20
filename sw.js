const CACHE = 'medilingua-v42';
const CORE = [
  './', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png', './apple-touch-icon.png',
  './assets/fonts.css', './assets/index-CNLlcvpV.css', './assets/index-library-v2.js',
  './assets/nav-drawer.js', './assets/perf-guard.js', './assets/library-nav.css', './assets/ny-promo.js',
  './terms.html',
  './library/catalog.html', './library/chapters.js', './library/app.js', './library/style.css',
  './library/index.html',
  './library/chapter-2/app.js', './library/chapter-2/style.css',
  './library/chapter-3/app.js', './library/chapter-3/style.css',
  './library/chapter-4/app.js', './library/chapter-4/style.css',
  './library/chapter-5/app.js', './library/chapter-5/style.css',
  './library/chapter-6/app.js', './library/chapter-6/style.css',
  './library/chapter-7/app.js', './library/chapter-7/style.css',
  './library/chapter-8/app.js', './library/chapter-8/style.css',
  './library/chapter-9/app.js', './library/chapter-9/style.css',
  './library/chapter-10/app.js', './library/chapter-10/style.css',
  './library/chapter-11/app.js', './library/chapter-11/style.css',
  './library/chapter-12/app.js', './library/chapter-12/style.css',
  './library/chapter-13/app.js', './library/chapter-13/style.css'
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(CORE)).catch(() => undefined));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  event.respondWith((async () => {
    const cached = await caches.match(event.request);
    const network = fetch(event.request)
      .then((response) => {
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy)).catch(() => undefined);
        }
        return response;
      })
      .catch(() => cached || (event.request.mode === 'navigate' ? caches.match('./') : Response.error()));
    // мгновенно из кеша (если есть), обновление уходит в фон
    return cached || network;
  })());
});
