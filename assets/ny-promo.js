/* Новогодняя акция −50% на Premium.
   Работает до конца 2 января включительно (Asia/Tashkent), потом сама себя отключает:
   — яркий баннер на главной странице;
   — отдельный тариф рядом с остальными в окне Premium. */
(function () {
  var DEADLINE = Date.parse('2027-01-03T00:00:00+05:00'); /* конец 2 января */
  if (!(Date.now() < DEADLINE)) return;

  var raf = 0;
  /* The main-page promo is replaced by the editorial board in redesign.js.
     Keep the optional tariff card, but do not recreate the old banner. */
  var SHOW_MAIN_BANNER = false;

  function onDashboard() {
    var a = document.querySelector('.side-nav-item.active, .bottom-nav-item.active');
    return !!a && a.textContent.indexOf('Главная') >= 0;
  }
  function openPremium() { window.dispatchEvent(new CustomEvent('ml:premium')); }

  function tick() {
    if (raf) return;
    raf = requestAnimationFrame(function () {
      raf = 0;

      /* --- баннер на главной --- */
      var b = document.getElementById('nyBanner');
      if (!onDashboard()) {
        if (b) b.remove();
      } else if (!b && SHOW_MAIN_BANNER) {
        var host = document.querySelector('.main-content');
        if (host) {
          b = document.createElement('div');
          b.id = 'nyBanner';
          b.className = 'ny-banner';
          b.innerHTML =
            '<div class="ny-art" aria-hidden="true">🎄</div>' +
            '<div class="ny-txt"><strong>Новогодняя акция <em>−50%</em> на Premium</strong>' +
            '<span>Скидка действует до 2 января · любой тариф за половину цены</span></div>' +
            '<button type="button" class="ny-cta">Выбрать тариф</button>';
          b.querySelector('.ny-cta').addEventListener('click', openPremium);
          b.addEventListener('click', function (e) {
            if (e.target === b || b.contains(e.target)) openPremium();
          });
          host.insertBefore(b, host.firstChild);
        }
      }

      /* --- тариф рядом с остальными в окне Premium --- */
      var plans = document.querySelector('.pay-plans');
      if (plans && !plans.querySelector('.ny-plan')) {
        var has90 = false;
        plans.querySelectorAll('.pay-plan').forEach(function (p) {
          if (p.textContent.indexOf('3 месяца') >= 0) has90 = true;
        });
        if (has90) {
          var card = document.createElement('button');
          card.type = 'button';
          card.className = 'ny-plan';
          card.innerHTML =
            '<span class="ny-badge">−50%</span>' +
            '<span class="ny-l">🎄 Новый год · 3 месяца</span>' +
            '<span class="ny-pr"><s>$30</s><strong>$15</strong></span>' +
            '<span class="ny-n">новогодняя цена действует до 2 января</span>';
          card.addEventListener('click', function () {
            plans.querySelectorAll('.pay-plan').forEach(function (p) {
              if (p.textContent.indexOf('3 месяца') >= 0) p.click();
            });
            card.classList.add('sel');
          });
          plans.appendChild(card);
        }
      }
    });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', tick);
  else tick();
  try {
    new MutationObserver(tick).observe(document.documentElement, { childList: true, subtree: true });
  } catch (e) {}
})();
