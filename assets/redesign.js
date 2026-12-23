/* MediLingua dashboard, real statistics and rotating news/advertising board.
   This is an additive enhancement for the restored GitHub Pages shell. */
(function () {
  'use strict';

  var CLOUD_URL = 'https://mlp-api.azizsamiev161.workers.dev/v1/leaderboard?limit=1000';
  var cloudCache = null;
  var cloudLoading = null;
  var scheduled = false;
  var boardTimer = 0;

  function read(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      return raw === null ? fallback : JSON.parse(raw);
    } catch (e) { return fallback; }
  }
  function array(value) { return Array.isArray(value) ? value : []; }
  function number(value, fallback) {
    var n = Number(value);
    return isFinite(n) ? n : (fallback || 0);
  }
  function esc(value) {
    return String(value === undefined || value === null ? '' : value)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function expiry(value) {
    var n = Number(value);
    if (!isFinite(n) || n <= 0) return 0;
    return n < 1e12 ? n * 1000 : n;
  }
  function premium(user) {
    if (!user) return false;
    var raw = user.premiumUntil;
    var hasPositiveExpiry = raw !== undefined && raw !== null && raw !== '' && Number(raw) > 0;
    /* Правило «Premium выдано всего»: любой след Premium в профиле считается
       (включая истёкшие сроки), плюс легаси-флаг premium:true без срока. */
    if (hasPositiveExpiry) return true;
    return user.premium === true;
  }
  function idOf(user) {
    return String(user && (user.id || user.device) || '');
  }
  function dateValue(user) {
    var value = user && (user.firstSeen || user.createdAt);
    var time = value ? Date.parse(value) : NaN;
    return isFinite(time) ? time : 0;
  }
  function mergeUser(target, source) {
    if (!target) return source;
    var merged = Object.assign({}, target, source);
    var a = expiry(target.premiumUntil), b = expiry(source.premiumUntil);
    var until = Math.max(a, b);
    if (until) merged.premiumUntil = until / 1000;
    else if (target.premiumUntil !== undefined || source.premiumUntil !== undefined) merged.premiumUntil = 0;
    merged.premium = until > Date.now()
      || (target.premium === true && !target.premiumUntil)
      || (source.premium === true && !source.premiumUntil);
    merged.createdAt = target.createdAt || source.createdAt;
    merged.firstSeen = target.firstSeen || source.firstSeen;
    return merged;
  }
  function currentUser() {
    var profile = read('ml-profile', {});
    if (!profile || typeof profile !== 'object') profile = {};
    var token = '';
    try { token = localStorage.getItem('ml-device-token') || ''; } catch (e) {}
    var until = read('ml-premium-until', 0);
    var registry = array(read('ml-admin-users', []));
    var own = registry.find(function (user) {
      return user && token && (user.id === token || user.device === token);
    }) || null;
    var profileUntil = profile.premiumUntil;
    var ownUntil = own && own.premiumUntil;
    var activeUntil = Math.max(0, expiry(until), expiry(profileUntil), expiry(ownUntil));
    var legacyPremium = Boolean((profile.premium === true && !profileUntil)
      || (own && own.premium === true && !ownUntil));
    var active = activeUntil > Date.now() || legacyPremium;
    if (!token && !profile.name && !active) return null;
    return {
      id: token || own?.id || 'current-device',
      device: token,
      name: profile.name || own?.name || 'Текущий пользователь',
      premium: active,
      premiumUntil: activeUntil ? activeUntil / 1000 : (legacyPremium ? undefined : 0),
      createdAt: profile.createdAt || own?.createdAt,
      firstSeen: profile.firstSeen || own?.firstSeen,
      source: 'local'
    };
  }
  function usersForStats(cloudUsers) {
    var map = {};
    function add(user) {
      if (!user || typeof user !== 'object') return;
      var id = idOf(user);
      if (!id) return;
      map[id] = mergeUser(map[id], user);
    }
    array(read('ml-admin-users', [])).forEach(add);
    array(cloudUsers).forEach(add);
    var me = currentUser();
    if (me) add(me);
    return Object.keys(map).map(function (key) { return map[key]; });
  }
  function fetchCloud(force) {
    if (!force && cloudCache) return Promise.resolve(cloudCache);
    if (!force && cloudLoading) return cloudLoading;
    if (navigator.onLine === false) {
      cloudCache = { ok: false, users: [] };
      return Promise.resolve(cloudCache);
    }
    var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = controller ? setTimeout(function () { controller.abort(); }, 6500) : 0;
    cloudLoading = fetch(CLOUD_URL, { cache: 'no-store', signal: controller ? controller.signal : undefined })
      .then(function (response) {
        if (!response.ok) throw new Error('cloud unavailable');
        return response.text();
      })
      .then(function (text) {
        var data = JSON.parse(text);
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('bad cloud data');
        // Формат /v1/leaderboard: {ok, users:[...]}; легаси-формат реестра {id: профиль} тоже поддерживаем.
        var users = Array.isArray(data.users)
          ? data.users.slice()
          : Object.keys(data).map(function (key) {
            var user = data[key];
            if (!user || typeof user !== 'object') return null;
            return Object.assign({ id: key }, user);
          });
        users = users.filter(function (user) { return user && typeof user === 'object' && user.name; });
        cloudCache = { ok: true, users: users };
        return cloudCache;
      })
      .catch(function () {
        cloudCache = { ok: false, users: [] };
        return cloudCache;
      })
      .then(function (result) {
        if (timer) clearTimeout(timer);
        cloudLoading = null;
        return result;
      }, function (error) {
        if (timer) clearTimeout(timer);
        cloudLoading = null;
        throw error;
      });
    return cloudLoading;
  }
  function localDateKey(date) {
    var y = date.getFullYear(), m = String(date.getMonth() + 1).padStart(2, '0'), d = String(date.getDate()).padStart(2, '0');
    return y + '-' + m + '-' + d;
  }
  function shortDate(key) {
    if (!key) return '';
    try { return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' }).format(new Date(key + 'T12:00:00')); }
    catch (e) { return key; }
  }
  function upcomingTasks() {
    var today = localDateKey(new Date());
    return array(read('ml-tasks', [])).filter(function (task) {
      return task && !task.completed && typeof task.date === 'string' && task.date >= today;
    }).sort(function (a, b) {
      return String(a.date + ' ' + (a.time || '')).localeCompare(String(b.date + ' ' + (b.time || '')));
    });
  }
  function bestLocalResult() {
    var best = null;
    array(read('ml-results', [])).forEach(function (result) {
      if (!result || !Array.isArray(result.questionIds) || !result.questionIds.length) return;
      var score = Number(result.score), total = result.questionIds.length;
      if (!isFinite(score)) return;
      if (total < 10) return; /* «одиночки» (1–9 вопросов) не участвуют в «Лучшем результате» */
      var percent = Math.max(0, Math.min(100, Math.round(score / total * 100)));
      if (!best || percent > best.percent || (percent === best.percent && score > best.score)) {
        best = { score: score, total: total, percent: percent, name: result.name || 'Сохранённый тест' };
      }
    });
    return best;
  }
  function bestCloudResult(users) {
    var best = null;
    users.forEach(function (user) {
      var questions = number(user.questions, 0), accuracy = number(user.accuracy, -1);
      if (questions < 10 || accuracy < 0) return; /* «одиночки» (меньше 10 вопросов) не участвуют */
      if (!best || accuracy > best.accuracy || (accuracy === best.accuracy && questions > best.questions)) {
        best = { accuracy: Math.round(accuracy), questions: questions };
      }
    });
    return best;
  }
  function durationLabel(seconds) {
    if (!seconds) return '0 мин';
    if (seconds < 60) return Math.round(seconds) + ' с';
    var minutes = Math.round(seconds / 60);
    if (minutes < 60) return minutes + ' мин';
    return Math.floor(minutes / 60) + ' ч ' + (minutes % 60) + ' мин';
  }
  var icons = {
    crown: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m3 7 4 4 5-6 5 6 4-4v10H3z"/><path d="M5 21h14"/></svg>',
    trophy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M8 4h8v5a4 4 0 0 1-8 0z"/><path d="M8 6H4v2a4 4 0 0 0 4 4m8-6h4v2a4 4 0 0 1-4 4M12 13v5m-4 2h8m-6-2h4"/></svg>',
    clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
    users: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
    calendar: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="5" width="18" height="16" rx="2"/><path d="M16 3v4M8 3v4M3 11h18"/></svg>'
  };
  function statCard(key, icon, label, value, note) {
    return '<article class="ml-stat" data-stat="' + key + '"><span class="ml-stat-icon">' + icons[icon] + '</span>' +
      '<span class="ml-stat-label">' + esc(label) + '</span><strong class="ml-stat-value">' + esc(value) + '</strong>' +
      '<small class="ml-stat-note">' + esc(note) + '</small></article>';
  }
  function renderStats(host) {
    if (!host || !host.isConnected) return;
    var cloud = cloudCache || { ok: false, users: [] };
    var users = usersForStats(cloud.users);
    var results = array(read('ml-results', []));
    var best = bestLocalResult();
    var cloudBest = bestCloudResult(users);
    var premiumCount = users.filter(premium).length;
    var weekAgo = Date.now() - 7 * 86400000;
    var newUsers = users.filter(function (user) {
      var at = dateValue(user);
      return at >= weekAgo && at <= Date.now() + 86400000;
    }).length;
    var seconds = results.reduce(function (sum, result) {
      return sum + Math.max(0, number(result && result.durationSec, 0));
    }, 0);
    var leadingValue = best ? best.score + '/' + best.total : cloudBest ? cloudBest.accuracy + '%' : '—';
    var leadingNote = best ? best.percent + '% · лучший сохранённый тест' : cloudBest ? 'лучшая точность в облаке' : 'пока нет результатов';

    var upcoming = upcomingTasks().slice(0, 3);
    var planHtml = upcoming.length ? '<ul class="ml-upcoming-list">' + upcoming.map(function (task) {
      return '<li><span class="ml-upcoming-date">' + esc(shortDate(task.date)) + '</span><span class="ml-upcoming-title">' + esc(task.title) + ' · ' + esc(task.time || '') + ' · ' + esc(number(task.duration, 0)) + ' мин</span></li>';
    }).join('') + '</ul>' : '<div class="ml-upcoming-empty">В плане пока нет предстоящих занятий.</div>';
    host.innerHTML =
      '<div class="ml-dashboard-head"><div><span class="ml-kicker">REAL DATA · ТОЛЬКО ФАКТЫ</span><h2>Ваша статистика</h2><p>Результаты и активность.</p></div>' +
      '<button type="button" class="ml-stats-refresh" data-ml-refresh>Обновить</button></div>' +

      '<div class="ml-stats-grid">' +
        statCard('premium', 'crown', 'Premium выдано всего', String(premiumCount), users.length + ' реальных профилей в реестре') +
        statCard('leading', 'trophy', 'Лучший результат', leadingValue, leadingNote) +
        statCard('time', 'clock', 'Время в тестах', results.length ? durationLabel(seconds) : '—', results.length + ' сохранённых тестов') +
        statCard('new-users', 'users', 'Новые пользователи', String(newUsers), 'за последние 7 дней') +
      '</div>' +
      '';
  }
  function loadStats(host, force) {
    renderStats(host);
    fetchCloud(force).then(function () {
      if (host.isConnected) renderStats(host);
    }).catch(function () {});
  }

  function clickSection(label) {
    var nodes = document.querySelectorAll('.bottom-nav-item, .side-nav-item');
    for (var i = 0; i < nodes.length; i += 1) {
      var text = (nodes[i].textContent || '').replace(/\s+/g, ' ').trim();
      if (text.indexOf(label) === 0) { nodes[i].click(); return true; }
    }
    return false;
  }
  function boardAction(target) {
    if (target === '3d') {
      var win = window.open('./3d.html', '_blank');
      if (!win) window.location.href = './3d.html';
      return;
    }
    if (target === 'premium') { window.dispatchEvent(new CustomEvent('ml:premium')); return; }
    if (target === 'notifications') {
      var bells = document.querySelectorAll('.bell-btn');
      for (var i = 0; i < bells.length; i += 1) {
        var rect = bells[i].getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) { bells[i].click(); return; }
      }
      window.dispatchEvent(new CustomEvent('ml:notifications'));
      return;
    }
    clickSection(target === 'planner' ? 'План' : 'USMLE');
  }
  function boardSlides() {
    var next = upcomingTasks()[0];
    return [
      { theme: 'clinical', symbol: '✚', tag: '20 КЕЙСОВ · 4 ЯЗЫКА', label: 'БЛИЖАЙШИЕ КЕЙСЫ', title: 'ML-058 · клиническая практика', text: 'Жалобы, диагностика, лечение и рецепт — 20 клинических кейсов уже ждут в разделе 3D.', action: 'Открыть 3D', target: '3d' },
      { theme: 'discovery', symbol: '◎', tag: 'СКОРО В ЛАБОРАТОРИИ', label: 'ПЛАНЫ РАЗРАБОТКИ', title: 'Новые 3D-модели', text: 'В планах MediLingua — новые анатомические сцены и клинические сценарии.', action: 'Смотреть лабораторию', target: '3d' },
      { theme: 'news', symbol: '✦', tag: 'БУДЬТЕ В КУРСЕ', label: 'ОБЪЯВЛЕНИЯ MEDILINGUA', title: 'Новости и разборы', text: 'Актуальные сообщения команды находятся в уведомлениях.', action: 'Открыть уведомления', target: 'notifications' },
      { theme: 'premium', symbol: '◇', tag: 'ВОЗМОЖНОСТИ PREMIUM', label: 'PREMIUM', title: 'Скидки и специальные условия', text: 'Следите за акциями и тарифами в окне подписки.', action: 'Выбрать тариф', target: 'premium' },
      { theme: 'planner', symbol: '▦', tag: 'ВАШ УЧЕБНЫЙ РИТМ', label: 'ВАШ ПЛАН', title: next ? next.title : 'План на неделю', text: next ? shortDate(next.date) + ' · ' + (next.time || '') + ' · ' + number(next.duration, 0) + ' мин' : 'Добавьте занятия, чтобы спланировать следующий шаг.', action: 'Открыть план', target: 'planner' }
    ];
  }
  function boardSlideHtml(slide) {
    return '<div class="ml-board-copy"><span class="ml-board-label">' + esc(slide.label) + '</span><h3>' + esc(slide.title) + '</h3><p>' + esc(slide.text) + '</p><span class="ml-board-tag">' + esc(slide.tag) + '</span></div><div class="ml-board-art" aria-hidden="true"><span class="ml-board-art-orbit"></span><span class="ml-board-art-symbol">' + esc(slide.symbol) + '</span><i></i><b></b></div>';
  }
  function boardBottomHtml(slide) {
    var action = slide.placeholder ? '<span class="ml-board-placeholder">' + esc(slide.placeholder) + '</span>' : '<button type="button" class="ml-board-action" data-ml-board-action="' + esc(slide.target) + '">' + esc(slide.action) + ' →</button>';
    return action;
  }
  function showBoardSlide(board, index) {
    var slides = boardSlides();
    index = (index + slides.length) % slides.length;
    board._mlIndex = index;
    var slide = slides[index];
    board.setAttribute('data-board-theme', slide.theme);
    var content = board.querySelector('.ml-board-slide');
    if (content) content.innerHTML = boardSlideHtml(slide);
    var bottom = board.querySelector('.ml-board-bottom');
    if (bottom) {
      bottom.innerHTML = boardBottomHtml(slide) + '<div class="ml-board-controls"><button type="button" class="ml-board-arrow" data-ml-board-prev aria-label="Предыдущее объявление">‹</button><div class="ml-board-dots" role="group" aria-label="Новости и объявления">' + slides.map(function (_, i) {
        return '<button type="button" class="ml-board-dot" data-ml-board-dot="' + i + '" aria-label="Показать новость ' + (i + 1) + '" aria-current="' + (i === index ? 'true' : 'false') + '"></button>';
      }).join('') + '</div><button type="button" class="ml-board-arrow" data-ml-board-next aria-label="Следующее объявление">›</button><button type="button" class="ml-board-pause" data-ml-board-pause aria-label="' + (board._mlUserPaused ? 'Продолжить автоматическое переключение' : 'Приостановить автоматическое переключение') + '" aria-pressed="' + (board._mlUserPaused ? 'true' : 'false') + '">' + (board._mlUserPaused ? '▶' : 'Ⅱ') + '</button></div>';
    }
    var count = board.querySelector('.ml-board-count');
    if (count) count.textContent = (index + 1) + ' / ' + slides.length;
  }
  function createBoard() {
    var board = document.createElement('section');
    board.className = 'ml-news-board';
    board.setAttribute('aria-label', 'Новости, планы и реклама MediLingua');
    board.innerHTML = '<div class="ml-board-inner"><div class="ml-board-top"><span class="ml-board-label">MEDI LINGUA · NEWS & PLANS</span><span class="ml-board-count"></span></div><div class="ml-board-slide" aria-live="polite"></div><div class="ml-board-bottom"></div></div>';
    showBoardSlide(board, 0);
    var startX = 0, startY = 0;
    board.addEventListener('touchstart', function (event) { if (event.touches.length === 1) { startX = event.touches[0].clientX; startY = event.touches[0].clientY; } }, { passive: true });
    board.addEventListener('touchend', function (event) { if (!event.changedTouches.length) return; var dx = event.changedTouches[0].clientX - startX; var dy = event.changedTouches[0].clientY - startY; if (Math.abs(dx) > 55 && Math.abs(dx) > Math.abs(dy) * 1.4) showBoardSlide(board, (board._mlIndex || 0) + (dx < 0 ? 1 : -1)); }, { passive: true });
    return board;
  }
  function setTextNodes(element, value) {
    if (!element) return;
    var nodes = Array.prototype.slice.call(element.childNodes).filter(function (node) { return node.nodeType === 3; });
    if (!nodes.length) {
      element.appendChild(document.createTextNode(value));
      return;
    }
    nodes[0].nodeValue = value;
    for (var i = 1; i < nodes.length; i += 1) nodes[i].nodeValue = '';
  }
  function sanitizeLeaderboard() {
    var panel = document.querySelector('.dashboard-page .leaders-panel');
    if (!panel) return;
    var rows = Array.prototype.slice.call(panel.querySelectorAll('.leader-row'));
    var signature = rows.map(function (row) {
      return (row.textContent || '') + (row.style.display === 'none' ? '|hidden' : '|visible');
    }).join('|');
    if (panel._mlRealSignature === signature) return;
    rows.forEach(function (row) {
      var badges = Array.prototype.slice.call(row.querySelectorAll('.badge'));
      var demo = badges.some(function (badge) { return (badge.textContent || '').trim() === 'демо'; });
      /* Never remove a React-managed row. Hiding is safe during React updates. */
      row.style.display = demo ? 'none' : '';
      if (demo) row.setAttribute('aria-hidden', 'true');
      else row.removeAttribute('aria-hidden');
    });
    var visibleRows = rows.filter(function (row) { return row.style.display !== 'none'; });
    visibleRows.forEach(function (row, index) {
      var place = row.querySelector('.leader-place');
      if (place) {
        setTextNodes(place, String(index + 1));
        place.classList.remove('place-1', 'place-2', 'place-3', 'place-4', 'place-5');
        if (index < 5) place.classList.add('place-' + (index + 1));
      }
      row.classList.remove('first');
      if (index === 0) row.classList.add('first');
    });
    /* React owns the full rank and provenance text, including users beyond the first 50. */
    panel._mlRealSignature = rows.map(function (row) {
      return (row.textContent || '') + (row.style.display === 'none' ? '|hidden' : '|visible');
    }).join('|');
  }
  function ensureDashboard() {
    /* Only the main-page banner is removed. The drawer NY offer and NY plan remain. */
    var oldBanner = document.getElementById('nyBanner');
    if (oldBanner) oldBanner.remove();
    var page = document.querySelector('.dashboard-page');
    if (!page) return;
    var board = page.querySelector('.ml-news-board');
    if (!board) {
      board = createBoard();
      var hero = page.querySelector('.dashboard-hero');
      if (hero) hero.insertAdjacentElement('afterend', board);
      else page.insertBefore(board, page.firstChild);
    }
    var stats = page.querySelector('.ml-real-dashboard');
    if (!stats) {
      stats = document.createElement('section');
      stats.className = 'ml-real-dashboard';
      stats.setAttribute('aria-label', 'Реальная статистика MediLingua');
      var metrics = page.querySelector('.metric-grid');
      if (metrics) metrics.insertAdjacentElement('beforebegin', stats);
      else page.appendChild(stats);
      loadStats(stats, false);
    }
    sanitizeLeaderboard();
  }
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(function () { scheduled = false; ensureDashboard(); });
  }

  document.addEventListener('click', function (event) {
    var refresh = event.target.closest && event.target.closest('[data-ml-refresh]');
    if (refresh) {
      var stats = refresh.closest('.ml-real-dashboard');
      if (stats) loadStats(stats, true);
      return;
    }
    var go = event.target.closest && event.target.closest('[data-ml-go]');
    if (go) { clickSection(go.getAttribute('data-ml-go') === 'planner' ? 'План' : 'USMLE'); return; }
    var action = event.target.closest && event.target.closest('[data-ml-board-action]');
    if (action) { boardAction(action.getAttribute('data-ml-board-action')); return; }
    var previous = event.target.closest && event.target.closest('[data-ml-board-prev]');
    var next = event.target.closest && event.target.closest('[data-ml-board-next]');
    var pause = event.target.closest && event.target.closest('[data-ml-board-pause]');
    if (previous || next || pause) {
      var activeBoard = (previous || next || pause).closest('.ml-news-board');
      if (activeBoard) {
        if (pause) { activeBoard._mlUserPaused = !activeBoard._mlUserPaused; showBoardSlide(activeBoard, activeBoard._mlIndex || 0); activeBoard.querySelector('[data-ml-board-pause]')?.focus(); }
        else showBoardSlide(activeBoard, (activeBoard._mlIndex || 0) + (next ? 1 : -1));
      }
      return;
    }
    var dot = event.target.closest && event.target.closest('[data-ml-board-dot]');
    if (dot) {
      var board = dot.closest('.ml-news-board');
      if (board) showBoardSlide(board, Number(dot.getAttribute('data-ml-board-dot')) || 0);
    }
  });
  function canPauseOnHover() {
    /* Touch browsers can emit a synthetic mouseover without a matching
       mouseout. Pausing there would stop the board after the first tap. */
    return !navigator.maxTouchPoints && window.matchMedia('(hover: hover) and (pointer: fine)').matches;
  }
  document.addEventListener('mouseover', function (event) {
    var board = event.target.closest && event.target.closest('.ml-news-board');
    if (board && canPauseOnHover()) board._mlPaused = true;
  });
  document.addEventListener('mouseout', function (event) {
    var board = event.target.closest && event.target.closest('.ml-news-board');
    if (board && !board.contains(event.relatedTarget)) board._mlPaused = false;
  });
  document.addEventListener('focusin', function (event) {
    var board = event.target.closest && event.target.closest('.ml-news-board');
    if (board && canPauseOnHover()) board._mlPaused = true;
  });
  document.addEventListener('focusout', function (event) {
    var board = event.target.closest && event.target.closest('.ml-news-board');
    if (board && !board.contains(event.relatedTarget)) board._mlPaused = false;
  });
  document.addEventListener('visibilitychange', function () { if (!document.hidden) schedule(); });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', schedule);
  else schedule();
  try { new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true }); } catch (e) {}
  boardTimer = window.setInterval(function () {
    var board = document.querySelector('.ml-news-board');
    if (board && !board._mlPaused && !board._mlUserPaused && !document.hidden && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
      showBoardSlide(board, (board._mlIndex || 0) + 1);
    }
  }, 6500);
  window.addEventListener('beforeunload', function () { if (boardTimer) clearInterval(boardTimer); });
})();

/* Browsers allow sound only after an explicit user gesture. Тап по самому видео
   или по пилюле переключает звук; выбор запоминается, чтобы не включать заново
   после каждого перехода на страницу. */
(function () {
  var SOUND_KEY = 'ml-ad-video-sound';
  function soundWanted() { try { return localStorage.getItem(SOUND_KEY) === 'on'; } catch (e) { return false; } }
  function rememberSound(on) { try { localStorage.setItem(SOUND_KEY, on ? 'on' : 'off'); } catch (e) {} }

  function syncButton(video) {
    var card = video.closest('.ad-video-card');
    var button = card && card.querySelector('.ad-sound-toggle');
    if (!button) return;
    var text = video.muted ? '🔇 Включить звук' : '🔊 Выключить звук';
    button.setAttribute('aria-pressed', String(!video.muted));
    // Только при реальном изменении — иначе присваивание textContent порождает
    // новую мутацию и MutationObserver зациклится.
    if (button.textContent !== text) button.textContent = text;
  }

  function setSound(video, on) {
    video.muted = !on;
    rememberSound(on);
    var attempt = video.play();
    if (attempt && attempt.catch) {
      attempt.catch(function () {
        // Звук без жеста запрещён — откатываемся в muted, но предпочтение
        // НЕ стираем: после первого жеста на сайте браузер разрешит снова.
        if (video.muted) return;
        video.muted = true;
        var retry = video.play();
        if (retry && retry.catch) retry.catch(function () {});
        syncButton(video);
      });
    }
    syncButton(video);
  }

  function toggle(video) { setSound(video, video.muted); }

  document.addEventListener('click', function (event) {
    if (!event.target || !event.target.closest) return;
    var button = event.target.closest('.ad-sound-toggle');
    if (button) {
      var fromButton = button.parentElement && button.parentElement.querySelector('video');
      if (fromButton) toggle(fromButton);
      return;
    }
    var video = event.target.closest('.profile-ad-video');
    if (video) toggle(video);
  });

  // Карточка рендерится React'ом заново при каждом заходе — восстанавливаем состояние.
  function restore() {
    var videos = document.querySelectorAll('.profile-ad-video');
    for (var i = 0; i < videos.length; i++) {
      var video = videos[i];
      syncButton(video);
      if (video._soundRestored) continue;
      video._soundRestored = true;
      if (soundWanted()) setSound(video, true);
    }
  }
  restore();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', restore);
  try {
    new MutationObserver(restore).observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  } catch (e) {}
})();
