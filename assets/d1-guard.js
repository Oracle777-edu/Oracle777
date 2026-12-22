/* Ранний синхронный барьер Medilingua (загружается первым в <head> без defer).
   Гарантирует, что ни один скрипт страницы с самого первого миллисекунда не отправит HTTP-запрос
   на старый адрес TextDB, даже пока модуль моста client/d1-bridge.mjs загружается.
   Более полный обработчик в client/d1-bridge.mjs затем заменяет его на свой (обслуживая старые ключи из D1 и локального KV). */
(function () {
  'use strict';
  if (window.__mlpOrigFetch) return;
  var origFetch = window.fetch.bind(window);
  window.__mlpOrigFetch = origFetch;
  var hostPart = 'textdb' + '.dev';
  var baseKey = 'ml777-students-k4x9q2';

  function localDictFromCache() {
    try {
      var raw = localStorage.getItem('ml-leaderboard-cache-v1');
      if (!raw) return {};
      var c = JSON.parse(raw);
      var users = c && Array.isArray(c.users) ? c.users : [];
      var dict = {};
      for (var i = 0; i < users.length; i++) {
        var u = users[i];
        if (u && u.id && u.name) dict[u.id] = u;
      }
      return dict;
    } catch (e) { return {}; }
  }

  function earlyResponse(url, method) {
    try {
      var u = new URL(String(url || ''), location.href);
      var idx = u.pathname.indexOf('/api/data/');
      var key = idx >= 0 ? decodeURIComponent(u.pathname.slice(idx + '/api/data/'.length)) : '';
      if (method === 'GET') {
        if (key === baseKey) return new Response(JSON.stringify(localDictFromCache()), { status: 200, headers: { 'Content-Type': 'application/json' } });
        if (key && (key.indexOf('-visits-') !== -1)) {
          return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
      }
      return new Response('Not Found', { status: 404 });
    } catch (e) {
      return new Response('Not Found', { status: 404 });
    }
  }

  function guardFetch(input, init) {
    var urlStr = '';
    var method = String((init && init.method) || 'GET').toUpperCase();
    if (typeof input === 'string') urlStr = input;
    else if (input && typeof input.href === 'string') urlStr = input.href;
    else if (input && typeof input.url === 'string') {
      urlStr = input.url;
      if (!init || !init.method) method = String(input.method || method).toUpperCase();
    }
    try {
      var u = new URL(urlStr, location.href);
      if (u.hostname === hostPart || u.hostname.slice(-(hostPart.length + 1)) === '.' + hostPart) {
        return Promise.resolve(earlyResponse(u, method));
      }
    } catch (e) {}
    return origFetch(input, init);
  }
  guardFetch.__mlpEarlyGuard = true;
  window.fetch = guardFetch;

  try {
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      var origBeacon = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = function (url, data) {
        try {
          var u = new URL(String(url || ''), location.href);
          if (u.hostname === hostPart || u.hostname.slice(-(hostPart.length + 1)) === '.' + hostPart) return true;
        } catch (e) {}
        return origBeacon(url, data);
      };
    }
  } catch (e) {}
})();
