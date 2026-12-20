/* Приостановка всех интервалов, пока вкладка скрыта.
   Каждая открытая вкладка прекращает опрашивать бэкенд (textdb),
   на 100+ пользователях это в разы снижает нагрузку и ускоряет сайт. */
(function () {
  try {
    var realSet = window.setInterval.bind(window);
    var realClear = window.clearInterval.bind(window);
    var seq = 0;
    var meta = Object.create(null); /* wrapped id -> {fn, delay, real|null} */

    window.setInterval = function (fn, delay) {
      var id = ++seq;
      meta[id] = { fn: fn, delay: delay, real: document.hidden ? null : realSet(fn, delay) };
      return id;
    };
    window.clearInterval = function (id) {
      var m = meta[id];
      if (!m) { if (id) realClear(id); return; }
      if (m.real != null) realClear(m.real);
      delete meta[id];
    };
    function setHidden(hidden) {
      for (var k in meta) {
        var m = meta[k];
        if (hidden) {
          if (m.real != null) { realClear(m.real); m.real = null; }
        } else if (m.real == null) {
          m.real = realSet(m.fn, m.delay);
        }
      }
    }
    document.addEventListener('visibilitychange', function () { setHidden(document.hidden); });
  } catch (e) { /* не мешаем работе сайта */ }
})();
