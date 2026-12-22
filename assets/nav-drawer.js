/* Гамбургер-ящик разделов (как в Telegram):
   — профиль первым рядом;
   — раздел → субраздел → минираздел, аккуратно сворачиваются/разворачиваются;
   — служебные строки: Админ-панель, Оплата, Условия пользования;
   — ящик открывается по бургеру и закрывается, когда не нужен. */
(function () {
  var raf = 0, busy = false, booksLoaded = false;
  var NY_DEADLINE = Date.parse('2027-01-03T00:00:00+05:00'); /* новогодняя акция до конца 2 января */
  var nyActive = Date.now() < NY_DEADLINE;
  var LABEL = { dashboard:'Главная', usmle:'USMLE', books:'Библиотека', fsp:'FSP', german:'Языки', planner:'План', profile:'Профиль' };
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
  /* плавный переход страницы при выборе раздела */
  function animatePage() {
    var m = document.querySelector('.main-content');
    if (!m) return;
    m.classList.remove('nav-enter');
    void m.offsetWidth;
    m.classList.add('nav-enter');
    setTimeout(function () { m.classList.remove('nav-enter'); }, 500);
  }
  /* мгновенная «маска» при открытии окна оплаты — без перелистывания профиля */
  function showMask() {
    if (document.querySelector('.ny-mask')) return;
    var d = document.createElement('div');
    d.className = 'ny-mask';
    d.innerHTML = '<div class="ny-mask-in"><span class="ny-mask-ico">🎄</span><b>Открываем оплату…</b></div>';
    document.body.appendChild(d);
    requestAnimationFrame(function () { d.classList.add('on'); });
  }
  function hideMask() {
    var d = document.querySelector('.ny-mask');
    if (d) { d.classList.remove('on'); setTimeout(function () { d.remove(); }, 260); }
  }

  function open3D() {
    /* Keep the original app open in the opener tab so its Premium modal still works. */
    var win = window.open('./3d.html', '_blank');
    if (!win) { window.location.href = './3d.html'; return; }
    try { win.focus(); } catch (e) {}
  }

  async function run(spec) {
    if (busy) return;
    busy = true;
    try {
      close();
      if (spec.x === '3d') { open3D(); return; }
      await sleep(160);
      if (spec.x === 'terms') { window.open('./terms.html', '_blank', 'noopener'); return; }
      if (spec.x === 'admin') { goSection('profile'); await sleep(650); await clickText('Админ-панель'); return; }
      if (spec.x === 'theme') { openStyleModal(); return; }
      if (spec.x === 'premium') {
        showMask();
        goSection('profile');
        await clickText('Оформить Premium', 3000);
        var t0 = Date.now();
        while (!document.querySelector('.pay-modal') && Date.now() - t0 < 4500) await sleep(120);
        await sleep(180);
        hideMask();
        return;
      }
      goSection(spec.sec);
      animatePage();
      await sleep(600);
      if (spec.ch) { goChapter(spec.ch); return; }
      if (spec.lang) { await clickText(spec.lang); await sleep(450); }
      if (spec.tab) await clickText(spec.tab);
    } catch (e) { hideMask(); } finally { busy = false; }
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
  function drawer3DRow() {
    var d = document.createElement('button');
    d.type = 'button';
    d.className = 'drawer-xrow drawer-3d-promo';
    d.innerHTML = '<span class="x-ico drawer-3d-icon" aria-hidden="true"><img src="./assets/patient-ml058-promo.webp" alt=""></span><span><b>Clinical Patient Lab</b><small>Пациент ML-058 · Premium</small></span>';
    d.addEventListener('click', function (e) { e.stopPropagation(); run({ x: '3d' }); });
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
    nav.querySelectorAll('.drawer-sep, .drawer-xrow, .drawer-ny, .drawer-theme').forEach(function (n) { n.remove(); });

    /* цветной чип у всех разделов — даже если у них нет подразделов */
    Object.keys(LABEL).forEach(function (id) {
      var el = sectionItem(id);
      if (el) el.dataset.sec = id;
    });
    Object.keys(TREE).forEach(function (id) {
      var item = sectionItem(id), kids = TREE[id];
      if (!item) return;
      if (!kids || !kids.length) return;
      var box = document.createElement('div');
      box.className = 'drawer-children';
      kids.forEach(function (kid) {
        if (typeof kid === 'string') {
          box.appendChild(subRow(kid, { sec: id, tab: kid }, 1));
        } else if (kid.book) {
          box.appendChild(subRow(kid.t, { sec: id }, 1));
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
      chev.setAttribute('tabindex', '0');
      chev.setAttribute('aria-expanded', 'false');
      chev.setAttribute('aria-label', 'Подразделы: ' + LABEL[id]);
      chev.textContent = '›';
      function toggleSubmenu(e) {
        e.stopPropagation(); e.preventDefault();
        if (e.type === 'click') e.stopImmediatePropagation();
        var isOpen = box.classList.toggle('open');
        chev.classList.toggle('open', isOpen);
        chev.setAttribute('aria-expanded', isOpen ? 'true' : 'false');
      }
      chev.addEventListener('click', toggleSubmenu);
      chev.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') toggleSubmenu(e);
      });
      item.appendChild(chev);
      item.insertAdjacentElement('afterend', box);
    });

    if (nyActive) {
      var ny = document.createElement('button');
      ny.type = 'button';
      ny.className = 'drawer-ny';
      ny.innerHTML = '<span class="x-ico" aria-hidden="true">🎄</span><span><b>Новогодняя акция −50%</b><small> Premium до 2 января</small></span>';
      ny.addEventListener('click', function (e) { e.stopPropagation(); run({ x: 'premium' }); });
      var first = nav.querySelector('.bottom-nav-item');
      if (first) nav.insertBefore(ny, first);
      else nav.appendChild(ny);
    }
    nav.appendChild(drawer3DRow());
    var sep = document.createElement('div');
    sep.className = 'drawer-sep';
    nav.appendChild(sep);
    nav.appendChild(xrow('⚙', 'Админ-панель', { x: 'admin' }));
    nav.appendChild(xrow('💳', 'Оплата', { x: 'premium' }));
    nav.appendChild(xrow('🎨', 'Оформление и цвета', { x: 'theme' }));
    nav.appendChild(xrow('📄', 'Условия пользования', { x: 'terms' }));
    buildThemeRow(nav);
  }

  function loadBooks() {
    if (booksLoaded) return;
    booksLoaded = true;
    fetch('./library/chapters.js')
      .then(function (r) { return r.ok ? r.text() : Promise.reject(); })
      .then(function (src) {
        var arr = new Function(src + ';return libraryChapters;')();
        TREE.books = [{ t: 'Kaplan · Патология', book: true }];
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

  /* ---- окно стили оформления (открывается сразу, без перехода в профиль) ---- */
  function premiumActive(value) {
    var n = Number(value);
    if (!isFinite(n) || n <= 0) return false;
    /* The app stores Unix seconds; older profile records may use milliseconds. */
    if (n < 1e12) n *= 1000;
    return n > Date.now();
  }
  function isPremiumUser() {
    try {
      if (premiumActive(localStorage.getItem('ml-premium-until'))) return true;
      var p = JSON.parse(localStorage.getItem('ml-profile') || '{}');
      if (premiumActive(p.premiumUntil)) return true;
      if (p.premium === true && !p.premiumUntil) return true;
      var dev = localStorage.getItem('ml-device-token');
      if (dev) {
        var users = JSON.parse(localStorage.getItem('ml-admin-users') || '[]');
        for (var i = 0; i < users.length; i++) {
          var u = users[i];
          if (u && u.id === dev && (premiumActive(u.premiumUntil) || (u.premium === true && !u.premiumUntil))) return true;
        }
      }
    } catch (e) {}
    return false;
  }
  function saveProfile(patch) {
    try {
      var p = JSON.parse(localStorage.getItem('ml-profile') || '{}');
      Object.keys(patch).forEach(function (k) { p[k] = patch[k]; });
      localStorage.setItem('ml-profile', JSON.stringify(p));
    } catch (e) {}
  }
  var COLORS = [['jade', 'Нефритовый'], ['pink', 'Розовый'], ['chocolate', 'Шоколадный'], ['ocean', 'Океан'],
    ['lavender', 'Лаванда'], ['graphite', 'Графит'], ['olive', 'Олива'], ['terracotta', 'Терракота']];
  var SKINS = [['default', '🌿', 'Классическая', 'Классический вид'], ['ny', '❄️', 'Новогодняя', 'Снег и золото'],
    ['anime', '🎌', 'Аниме', 'Персонажи и искры'], ['sakura', '🌸', 'Сакура', 'Лепестки сакуры']];
  function openStyleModal() {
    if (document.querySelector('.style-backdrop')) return;
    var prem = isPremiumUser();
    var d = document.createElement('div');
    d.className = 'style-backdrop';
    d.innerHTML =
      '<div class="style-modal" role="dialog" aria-label="Стили оформления">' +
        '<div class="sm-head"><span class="sm-title">🎨 Стили оформления</span><button type="button" class="sm-x" aria-label="Закрыть">×</button></div>' +
        '<div class="sm-sec"><div class="sm-label">Тема</div><div class="sm-theme">' +
          [['light', '☀️', 'Светлая'], ['dark', '🌙', 'Тёмная'], ['system', '🖥', 'Системная']].map(function (t) {
            return '<button type="button" data-mode="' + t[0] + '"><span>' + t[1] + '</span>' + t[2] + '</button>';
          }).join('') +
        '</div></div>' +
        '<div class="sm-sec"><div class="sm-label">Цветовая палитра</div><div class="sm-colors">' +
          COLORS.map(function (c) {
            var locked = c[0] !== 'jade' && !prem;
            return '<button type="button" data-color="' + c[0] + '" class="' + (locked ? 'locked' : '') + '">' +
              '<span class="color-swatch ' + c[0] + '"></span><small>' + c[1] + (locked ? ' 🔒' : '') + '</small></button>';
          }).join('') +
        '</div></div>' +
        '<div class="sm-sec"><div class="sm-label">Темы оформления</div><div class="sm-skins">' +
          SKINS.map(function (s) {
            var locked = s[0] !== 'default' && !prem;
            return '<button type="button" data-skin="' + s[0] + '" class="' + (locked ? 'locked' : '') + '">' +
              '<span class="sm-emo">' + s[1] + '</span><span class="sm-skin-t"><strong>' + s[2] + '</strong><small>' + (locked ? 'Premium' : s[3]) + '</small></span></button>';
          }).join('') +
        '</div></div>' +
      '</div>';
    document.body.appendChild(d);
    function closeM() { d.classList.remove('on'); setTimeout(function () { d.remove(); }, 220); }
    d.querySelector('.sm-x').addEventListener('click', closeM);
    d.addEventListener('click', function (e) { if (e.target === d) closeM(); });
    document.addEventListener('keydown', function esc(e) {
      if (e.key === 'Escape' && document.body.contains(d)) { closeM(); document.removeEventListener('keydown', esc); }
    });
    /* активные состояния */
    var mode = currentMode();
    d.querySelectorAll('.sm-theme button').forEach(function (b) { b.classList.toggle('active', b.dataset.mode === mode); });
    var pr = {};
    try { pr = JSON.parse(localStorage.getItem('ml-profile') || '{}'); } catch (e) {}
    var curC = document.documentElement.dataset.color || pr.colorScheme || 'jade';
    var curS = document.documentElement.dataset.skin || pr.skin || 'default';
    d.querySelectorAll('.sm-colors button').forEach(function (b) { b.classList.toggle('active', b.dataset.color === curC); });
    d.querySelectorAll('.sm-skins button').forEach(function (b) { b.classList.toggle('active', b.dataset.skin === curS); });
    /* обработчики */
    d.querySelectorAll('.sm-theme button').forEach(function (b) {
      b.addEventListener('click', function () {
        applyTheme(b.dataset.mode);
        d.querySelectorAll('.sm-theme button').forEach(function (x) { x.classList.toggle('active', x === b); });
      });
    });
    d.querySelectorAll('.sm-colors button').forEach(function (b) {
      b.addEventListener('click', function () {
        if (b.classList.contains('locked')) { closeM(); run({ x: 'premium' }); return; }
        var c = b.dataset.color;
        document.documentElement.dataset.color = c;
        saveProfile({ colorScheme: c });
        d.querySelectorAll('.sm-colors button').forEach(function (x) { x.classList.toggle('active', x === b); });
      });
    });
    d.querySelectorAll('.sm-skins button').forEach(function (b) {
      b.addEventListener('click', function () {
        if (b.classList.contains('locked')) { closeM(); run({ x: 'premium' }); return; }
        var s = b.dataset.skin;
        if (s === 'default') delete document.documentElement.dataset.skin;
        else document.documentElement.dataset.skin = s;
        saveProfile({ skin: s });
        d.querySelectorAll('.sm-skins button').forEach(function (x) { x.classList.toggle('active', x === b); });
      });
    });
    requestAnimationFrame(function () { d.classList.add('on'); });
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
      var sideNav = document.querySelector('.side-nav');
      if (sideNav && !sideNav.querySelector('.ml-side-3d')) {
        var lab = document.createElement('button');
        lab.type = 'button'; lab.className = 'side-nav-item ml-side-3d';
        lab.innerHTML = '<span class="ml-side-3d-icon" aria-hidden="true">✦</span><span>Clinical Patient Lab</span>';
        lab.addEventListener('click', function (e) { e.stopPropagation(); open3D(); });
        sideNav.appendChild(lab);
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
      consentTick();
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
    /* A submenu arrow is a control inside a section row, not a navigation tap. */
    if (e.target.closest && e.target.closest('.drawer-chev, .drawer-children')) return;
    if (e.target.closest && e.target.closest('.bottom-nav-item')) { close(); animatePage(); }
  });

  /* согласие с условиями перед оплатой: галочка обязательна */
  function consentTick() {
    var pm = document.querySelector('.pay-modal');
    if (!pm) return;
    var ok = false;
    try { ok = sessionStorage.getItem('ml-consent-ok') === '1'; } catch (e) {}
    var box = pm.querySelector('.ml-consent');
    if (!box) {
      box = document.createElement('label');
      box.className = 'ml-consent';
      box.innerHTML = '<input type="checkbox"><span class="ml-consent-t">Я согласен с <a href="./terms.html" target="_blank" rel="noopener">Условиями пользования</a> и обработкой данных</span>';
      var steps = pm.querySelector('.pay-steps');
      if (steps) steps.insertAdjacentElement('afterend', box);
      else pm.insertBefore(box, pm.firstChild);
      var cb = box.querySelector('input');
      cb.checked = ok;
      cb.addEventListener('change', function () {
        try { sessionStorage.setItem('ml-consent-ok', cb.checked ? '1' : '0'); } catch (e) {}
        syncConsent();
      });
    }
    syncConsent();
    function syncConsent() {
      var checked = box.querySelector('input').checked;
      pm.querySelectorAll('.pay-main-button').forEach(function (btn) {
        if (checked) { btn.disabled = false; btn.classList.remove('ml-locked'); }
        else { btn.disabled = true; btn.classList.add('ml-locked'); }
      });
    }
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
  try {
    /* перестроение меню по реакт-перерисовкам — с дебаунсом, чтобы не тормозить DOM */
    var initTimer = 0;
    new MutationObserver(function () {
      if (initTimer) return;
      initTimer = setTimeout(function () { initTimer = 0; init(); }, 250);
    }).observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) {}
})();
