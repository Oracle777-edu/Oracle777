/* Personal indicators stay on this device; never send attempt data to a server. */
(function () {
  'use strict';
  function markers() {
    var rows = [];
    try {
      var usmle = JSON.parse(localStorage.getItem('ml-paused-usmle-session') || 'null');
      if (usmle && typeof usmle.leftAt === 'number') rows.push({section:'usmle',subsection:'Мои тесты',leftAt:usmle.leftAt});
      var local = JSON.parse(localStorage.getItem('ml-paused-local-tests') || '[]');
      if (Array.isArray(local)) rows = rows.concat(local);
    } catch (e) {}
    return rows.filter(function (x) { return x && typeof x.leftAt === 'number' && Date.now() - x.leftAt < 600000; });
  }
  function update() {
    var rows = markers();
    document.querySelectorAll('.bell-btn').forEach(function (el) { el.classList.toggle('ml-paused-dot', rows.length > 0); });
    document.querySelectorAll('.bottom-nav-item, .side-nav-item').forEach(function (el) {
      var text = (el.textContent || '').trim();
      el.classList.toggle('ml-paused-dot', rows.some(function (m) { return (m.section === 'usmle' && text.indexOf('USMLE') === 0) || (m.section === 'german' && text.indexOf('Языки') === 0) || (m.section === 'fsp' && text.indexOf('FSP') === 0); }));
    });
    document.querySelectorAll('.drawer-sub').forEach(function (el) {
      var text = (el.textContent || '').trim();
      var parent = el.closest('.drawer-children');
      var previous = parent && parent.previousElementSibling;
      var sec = previous && previous.getAttribute('data-sec');
      el.classList.toggle('ml-paused-dot', rows.some(function (m) { return m.section === sec && m.subsection === text; }));
    });
  }
  window.addEventListener('ml:paused-session', update);
  window.addEventListener('storage', update);
  document.addEventListener('DOMContentLoaded', update);
  setInterval(update, 1000);
  update();
})();
