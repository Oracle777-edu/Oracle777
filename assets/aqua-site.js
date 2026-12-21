/* Aqua shell enhancements: a professional lab banner and consistent lab entry points. */
(function () {
  'use strict';
  var raf = 0;
  var PROMO_ID = 'ml-aqua-promo';

  function onDashboard() {
    if (document.querySelector('.dashboard-page')) return true;
    var active = document.querySelector('.side-nav-item.active, .bottom-nav-item.active');
    return !!active && (active.textContent || '').indexOf('Главная') >= 0;
  }

  function openLab() { window.location.assign('./3d.html'); }

  function ensurePromo() {
    var old = document.getElementById('nyBanner');
    if (old) old.remove();
    var existing = document.getElementById(PROMO_ID);
    if (!onDashboard()) {
      if (existing) existing.remove();
      return;
    }
    if (existing) return;
    var dismissed = false;
    try { dismissed = sessionStorage.getItem('ml-aqua-promo-dismissed') === '1'; } catch (e) {}
    if (dismissed) return;
    var main = document.querySelector('.main-content');
    if (!main) return;
    var promo = document.createElement('section');
    promo.id = PROMO_ID;
    promo.className = 'aqua-promo';
    promo.setAttribute('aria-label', 'Clinical Patient Lab');
    promo.innerHTML =
      '<div class="aqua-promo__copy">' +
        '<span class="aqua-promo__kicker">✦ MEDI LINGUA · CLINICAL LAB</span>' +
        '<h2>20 клинических головоломок</h2>' +
        '<p>3D-пациент ML-058 · RU / UZ / EN / DE · диагностика, лечение и рецепт</p>' +
      '</div>' +
      '<div class="aqua-promo__side">' +
        '<span class="aqua-promo__orb" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3v18M3 12h18"/><circle cx="12" cy="12" r="9"/></svg></span>' +
        '<button type="button" class="aqua-promo__cta" data-aqua-promo-action="3d">Открыть лабораторию →</button>' +
      '</div>' +
      '<button type="button" class="aqua-promo__close" aria-label="Скрыть баннер">×</button>';
    promo.querySelector('[data-aqua-promo-action]').addEventListener('click', function (event) {
      event.preventDefault(); event.stopPropagation(); openLab();
    });
    promo.querySelector('.aqua-promo__close').addEventListener('click', function (event) {
      event.preventDefault(); event.stopPropagation();
      try { sessionStorage.setItem('ml-aqua-promo-dismissed', '1'); } catch (e) {}
      promo.remove();
    });
    main.insertBefore(promo, main.firstChild);
  }

  function tick() {
    if (raf) return;
    raf = requestAnimationFrame(function () { raf = 0; ensurePromo(); });
  }

  /* Route every visible lab entry to the new standalone multilingual lab. */
  document.addEventListener('click', function (event) {
    var target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest('[data-aqua-promo-action="3d"]')) return;
    if (target.closest('.drawer-3d-promo')) return; /* existing drawer opens a new tab */
    var board = target.closest('[data-ml-board-action="patient3d"], [data-ml-board-action="3d"]');
    var promo = target.closest('.patient3d-promo');
    var nav = target.closest('.bottom-nav-item, .side-nav-item');
    var isLabNav = nav && ((nav.getAttribute('aria-label') || '').indexOf('Clinical Patient Lab') >= 0 || (nav.textContent || '').indexOf('Clinical Patient Lab') >= 0);
    if (board || promo || isLabNav) {
      event.preventDefault();
      event.stopImmediatePropagation();
      openLab();
    }
  }, true);

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', tick);
  else tick();
  try { new MutationObserver(tick).observe(document.documentElement, { childList: true, subtree: true }); } catch (e) {}
})();
