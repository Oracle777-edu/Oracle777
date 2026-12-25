/* MediLingua: передать активный Premium из главного приложения в библиотечный iframe.
   localStorage внутри iframe может быть изолирован браузером/WebView, поэтому
   статус передаётся явно, а не только через общее хранилище. */
(function () {
  'use strict';

  function parse(raw, fallback) {
    if (raw === null || raw === undefined) return fallback;
    try { return JSON.parse(raw); } catch (e) { return raw; }
  }

  function seconds(value) {
    var n = Number(value);
    if (!isFinite(n) || n <= 0) return 0;
    /* Основное приложение хранит Unix seconds; старые записи — milliseconds. */
    return n >= 1e12 ? n / 1000 : n;
  }

  function nativeBridge() {
    try { return window.Android || null; } catch (e) { return null; }
  }

  function deviceToken() {
    var bridge = nativeBridge();
    try {
      if (bridge && typeof bridge.getDeviceToken === 'function') {
        var nativeToken = bridge.getDeviceToken();
        if (nativeToken) return String(nativeToken);
      }
    } catch (e) {}
    try { return localStorage.getItem('ml-device-token') || ''; } catch (e) { return ''; }
  }

  function currentState() {
    var now = Date.now() / 1000;
    var until = 0;
    if (Date.now() < 1800903599000) until = Math.max(until, 1800903599); // бесплатный месяц
    var bridge = nativeBridge();
    try {
      if (bridge && typeof bridge.getPremiumUntil === 'function') {
        until = Math.max(until, seconds(bridge.getPremiumUntil()));
      }
    } catch (e) {}

    try {
      until = Math.max(until, seconds(parse(localStorage.getItem('ml-premium-until'), 0)));
      var profile = parse(localStorage.getItem('ml-profile'), {});
      if (profile && typeof profile === 'object') until = Math.max(until, seconds(profile.premiumUntil));
    } catch (e) {}

    var premium = false;
    var lifetimePremium = false;
    try {
      /* Avatar показывает isPremium из React-состояния главного приложения.
         Это важно, если статус существует только в памяти после активации. */
      premium = !!document.querySelector('.avatar-premium, .avatar-premium-crown');
    } catch (e) {}

    var token = deviceToken();
    if (token) {
      try {
        var users = parse(localStorage.getItem('ml-admin-users'), []);
        if (Array.isArray(users)) {
          users.forEach(function (user) {
            if (!user || user.id !== token) return;
            until = Math.max(until, seconds(user.premiumUntil));
            if (user.premium === true && !user.premiumUntil) {
              premium = true;
              lifetimePremium = true;
            }
          });
        }
      } catch (e) {}
    }

    if (until > now) premium = true;
    /* Явно истёкший срок имеет приоритет над застрявшей короной React.
       Бессрочный admin Premium — отдельный случай. */
    if (until > 0 && until <= now && !lifetimePremium) premium = false;
    /* Если корона видна, но срок не читается, передаём true без срока:
       ребёнок не будет блокировать доступ из-за отсутствия метаданных. */
    if (premium && until <= now) until = 0;
    return { premium: premium, until: until };
  }

  function rememberUntil(until) {
    if (!until) return;
    try {
      var current = seconds(parse(localStorage.getItem('ml-premium-until'), 0));
      if (current < until) localStorage.setItem('ml-premium-until', JSON.stringify(until));
    } catch (e) {}
  }

  function libraryFrames() {
    return Array.prototype.filter.call(document.querySelectorAll('iframe'), function (frame) {
      try { return /\/library\//.test(frame.src || ''); } catch (e) { return false; }
    });
  }

  function send(frame) {
    if (!frame || !frame.contentWindow) return;
    var state = currentState();
    rememberUntil(state.until);
    var message = { ml: 'premium-state', premium: state.premium, until: state.until };
    /* iframe может перейти из catalog.html в chapter-N через location.replace;
       атрибут src остаётся прежним, поэтому используем '*' и проверяем source
       на стороне ребёнка. В сообщении только флаг подписки и её срок. */
    try { frame.contentWindow.postMessage(message, '*'); } catch (e) {}
  }

  function sync() {
    libraryFrames().forEach(send);
  }

  /* load не bubbles, поэтому слушаем его в capture-фазе. */
  document.addEventListener('load', function (event) {
    var frame = event.target;
    if (frame && frame.tagName === 'IFRAME' && /\/library\//.test(frame.src || '')) {
      setTimeout(function () { send(frame); }, 60);
    }
  }, true);

  /* Ребёнок запрашивает состояние при каждом открывании главы. */
  window.addEventListener('message', function (event) {
    if (!event.data || event.data.ml !== 'premium-ready') return;
    var frame = libraryFrames().find(function (item) { return item.contentWindow === event.source; });
    if (frame) send(frame);
  });

  window.addEventListener('storage', sync);
  window.addEventListener('focus', sync);
  window.addEventListener('pageshow', sync);
  window.addEventListener('load', sync);
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'hidden') sync();
  });

  /* React может включить Premium без storage event в том же документе.
     Опрашиваем только при открытой библиотеке и pausable при скрытой вкладке. */
  setInterval(function () {
    if (document.visibilityState !== 'hidden' && libraryFrames().length) sync();
  }, 1000);
  sync();
})();
