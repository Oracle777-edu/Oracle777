/* Keep standalone library pages in step with the site-wide light/dark setting. */
(function () {
  function apply() {
    var mode = 'light';
    try { var profile = JSON.parse(localStorage.getItem('ml-profile') || '{}'); if (profile.theme === 'dark') mode = 'dark'; } catch (e) {}
    document.documentElement.dataset.theme = mode;
    document.documentElement.style.colorScheme = mode;
  }
  apply();
  window.addEventListener('storage', function (event) { if (event.key === 'ml-profile') apply(); });
})();
