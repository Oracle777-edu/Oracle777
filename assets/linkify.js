/* Автораспознавание ссылок в тексте объявлений и уведомлений:
   — сайты и ссылки (http/https, www., домены) → кликабельны, открываются в новой вкладке;
   — ссылки на профиль пользователя (#/admin?u=...) → открывают карточку юзера;
   — @username (например @oracle_777) → открывает Telegram: https://t.me/username. */
(function () {
  var ROOT = '.ann-item, .aa-item, .notify-row-text, .bell-note';

  var URL_RE = new RegExp(
    '((?<![@\\w.-])https?:\\/\\/[^\\s<>"\']+)' +
    '|((?<![@\\w.-])www\\.[^\\s<>"\']+)' +
    '|((?<![@\\w.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+' +
      '(?:com|org|net|ru|io|me|gg|dev|app|uz|kz|ua|by|de|fr|uk|us|info|co|tv|xyz|site|online|shop|edu|gov|su|kg|tm|tr|cn|in|ir|jp|br|pl|it|es|nl|se|no|fi|ch|at|cz|ro|bg|ge|am|az|mn|click|link|pro|news|blog|store|tech|space|top|club|live|wiki|cloud)' +
      '(?:\\/[^\\s<>"\']*)?)' +
    '|((?<!\\w)#\\/admin\\?u=[^\\s<>"\']+)',
    'gi'
  );
  var MENTION_RE = /(^|[^A-Za-z0-9_@./-])@([A-Za-z0-9_]{3,32})/g;
  var TAIL_RE = /[.,;:!?"'»\]…]+$/;

  function cleanTail(u) {
    u = u.replace(TAIL_RE, '');
    while (u.charAt(u.length - 1) === ')' && (u.split('(').length <= u.split(')').length)) u = u.slice(0, -1);
    while (u.charAt(u.length - 1) === ']' && (u.split('[').length <= u.split(']').length)) u = u.slice(0, -1);
    return u;
  }

  function makeLink(label, href, sameApp) {
    var a = document.createElement('a');
    a.setAttribute('data-ly', '1');
    a.textContent = label;
    a.href = href;
    if (!sameApp) { a.target = '_blank'; a.rel = 'noopener noreferrer'; }
    return a;
  }

  function hrefFor(raw) {
    if (/^#\/admin/i.test(raw)) return raw;           /* хеш-ссылка на профиль */
    if (/^https?:\/\//i.test(raw)) return raw;
    if (/^www\./i.test(raw)) return 'https://' + raw;
    return 'https://' + raw;                          /* домен без схемы */
  }

  /* один проход: URLs → якоря; возвращает, были ли изменения */
  function linkifyUrls(textNode) {
    var text = textNode.nodeValue;
    URL_RE.lastIndex = 0;
    if (!URL_RE.test(text)) return false;
    URL_RE.lastIndex = 0;
    var frag = document.createDocumentFragment();
    var last = 0, m, changed = false;
    while ((m = URL_RE.exec(text)) !== null) {
      var raw = cleanTail(m[0]);
      if (!raw) continue;
      var start = m.index;
      var before = text.slice(last, start);
      if (before) frag.appendChild(document.createTextNode(before));
      var sameApp = raw.charAt(0) === '#';
      frag.appendChild(makeLink(raw, hrefFor(raw), sameApp));
      last = start + m[0].length;
      /* если хвост отрезан — вернуть его текстом */
      var tail = m[0].slice(raw.length);
      if (tail) frag.appendChild(document.createTextNode(tail));
      changed = true;
    }
    if (!changed) return false;
    var rest = text.slice(last);
    if (rest) frag.appendChild(document.createTextNode(rest));
    textNode.parentNode.replaceChild(frag, textNode);
    return true;
  }

  /* проход по @username → Telegram (не внутри ссылок и не в email) */
  function linkifyMentions(textNode) {
    var text = textNode.nodeValue;
    MENTION_RE.lastIndex = 0;
    if (!MENTION_RE.test(text)) return false;
    MENTION_RE.lastIndex = 0;
    var frag = document.createDocumentFragment();
    var last = 0, m, changed = false;
    while ((m = MENTION_RE.exec(text)) !== null) {
      var prefix = m[1] || '';
      var handle = m[2];
      var start = m.index + prefix.length;
      if (start > last) frag.appendChild(document.createTextNode(text.slice(last, start)));
      frag.appendChild(makeLink('@' + handle, 'https://t.me/' + handle, false));
      last = start + 1 + handle.length;
      changed = true;
    }
    if (!changed) return false;
    var rest = text.slice(last);
    if (rest) frag.appendChild(document.createTextNode(rest));
    textNode.parentNode.replaceChild(frag, textNode);
    return true;
  }

  function eachTextNode(root, fn) {
    var walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: function (n) {
        if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        if (n.parentElement && n.parentElement.closest('a, textarea, input, script, style')) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    var nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    nodes.forEach(fn);
  }

  function process(node) {
    if (!node || node.nodeType !== 1) return;
    var scopes = [];
    function add(el) { if (el && scopes.indexOf(el) === -1) scopes.push(el); }
    if (node.matches && node.matches(ROOT)) add(node);
    if (node.closest) add(node.closest(ROOT));
    if (node.querySelectorAll) [].forEach.call(node.querySelectorAll(ROOT), add);
    scopes.forEach(function (el) {
      eachTextNode(el, function (n) { linkifyUrls(n); });
      eachTextNode(el, function (n) { linkifyMentions(n); });
    });
  }

  /* одинаковый адрес, но другой хеш (профиль юзера) — приложение открывает его перезагрузкой */
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest ? e.target.closest('a[data-ly]') : null;
    if (!a) return;
    var href = a.getAttribute('href') || '';
    if (href.charAt(0) === '#') {
      e.preventDefault();
      if (location.hash !== href) location.hash = href;
      location.reload();
    }
  }, true);

  function scan() { process(document.body); }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', scan);
  else scan();

  try {
    var mo = new MutationObserver(function (records) {
      records.forEach(function (r) {
        var t = r.target;
        if (r.type === 'characterData') { if (t.parentElement) process(t.parentElement); return; }
        if (t.nodeType === 1) process(t);
        [].forEach.call(r.addedNodes, function (n) {
          if (n.nodeType === 1) process(n);
          else if (n.nodeType === 3 && n.parentElement) process(n.parentElement);
        });
      });
    });
    mo.observe(document.body, { childList: true, subtree: true, characterData: true });
  } catch (e) { /* не мешаем работе сайта */ }
})();
