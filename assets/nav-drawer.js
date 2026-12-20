/* Кнопка-бургер для мобильной навигации: открывает ящик разделов, закрывает его, когда не нужен. */
(function () {
  var raf = 0;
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
      // профиль сверху ящика, как в Telegram: фото, имя и «Личный кабинет»
      var nav = document.querySelector('.bottom-nav');
      var sideP = document.querySelector('.side-profile');
      if (nav && sideP && !document.querySelector('.drawer-profile')) {
        var dp = document.createElement('div');
        dp.className = 'drawer-profile';
        dp.setAttribute('role', 'button');
        dp.setAttribute('tabindex', '0');
        dp.innerHTML = sideP.innerHTML;
        dp.addEventListener('click', function () {
          close();
          var items = nav.querySelectorAll('.bottom-nav-item');
          for (var i = 0; i < items.length; i++) {
            var t = items[i].textContent || '';
            if (t.indexOf('Профиль') >= 0 || t.indexOf('Profile') >= 0) { items[i].click(); break; }
          }
        });
        nav.insertBefore(dp, nav.firstChild);
      }
      var host = document.querySelector('.app-shell') || document.body;
      var ov = document.querySelector('.nav-overlay');
      if (!ov) {
        ov = document.createElement('div');
        ov.className = 'nav-overlay';
        ov.addEventListener('click', close);
        host.appendChild(ov);
      } else if (ov.parentElement !== host) {
        // React может отрендерить .app-shell позже — переносим подложку внутрь,
        // иначе её z-index в контексте body перекрывает ящик (z-index:1 у .app-shell)
        host.appendChild(ov);
      }
    });
  }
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
