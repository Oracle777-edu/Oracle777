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
    var promo = document.getElementById(PROMO_ID);
    if (promo) promo.remove();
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
