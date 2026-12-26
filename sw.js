const CACHE = 'medilingua-v112';
const NOTIFY_SUFFIXES = ['-admin-events', '-admin-events-done', '-admin-notify-settings'];

const CORE = [
  './', './manifest.webmanifest', './icon.svg', './icon-192.png', './icon-512.png', './apple-touch-icon.png',
  './assets/fullscreen-control.js?v=1', './assets/fullscreen-control.css?v=1', './assets/fonts.css', './assets/index-CNLlcvpV.css', './assets/index-v77.js?v=10', './assets/ai-check.js?v=1', './assets/patient3d-app-d1.js?v=70', './assets/d1-guard.js', './client/d1-bridge.mjs', './client/sync-client.mjs', './shared/core.mjs', './shared/notify-bridge.mjs', './assets/redesign.js?v=60', './assets/paused-session-indicator.js?v=1', './assets/paused-session-indicator.css?v=1', './assets/notify-panel.js?v=73', './assets/nav-drawer.js', './assets/perf-guard.js', './assets/library-nav.css', './assets/notify-panel.js', './assets/ny-promo.js',
  './assets/redesign.css', './assets/redesign.js',
  './assets/nav-drawer.js?v=68', './assets/ny-promo.js?v=48', './assets/notify-panel.js?v=49', './assets/library-nav.css?v=49',
  './assets/redesign.css?v=49', './assets/redesign.js?v=57',
  './assets/notify-panel.js?v=50', './assets/medical-blue-theme.css?v=3', './assets/medical-blue-fx.js?v=3', './modules/avatar/vendor/three.min.js?v=1', './assets/medical-gltf-loader.js', './assets/medical-meshopt-decoder.js', './assets/aqua-theme.css?v=50', './assets/aqua-site.js?v=52', './assets/aqua-refresh.css?v=60', './assets/aqua-lab-modes.css?v=52', './assets/profile-ad.css?v=55',
  './assets/library-premium-bridge.js', './terms.html', './3d.html',
  './assets/patient-ml058-promo.webp',
  './assets/patient3d-lab-Be_ubL_a.css',
  './audio/lab/reaction-ru.mp3', './audio/lab/reaction-uz.mp3', './audio/lab/reaction-en.mp3', './audio/lab/reaction-de.mp3',
  './assets/patient3d-anime-chibi-cat-pwChtMJO.png', './assets/patient3d-anime-chibi-girl-Dt6JcXHq.png',
  './modules/patient/index.html', './modules/patient/vendor/patient-model.js',
  './modules/patient/vendor/patient-model-lite.js', './modules/patient/vendor/patient-viewer.js',
  './library/reader.html', './library/pdfjs/pdf.min.js', './library/pdfjs/pdf.worker.min.js', './library/pdfjs/LiberationSans-Regular.ttf', './library/pdfjs/LiberationSans-Bold.ttf', './library/pdfjs/LiberationSans-Italic.ttf', './library/pdfjs/LiberationSans-BoldItalic.ttf', './library/reader.js?v=55', './library/reader.css?v=55', './library/aqua-library.css?v=52', './library/aqua-mode.js?v=52', './library/catalog.html', './library/chapters.js', './library/app.js', './library/style.css',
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
  event.waitUntil(
    caches.open(CACHE).then(async (cache) => {
      const hasShell = await cache.match('./');
      /* кеш уже есть — ничего не перекачиваем (без churn); файлы обновятся сами в фоне */
      if (hasShell) return undefined;
      return cache.addAll(CORE).catch(() => undefined);
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((key) => key !== CACHE && key !== CACHE + '-data').map((key) => caches.delete(key)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const method = event.request.method;
  if (method !== 'GET' && method !== 'POST') return;
  const url = new URL(event.request.url);

  /* ---- старый адрес реестра: сервис-воркер НЕ ходит в сеть за профилями (они теперь в D1, мост на странице) ----
     НО очередь уведомлений админки (-admin-events / -admin-events-done / -admin-notify-settings) читает
     внешний Telegram/email-поллер прямо оттуда, и запирать её в кэш означало бы «бот молчит».
     Для этих ключов запрос уходит в настоящую сеть (объединение документов делает мост). */
  if (url.hostname === 'textdb' + '.dev' || url.hostname.endsWith('.textdb' + '.dev')) {
    const NOTIFY_BASE = 'ml777-students-k4x9q2';
    const i = (url.pathname || '').indexOf('/api/data/');
    const dataKey = i === -1 ? '' : decodeURIComponent(url.pathname.slice(i + '/api/data/'.length));
    const isNotifyKey = NOTIFY_SUFFIXES.some((sfx) => dataKey === NOTIFY_BASE + sfx);
    if (isNotifyKey) return; // без respondWith -> браузер делает реальный запрос
    event.respondWith((async () => {
      try { const hit = await caches.match(event.request); if (hit) return hit; } catch (e) {}
      return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' } });
    })());
    return;
  }

  if (url.origin !== self.location.origin) return;

  /* Let the browser handle video range requests directly; do not cache partial responses. */
  if (/\/media\/profile-ad(?:-silent)?\.mp4$/.test(url.pathname)) return;
  /* PDF-книга: мимо SW — браузер сам работает с Range-запросами и HTTP-кэшем
     (кэш SW отдавал бы полный ответ и ломал потоковую загрузку страниц). */
  if (/\.pdf$/i.test(url.pathname)) return;

  /* HTML и runtime библиотеки не должны оставаться старыми навсегда:
     сеть — приоритет, кэш — только offline fallback. Большие data.js
     в этот блок не входят и по-прежнему загружаются только при открытии главы. */
  const SCOPE_PATH = ((self.location.pathname.match(/^(.*\/)/) || ['', '/'])[1] || '/').replace(/\/+$/, '');
  const relPath = (pathname) => (SCOPE_PATH && pathname.indexOf(SCOPE_PATH) === 0 ? pathname.slice(SCOPE_PATH.length) || '/' : pathname);
  const rel = relPath(url.pathname);
  const isHtml = event.request.mode === 'navigate' || /\.html?$/.test(rel) || rel.endsWith('/');
  const isLibraryRuntime = url.pathname.includes('/library/') && url.pathname.endsWith('/app.js');
  const isPremiumBridge = url.pathname.endsWith('/assets/library-premium-bridge.js');
  const isD1Runtime = rel.startsWith('/client/') || rel.startsWith('/shared/')
    || rel.endsWith('/assets/d1-guard.js') || rel.endsWith('/assets/index-v77.js')
    || rel.endsWith('/assets/patient3d-app-d1.js');
  if (isHtml || isLibraryRuntime || isPremiumBridge || isD1Runtime) {
    event.respondWith((async () => {
      try {
        const response = await fetch(event.request);
        if (response && response.ok) {
          const copy = response.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy)).catch(() => undefined);
        }
        return response;
      } catch (e) {
        const cached = await caches.match(event.request);
        if (cached) return cached;
        if (event.request.mode === 'navigate') {
          const shell = await caches.match('./');
          if (shell) return shell;
        }
        return Response.error();
      }
    })());
    return;
  }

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
    // Статические assets: мгновенно из кеша, обновление в фоне.
    return cached || network;
  })());
});
