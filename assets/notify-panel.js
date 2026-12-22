/* Панель уведомлений: тап по колокольчику открывает список объявлений.
   Мгновенно гасит точку, отмечает все объявления прочитанными. */
(function () {
  var SEEN_KEY = 'ml-ann-seen';
  var ANN_URL = 'https://textdb.dev/api/data/ml777-students-k4x9q2-announcements';
  var panel = null;
  var panelOpenedAt = 0;

  function seenIds() {
    try {
      var a = JSON.parse(localStorage.getItem(SEEN_KEY) || '[]');
      return Array.isArray(a) ? a.map(String) : [];
    } catch (e) { return []; }
  }
  function markAllSeen(ids) {
    try { localStorage.setItem(SEEN_KEY, JSON.stringify(ids.map(String))); } catch (e) {}
    clearDots();
  }
  function clearDots() {
    document.querySelectorAll('.bell-btn').forEach(function (b) {
      b.classList.remove('has-new');
      /* React owns this node. Hide it, but never removeChild() a React node:
         removing it here makes the next React render crash the whole page. */
      var d = b.querySelector('.bell-dot');
      if (d) d.style.display = 'none';
      b.setAttribute('aria-label', 'Уведомления');
    });
  }
  function fmtDate(iso) {
    try {
      return new Date(iso).toLocaleString('ru-RU', { day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
    } catch (e) { return ''; }
  }
  function esc(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c];
    });
  }
  function close() {
    document.body.classList.remove('notifications-open');
    if (!panel) return;
    var p = panel; panel = null;
    p.classList.remove('on');
    setTimeout(function () { if (p.parentNode) p.remove(); }, 200);
  }
  function viewportSize() {
    var doc = document.documentElement;
    var visual = window.visualViewport;
    var width = visual && visual.width ? visual.width : (window.innerWidth || doc.clientWidth);
    var height = visual && visual.height ? visual.height : (window.innerHeight || doc.clientHeight);
    /* innerWidth can be wider than the visual viewport when a decorative
       element overflows. Never use that wider value to place a fixed panel. */
    width = Math.min(width, doc.clientWidth || width);
    height = Math.min(height, doc.clientHeight || height);
    return { width: Math.max(320, width), height: Math.max(320, height) };
  }
  function open(bell) {
    if (panel) { close(); return; }
    panel = document.createElement('div');
    panel.className = 'bell-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Уведомления');
    panel.innerHTML =
      '<div class="bp-head"><b>🔔 Уведомления</b><button type="button" class="bp-x" aria-label="Закрыть">×</button></div>' +
      '<div class="bp-body"><div class="bp-load">Загрузка…</div></div>';
    document.body.appendChild(panel);
    document.body.classList.add('notifications-open');
    panelOpenedAt = Date.now();
    var viewport = viewportSize();
    var r = bell.getBoundingClientRect();
    var w = Math.min(340, viewport.width - 24);
    var left = r.right - w;
    left = Math.max(12, Math.min(left, viewport.width - w - 12));
    var top = r.bottom + 10;
    if (top > viewport.height - 140) top = Math.max(12, r.top - 140);
    panel.style.width = w + 'px';
    panel.style.maxWidth = (viewport.width - 24) + 'px';
    panel.style.maxHeight = (viewport.height - 24) + 'px';
    panel.style.left = left + 'px';
    panel.style.right = 'auto';
    panel.style.top = top + 'px';
    requestAnimationFrame(function () {
      if (!panel) return;
      panel.classList.add('on');
      /* Clamp after content is measured, including long announcement lists. */
      var maxTop = Math.max(12, viewport.height - panel.offsetHeight - 12);
      if (top > maxTop) panel.style.top = maxTop + 'px';
    });
    panel.querySelector('.bp-x').addEventListener('click', function (e) { e.stopPropagation(); close(); });
    fetchList();
  }

  async function fetchList() {
    var signal;
    try { if (AbortSignal && AbortSignal.timeout) signal = AbortSignal.timeout(5000); } catch (e) {}
    try {
      var resp = await fetch(ANN_URL, { cache: 'no-store', signal: signal });
      var data = await resp.json();
      var items = [];
      if (Array.isArray(data)) items = data;
      else if (data && typeof data === 'object') {
        items = Object.keys(data).map(function (k) {
          var v = data[k];
          if (v && typeof v === 'object') { if (!v.id) v.id = k; return v; }
          return null;
        }).filter(Boolean);
      }
      items = items.filter(function (x) { return x && x.text; })
        .sort(function (a, b) { return String(b.createdAt || '').localeCompare(String(a.createdAt || '')); })
        .slice(0, 12);
      markAllSeen(items.map(function (x) { return String(x.id); }));
      render(items);
    } catch (e) {
      render([], 'Не удалось загрузить уведомления. Проверьте соединение.');
    }
  }

  function render(items, err) {
    if (!panel) return;
    var pauses = [];
    try {
      var usmle = JSON.parse(localStorage.getItem('ml-paused-usmle-session') || 'null');
      if (usmle && typeof usmle.leftAt === 'number') pauses.push({name:usmle.name || 'USMLE', leftAt:usmle.leftAt});
      var local = JSON.parse(localStorage.getItem('ml-paused-local-tests') || '[]');
      if (Array.isArray(local)) pauses = pauses.concat(local);
    } catch (e) {}
    var personal = pauses.filter(function (pause) { return pause && typeof pause.leftAt === 'number' && Date.now() - pause.leftAt < 600000; }).map(function (pause) {
      var remaining = Math.max(1, Math.ceil((600000 - (Date.now() - pause.leftAt)) / 60000));
      return { text: 'Незавершённый тест «' + String(pause.name || 'Тест').slice(0, 90) + '». Вернитесь в течение ' + remaining + ' мин. После этого незавершённая попытка будет аннулирована; завершённые результаты и XP сохранятся.', createdAt: new Date(pause.leftAt).toISOString(), important: true };
    });
    if (personal.length) { items = personal.concat(items); err = ''; }
    var body = panel.querySelector('.bp-body');
    if (!body) return;
    if (err) { body.innerHTML = '<div class="bp-empty">' + esc(err) + '</div>'; return; }
    if (!items.length) { body.innerHTML = '<div class="bp-empty">Новых уведомлений нет 🎉</div>'; return; }
    body.innerHTML = items.map(function (x) {
      var imp = x.important ? '<span class="bp-imp" aria-label="Важное">★</span>' : '';
      var date = x.createdAt ? '<small class="bp-date">' + esc(fmtDate(x.createdAt)) + '</small>' : '';
      var author = x.author ? '<small class="bp-author">— ' + esc(String(x.author).slice(0, 40)) + '</small>' : '';
      return '<div class="bp-item' + (x.important ? ' imp' : '') + '">' + imp + date +
        '<p class="bell-note">' + esc(x.text) + '</p>' + author + '</div>';
    }).join('');
  }

  window.addEventListener('click', function (e) {
    var bell = e.target && e.target.closest ? e.target.closest('.bell-btn') : null;
    if (bell) { open(bell); return; }
    if (panel && !(e.target.closest && e.target.closest('.bell-panel'))) close();
  }, true);
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
  /* The rotating board can request notifications without inventing a channel
     URL. Use the same visible bell and the same panel as a direct tap. */
  window.addEventListener('ml:notifications', function () {
    var bells = document.querySelectorAll('.bell-btn');
    for (var i = 0; i < bells.length; i += 1) {
      var r = bells[i].getBoundingClientRect();
      if (r.width > 0 && r.height > 0) { open(bells[i]); return; }
    }
    if (bells.length) open(bells[0]);
  });
  window.addEventListener('resize', close);
  window.addEventListener('scroll', function () {
    /* Playwright/touch navigation can scroll the clicked board action into
       view immediately after opening. Do not mistake that for a user scroll. */
    if (panel && Date.now() - panelOpenedAt > 600) close();
  }, true);
})();
