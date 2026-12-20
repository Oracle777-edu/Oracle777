/* Панель уведомлений: тап по колокольчику открывает список объявлений.
   Мгновенно гасит точку, отмечает все объявления прочитанными. */
(function () {
  var SEEN_KEY = 'ml-ann-seen';
  var ANN_URL = 'https://textdb.dev/api/data/ml777-students-k4x9q2-announcements';
  var panel = null;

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
      var d = b.querySelector('.bell-dot');
      if (d) d.remove();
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
    if (!panel) return;
    var p = panel; panel = null;
    p.classList.remove('on');
    setTimeout(function () { if (p.parentNode) p.remove(); }, 200);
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
    var r = bell.getBoundingClientRect();
    var w = Math.min(340, window.innerWidth - 24);
    panel.style.width = w + 'px';
    var top = r.bottom + 10;
    if (top > window.innerHeight - 140) top = Math.max(12, r.top - 140);
    panel.style.top = top + 'px';
    panel.style.right = Math.max(12, window.innerWidth - Math.min(r.right, window.innerWidth - 12)) + 'px';
    requestAnimationFrame(function () { if (panel) panel.classList.add('on'); });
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
  window.addEventListener('resize', close);
  window.addEventListener('scroll', function () { if (panel) close(); }, true);
})();
