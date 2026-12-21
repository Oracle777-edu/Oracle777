const CACHE = 'medilingua-v22';
const CORE = ['./', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png', './apple-touch-icon.png'];
const HASHED_ASSET = /\/assets\/.*-[A-Za-z0-9_-]{8,}\.[a-z0-9]+$/i;

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(CORE)));
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
  );
  self.clients.claim();
});

async function networkFirst(request) {
  try {
    const response = await fetch(request);
    // Range-ответы (video/audio) и неполные ответы нельзя сохранять в Cache API.
    if (response.status === 200 && !request.headers.has('range')) {
      const cache = await caches.open(CACHE);
      await cache.put(request, response.clone()).catch(() => undefined);
    }
    return response;
  } catch {
    const cached = await caches.match(request);
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const appShell = await caches.match('./');
      if (appShell) return appShell;
    }
    return Response.error();
  }
}

async function cacheFirst(request) {
  const cached = await caches.match(request);
  // Vite filename hash меняется при каждом новом bundle, поэтому повторный
  // сетевой запрос для такого файла не нужен.
  return cached || networkFirst(request);
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  // Запросы к textdb.dev и другим доменам идут напрямую, без кеша.
  if (url.origin !== self.location.origin) return;
  // service worker сам проверяется браузером отдельно; media range — сетью.
  if (url.pathname.endsWith('/sw.js') || event.request.headers.has('range')) return;

  if (HASHED_ASSET.test(url.pathname)) {
    event.respondWith(cacheFirst(event.request));
    return;
  }

  // HTML и остальные файлы обновляем из сети, с кэшем только для офлайна.
  event.respondWith(networkFirst(event.request));
});
