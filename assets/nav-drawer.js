/* Гамбургер-ящик разделов (как в Telegram):
   — профиль первым рядом;
   — раздел → субраздел → минираздел, аккуратно сворачиваются/разворачиваются;
   — служебные строки: Админ-панель, Оплата, Условия пользования;
   — ящик открывается по бургеру и закрывается, когда не нужен. */
(function () {
  var raf = 0, busy = false, booksLoaded = false;
  var LABEL = { dashboard:'Главная', usmle:'USMLE', books:'Книги', fsp:'FSP', german:'Языки', planner:'План', profile:'Профиль' };
  var TREE = {
    usmle: ['Путь', 'Обзор', 'Обучение', 'Банк вопросов', 'Мои тесты', 'Ошибки', 'Статистика'],
    fsp: ['Лёгкий старт', 'Обзор', 'Кейсы FSP', 'Фразы', 'Глоссарий', 'Vokabeltest', 'Тесты', 'Советы'],
    german: [
      { t: 'Немецкий', c: ['Смешанный', 'Словарь', 'Артикли', 'Грамматика', 'Аудирование'] },
      { t: 'Медицинский английский' },
      { t: 'Общий английский' },
      { t: 'IELTS', c: ['Writing Task 1 (Academic)', 'Writing Task 1 (General Training)'] },
      { t: 'Русский язык', c: ['Перевод', 'Грамматика', 'Чтение', 'Аудирование', 'Смешанные'] }
    ]
  };

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function burger() { return document.getElementById('navBurger'); }
  function open() {
    document.body.classList.add('nav-open');
    var b = burger(); if (b) b.setAttribute('aria-expanded', 'true');
  }
  function close() {
    document.body.classList.remove('nav-open');
    var b = burger(); if (b) b.setAttribute('aria-expanded', 'false');
  }
  function toggle() { document.body.classList.contains('nav-open') ? close() : open(); }

  /* ---- движок навигации: разделы приложения и их вкладки ---- */
  function visibleButtons() {
    var out = [], all = document.querySelectorAll('button, [role="button"]');
    for (var i = 0; i < all.length; i++) {
      var el = all[i], r = el.getBoundingClientRect();
      if (r.width < 4 || r.height < 4) continue;
      /* не берём кнопки закрытого ящика — остальные кликаем даже ниже экрана */
      if (el.closest('.bottom-nav, .nav-overlay')) continue;
      out.push(el);
    }
    return out;
  }
  function clickText(txt, ms) {
    return new Promise(function (resolve) {
      var t0 = Date.now();
      (function tryOnce() {
        var best = null;
        var all = document.querySelectorAll('button, [role="button"], summary');
        for (var i = 0; i < all.length; i++) {
          var el = all[i], r = el.getBoundingClientRect();
          if (r.width < 4 || r.height < 4) continue;
          if (el.closest('.bottom-nav, .nav-overlay')) continue;
          var t = (el.textContent || '').replace(/\s+/g, ' ').trim();
          if (t === txt || t.indexOf(txt) === 0) { best = el; break; }
        }
        if (best) {
          best.click();
          try { best.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) {}
          resolve(true); return;
        }
        if (Date.now() - t0 > (ms || 1600)) { resolve(false); return; }
        setTimeout(tryOnce, 120);
      })();
    });
  }
  function goSection(id) {
    var label = LABEL[id], items = document.querySelectorAll('.bottom-nav-item'), target = null;
    for (var i = 0; i < items.length; i++) {
      if ((items[i].textContent || '').replace(/\s+/g, ' ').trim().indexOf(label) === 0) { target = items[i]; break; }
    }
    if (!target && items.length) target = items[{ dashboard:0, usmle:1, books:2, fsp:3, german:4, planner:5, profile:6 }[id] || 0];
    if (target) target.click();
  }
  function goChapter(n) {
    var url = './library/catalog.html#ch=' + n, t0 = Date.now();
    (function tryGo() {
      var f = document.querySelector('iframe');
      if (f) {
        try {
          var loc = f.contentWindow && f.contentWindow.location;
          if (loc) {
            if (/chapter-/.test(loc.href || '')) return;           /* уже внутри главы */
            if (/catalog\.html/.test(loc.href || '')) {
              if ((loc.hash || '').indexOf('ch=') < 0) loc.hash = 'ch=' + n;  /* hashchange → редирект */
              else if ((loc.hash || '').indexOf('ch=' + n) >= 0) return;
            } else if ((loc.href || '').indexOf('about:blank') === 0 || !loc.href) {
              f.src = url;
            } else {
              loc.replace(url);
            }
            if (Date.now() - t0 < 5000) setTimeout(tryGo, 250);
            return;
          }
        } catch (e) {}
        f.src = url;
        return;
      }
      if (Date.now() - t0 < 5000) setTimeout(tryGo, 150);
    })();
  }
  async function run(spec) {
    if (busy) return;
    busy = true;
    try {
      close();
      await sleep(160);
      if (spec.x === 'terms') { window.open('./terms.html', '_blank', 'noopener'); return; }
      if (spec.x === 'admin') { goSection('profile'); await sleep(650); await clickText('Админ-панель'); return; }
      if (spec.x === 'theme') { goSection('profile'); await sleep(650); await clickText('Оформление и цвета', 2500); return; }
      if (spec.x === 'premium') { goSection('profile'); await sleep(650); await clickText('Оформить Premium', 2500); return; }
      goSection(spec.sec);
      await sleep(600);
      if (spec.ch) { goChapter(spec.ch); return; }
      if (spec.lang) { await clickText(spec.lang); await sleep(450); }
      if (spec.tab) await clickText(spec.tab);
    } catch (e) {} finally { busy = false; }
  }

  /* ---- строки дерева ---- */
  function subRow(text, spec, lvl) {
    var d = document.createElement('button');
    d.type = 'button';
    d.className = 'drawer-sub lvl' + lvl;
    d.innerHTML = '<span>' + text + '</span>';
    d.addEventListener('click', function (e) { e.stopPropagation(); run(spec); });
    return d;
  }
  function xrow(icon, text, spec) {
    var d = document.createElement('button');
    d.type = 'button';
    d.className = 'drawer-xrow';
    d.innerHTML = '<span class="x-ico" aria-hidden="true">' + icon + '</span><span>' + text + '</span>';
    d.addEventListener('click', function (e) {
      e.stopPropagation();
      /* окно условий — синхронно в жесте пользователя, иначе браузер заблокирует попап */
      if (spec.x === 'terms') { close(); window.open('./terms.html', '_blank', 'noopener'); return; }
      run(spec);
    });
    return d;
  }
  function sectionItem(id) {
    var items = document.querySelectorAll('.bottom-nav-item');
    for (var i = 0; i < items.length; i++) {
      if ((items[i].textContent || '').replace(/\s+/g, ' ').trim().indexOf(LABEL[id]) === 0) return items[i];
    }
    return null;
  }

  function buildTree() {
    var nav = document.querySelector('.bottom-nav');
    if (!nav) return;
    nav.querySelectorAll('.drawer-children').forEach(function (n) { n.remove(); });
    nav.querySelectorAll('.drawer-chev').forEach(function (n) { n.remove(); });
    nav.querySelectorAll('.drawer-sep, .drawer-xrow').forEach(function (n) { n.remove(); });

    Object.keys(TREE).forEach(function (id) {
      var item = sectionItem(id), kids = TREE[id];
      if (!item || !kids || !kids.length) return;
      var box = document.createElement('div');
      box.className = 'drawer-children';
      kids.forEach(function (kid) {
        if (typeof kid === 'string') {
          box.appendChild(subRow(kid, { sec: id, tab: kid }, 1));
        } else if (kid.ch) {
          /* глава книги → каталог с глубоким переходом */
          box.appendChild(subRow(kid.t, { sec: id, ch: kid.ch }, 1));
        } else {
          box.appendChild(subRow(kid.t, { sec: id, lang: kid.t }, 1));
          if (kid.c && kid.c.length) {
            var nb = document.createElement('div');
            nb.className = 'drawer-children lvl2';
            kid.c.forEach(function (t) { nb.appendChild(subRow(t, { sec: id, lang: kid.t, tab: t }, 2)); });
            box.appendChild(nb);
          }
        }
      });
      var chev = document.createElement('span');
      chev.className = 'drawer-chev';
      chev.setAttribute('role', 'button');
      chev.setAttribute('aria-label', 'Подразделы: ' + LABEL[id]);
      chev.textContent = '›';
      chev.addEventListener('click', function (e) {
        e.stopPropagation(); e.preventDefault();
        box.classList.toggle('open');
        chev.classList.toggle('open');
      });
      item.appendChild(chev);
      item.insertAdjacentElement('afterend', box);
    });

    var sep = document.createElement('div');
    sep.className = 'drawer-sep';
    nav.appendChild(sep);
    nav.appendChild(xrow('⚙', 'Админ-панель', { x: 'admin' }));
    nav.appendChild(xrow('💳', 'Оплата', { x: 'premium' }));
    nav.appendChild(xrow('🎨', 'Оформление и цвета', { x: 'theme' }));
    nav.appendChild(xrow('📄', 'Условия пользования', { x: 'terms' }));
  }

  function loadBooks() {
    if (booksLoaded) return;
    booksLoaded = true;
    fetch('./library/chapters.js')
      .then(function (r) { return r.ok ? r.text() : Promise.reject(); })
      .then(function (src) {
        var arr = new Function(src + ';return libraryChapters;')();
        TREE.books = arr.map(function (row) { return { t: row[3] + '. ' + row[0], ch: row[3] }; });
        buildTree();
      })
      .catch(function () {});
  }

  /* ---- тема прямо в ящике: светлая / тёмная / системная ---- */
  function currentMode() {
    try {
      var m = localStorage.getItem('ml-theme-mode');
      if (m === 'system' || m === 'light' || m === 'dark') return m;
    } catch (e) {}
    return document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
  }
  function updateThemeBtns(mode) {
    document.querySelectorAll('.drawer-theme button').forEach(function (b) {
      b.classList.toggle('active', b.dataset.mode === mode);
    });
  }
  function applyTheme(mode) {
    try { localStorage.setItem('ml-theme-mode', mode); } catch (e) {}
    var dark = mode === 'dark' || (mode === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
    var t = dark ? 'dark' : 'light';
    document.documentElement.dataset.theme = t;
    try {
      var p = JSON.parse(localStorage.getItem('ml-profile') || '{}');
      if (p.theme !== t) { p.theme = t; localStorage.setItem('ml-profile', JSON.stringify(p)); }
    } catch (e) {}
    updateThemeBtns(mode);
  }
  function buildThemeRow(nav) {
    if (document.querySelector('.drawer-theme')) return;
    var row = document.createElement('div');
    row.className = 'drawer-theme';
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', 'Тема оформления');
    [['light', '☀️', 'Светлая'], ['dark', '🌙', 'Тёмная'], ['system', '🖥', 'Системная']].forEach(function (t) {
      var b = document.createElement('button');
      b.type = 'button';
      b.dataset.mode = t[0];
      b.innerHTML = '<span class="t-ico" aria-hidden="true">' + t[1] + '</span><span>' + t[2] + '</span>';
      b.addEventListener('click', function (e) { e.stopPropagation(); applyTheme(t[0]); });
      row.appendChild(b);
    });
    var sep = nav.querySelector('.drawer-sep');
    if (sep) nav.insertBefore(row, sep);
    else nav.appendChild(row);
    updateThemeBtns(currentMode());
  }

  function init() {
    if (raf) return;
    raf = requestAnimationFrame(function () {
      raf = 0;
      var header = document.querySelector('.mobile-header');
      if (header && !burger()) {
        var b = document.createElement('button');
        b.id = 'navBurger';
        b.className = 'nav-burger';
        b.type = 'button';
        b.setAttribute('aria-label', 'Меню разделов');
        b.setAttribute('aria-expanded', 'false');
        b.innerHTML = '<span></span><span></span><span></span>';
        header.appendChild(b);
        b.addEventListener('click', function (e) { e.stopPropagation(); toggle(); });
      }
      var nav = document.querySelector('.bottom-nav');
      if (nav) {
        /* профиль — всегда первый ряд */
        var dp = document.querySelector('.drawer-profile');
        var sideP = document.querySelector('.side-profile');
        if (!dp && sideP) {
          dp = document.createElement('div');
          dp.className = 'drawer-profile';
          dp.setAttribute('role', 'button');
          dp.setAttribute('tabindex', '0');
          dp.innerHTML = sideP.innerHTML;
          dp.addEventListener('click', function () { run({ sec: 'profile' }); });
        }
        if (dp && nav.firstChild !== dp) nav.insertBefore(dp, nav.firstChild);
        /* переключатель темы — над служебными строками */
        buildThemeRow(nav);
        /* дерево подразделов (перестраивается, если React его снёс) */
        if (!nav.querySelector('.drawer-children') && !nav.querySelector('.drawer-xrow')) buildTree();
      }
      var host = document.querySelector('.app-shell') || document.body;
      var ov = document.querySelector('.nav-overlay');
      if (!ov) {
        ov = document.createElement('div');
        ov.className = 'nav-overlay';
        ov.addEventListener('click', close);
        host.appendChild(ov);
      } else if (ov.parentElement !== host) {
        host.appendChild(ov);
      }
      loadBooks();
    });
  }

  /* сообщение из библиотеки: «Оформить Premium» внутри конспекта */
  window.addEventListener('message', function (e) {
    if (e.data && e.data.ml === 'premium') run({ x: 'premium' });
  });
  /* новогодний баннер/тариф → открыть окно Premium */
  window.addEventListener('ml:premium', function () { run({ x: 'premium' }); });
  /* системная тема следует за настройкой устройства */
  try {
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    var onSys = function () { if (currentMode() === 'system') applyTheme('system'); };
    if (mq.addEventListener) mq.addEventListener('change', onSys);
    else if (mq.addListener) mq.addListener(onSys);
    if (currentMode() === 'system') applyTheme('system');
  } catch (e) {}
  /* приложение сменило тему из настроек — обновляем активную кнопку */
  try {
    new MutationObserver(function () { updateThemeBtns(currentMode()); })
      .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  } catch (e) {}

  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') close(); });
  document.addEventListener('click', function (e) {
    if (e.target.closest && e.target.closest('.bottom-nav-item')) close();
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
  try {
    new MutationObserver(init).observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) {}
})();
