(function () {
  'use strict';
  function start() {
    if (document.querySelector('[data-fullscreen-control]')) return;
    var button = document.createElement('button');
    button.type = 'button';
    button.className = 'ml-fullscreen-control';
    button.dataset.fullscreenControl = 'true';
    button.setAttribute('aria-label', 'Полноэкранный режим');
    button.title = 'Полноэкранный режим';
    button.innerHTML = '<span aria-hidden="true">⛶</span><span class="ml-fullscreen-label">На весь экран</span>';
    var message = document.createElement('div');
    message.className = 'ml-fullscreen-message';
    message.setAttribute('role', 'status');
    document.body.appendChild(button);
    document.body.appendChild(message);
    var timeout;
    function notify(text) { message.textContent = text; message.classList.add('is-visible'); clearTimeout(timeout); timeout = setTimeout(function () { message.classList.remove('is-visible'); }, 4500); }
    function refresh() {
      var active = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
      button.setAttribute('aria-label', active ? 'Выйти из полноэкранного режима' : 'Полноэкранный режим');
      button.querySelector('.ml-fullscreen-label').textContent = active ? 'Обычный экран' : 'На весь экран';
    }
    button.addEventListener('click', function () {
      var active = document.fullscreenElement || document.webkitFullscreenElement;
      var element = document.documentElement;
      try {
        var operation;
        if (active) {
          var exit = document.exitFullscreen || document.webkitExitFullscreen;
          if (!exit) return notify('Этот браузер не поддерживает выход из полноэкранного режима.');
          operation = exit.call(document);
        } else {
          var request = element.requestFullscreen || element.webkitRequestFullscreen;
          if (!request) return notify('Полноэкранный режим недоступен в этом браузере.');
          operation = request.call(element);
        }
        if (operation && typeof operation.catch === 'function') operation.catch(function () { notify('Не удалось включить полноэкранный режим в этом браузере.'); });
      } catch (error) { notify('Не удалось включить полноэкранный режим в этом браузере.'); }
    });
    document.addEventListener('fullscreenchange', refresh);
    document.addEventListener('webkitfullscreenchange', refresh);
    refresh();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, {once:true}); else start();
})();
