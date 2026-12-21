/* Reader only mirrors notes already made accessible by the chapter. */
(function () {
  'use strict';
  var sections = document.getElementById('sections');
  if (!sections) return;
  var chapter = location.pathname.replace(/\/$/, '/index.html');
  var dialog = document.createElement('dialog');
  dialog.className = 'ml-reader';
  dialog.setAttribute('aria-labelledby', 'reader-title');
  document.body.appendChild(dialog);
  var trigger = null;
  function get(key, fallback) { try { return localStorage.getItem(key) || fallback; } catch (_) { return fallback; } }
  function set(key, value) { try { localStorage.setItem(key, value); } catch (_) {} }
  function attach() {
    sections.querySelectorAll('details.sec').forEach(function (detail) {
      if (detail.querySelector('.reader-open')) return;
      var b = document.createElement('button');
      b.type = 'button'; b.className = 'reader-open';
      b.textContent = document.documentElement.lang === 'en' ? 'Open reader' : 'Открыть режим чтения';
      detail.appendChild(b);
    });
  }
  new MutationObserver(attach).observe(sections, { childList:true, subtree:true });
  attach();
  sections.addEventListener('click', function (e) {
    var button = e.target.closest('.reader-open');
    if (!button) return;
    var detail = button.closest('details');
    var title = detail.querySelector('h3').textContent;
    var en = document.documentElement.lang === 'en';
    var key = 'ml-reader-note:' + chapter + ':' + detail.id;
    trigger = button;
    dialog.innerHTML = '<div class="reader-sheet"><header class="reader-header"><div><small>MEDILINGUA · READER</small><h2 id="reader-title"></h2></div><button class="reader-close" type="button" aria-label="'+(en?'Close':'Закрыть')+'">✕</button></header><div class="reader-controls"><label>'+(en?'Brightness':'Яркость')+' <input class="reader-bright" type="range" min="60" max="100" step="5"></label><label>'+(en?'Text size':'Размер текста')+' <input class="reader-size" type="range" min="15" max="24" step="1"></label></div><article class="reader-text"></article><label class="reader-note-label" for="reader-note">'+(en?'My notes':'Мои заметки')+'</label><textarea id="reader-note" rows="5" placeholder="'+(en?'Write your notes here…':'Запишите главное…')+'"></textarea><p class="reader-saved" role="status">'+(en?'Saved on this device':'Сохраняется на этом устройстве')+'</p></div>';
    dialog.querySelector('#reader-title').textContent = title;
    var body = dialog.querySelector('.reader-text');
    detail.querySelectorAll(':scope > p, :scope > ul').forEach(function (el) { body.appendChild(el.cloneNode(true)); });
    var bright = dialog.querySelector('.reader-bright'), size = dialog.querySelector('.reader-size');
    bright.value = get('ml-reader-bright','100'); size.value = get('ml-reader-size','18');
    function paint() { dialog.style.setProperty('--reader-bright', bright.value + '%'); dialog.style.setProperty('--reader-size', size.value + 'px'); }
    paint(); bright.oninput = function () { set('ml-reader-bright', bright.value); paint(); }; size.oninput = function () { set('ml-reader-size', size.value); paint(); };
    var note = dialog.querySelector('textarea'); note.value = get(key,''); note.oninput = function () { set(key,note.value); };
    dialog.querySelector('.reader-close').onclick = function () { dialog.close(); };
    dialog.showModal();
  });
  dialog.addEventListener('close', function () { if (trigger && trigger.isConnected) trigger.focus(); });
})();
