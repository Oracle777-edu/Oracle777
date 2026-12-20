/* Базовая защита интерфейса от копирования: контекстное меню и горячие клавиши
   просмотра/сохранения исходников отключены. Останавливает только случайных —
   от опытного пользователя код публичного сайта всё равно можно получить. */
(function () {
  document.addEventListener('contextmenu', function (e) {
    if (e.target && e.target.closest && e.target.closest('input, textarea, [contenteditable="true"]')) return;
    e.preventDefault();
    return false;
  }, false);

  document.addEventListener('keydown', function (e) {
    var k = (e.key || '').toLowerCase();
    var mod = e.ctrlKey || e.metaKey;
    /* Ctrl+U — исходники, Ctrl+S — сохранить, Ctrl+P — печать исходного вида */
    if (mod && (k === 'u' || k === 's' || k === 'p')) { e.preventDefault(); return false; }
    /* F12 и Ctrl+Shift+I/J/C — инструменты разработчика */
    if (e.key === 'F12' || (e.ctrlKey && e.shiftKey && (k === 'i' || k === 'j' || k === 'c'))) {
      e.preventDefault();
      return false;
    }
  }, false);
})();
