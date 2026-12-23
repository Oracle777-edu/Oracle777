/* AiCheck — real-time AI answer checker (hints only, never reveals the answer).
   Drop-in: observes .explanation-box / .fixation-feedback blocks that appear after
   a wrong answer, extracts the question and options from the DOM, asks the
   /api/check endpoint and appends a hint box. Used across all test sections. */
(function () {
  'use strict';
  var ENDPOINT = 'https://oracle777.vercel.app/api/check';
  var LANG = String(window.AI_CHECK_LANG || document.documentElement.lang || 'ru').slice(0, 2).toLowerCase();
  if (['ru', 'en', 'uz', 'de'].indexOf(LANG) < 0) LANG = 'ru';
  var COOLDOWN = {};
  var LABELS = {
    ru: { loading: 'ИИ-проверка ответа…', correct: 'Верно. ', partial: 'Частично верно. Подсказка: ', incorrect: 'Пока неверно. Подсказка: ' },
    en: { loading: 'AI is checking your answer…', correct: 'Correct. ', partial: 'Partially correct. Hint: ', incorrect: 'Not yet. Hint: ' },
    uz: { loading: 'Javobni sun’iy intellekt tekshirmoqda…', correct: 'To‘g‘ri. ', partial: 'Qisman to‘g‘ri. Ishora: ', incorrect: 'Hali noto‘g‘ri. Ishora: ' },
    de: { loading: 'KI prüft Ihre Antwort…', correct: 'Richtig. ', partial: 'Teilweise richtig. Tipp: ', incorrect: 'Noch nicht richtig. Tipp: ' }
  };

  function ensureStyle() {
    if (document.getElementById('ai-check-style')) return;
    var st = document.createElement('style');
    st.id = 'ai-check-style';
    st.textContent = '.ai-check-box{margin-top:10px;padding:9px 12px;border:1px solid #9db7e6;background:#f4f8ff;color:#1c2b4a;border-radius:10px;font-size:13.5px;line-height:1.45;max-width:42em}.ai-check-box[data-ai-status="correct"]{border-color:#7fc49b;background:#f1faf4}.ai-check-box[data-ai-status="loading"]{opacity:.75}.ai-check-box[data-ai-status="error"]{display:none}';
    document.head.appendChild(st);
  }

  function optionButtons(card) {
    var list = card.querySelectorAll('.fsp-test-option, .answer-option, [class*="test-option"], [class*="answer-option"]');
    var out = [];
    for (var i = 0; i < list.length; i++) if (out.indexOf(list[i]) < 0) out.push(list[i]);
    return out;
  }

  function optionText(el) {
    var t = (el.textContent || '').replace(/\s+/g, ' ').trim();
    var letter = el.querySelector('.fsp-option-letter, .answer-letter');
    if (letter) {
      var lt = (letter.textContent || '').trim();
      if (lt && t.indexOf(lt) === 0) t = t.slice(lt.length).trim();
    }
    return t.slice(0, 350);
  }

  function extract(card) {
    var buttons = optionButtons(card);
    if (buttons.length < 2 || buttons.length > 6) return null;
    var correctIdx = -1, studentIdx = -1;
    for (var i = 0; i < buttons.length; i++) {
      var cls = String(buttons[i].className || '');
      if (/(^|\s)correct(\s|$)/.test(cls)) correctIdx = i;
      if (/(^|\s)wrong(\s|$)/.test(cls)) studentIdx = i;
    }
    if (correctIdx < 0 || studentIdx < 0 || correctIdx === studentIdx) return null;
    var qEl = card.querySelector('.fsp-test-prompt, [class*="prompt"], h1, h2, h3');
    var q = qEl ? (qEl.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 1500) : '';
    if (!q) return null;
    var texts = [];
    for (var j = 0; j < buttons.length; j++) texts.push(optionText(buttons[j]));
    if (texts.some(function (t) { return !t; })) return null;
    return { language: LANG, question: q, options: texts, correctIndex: correctIdx, studentIndex: studentIdx };
  }

  function mount(box, payload) {
    var wrap = document.createElement('div');
    wrap.className = 'ai-check-box';
    wrap.setAttribute('data-ai-status', 'loading');
    wrap.textContent = LABELS[LANG].loading;
    if (box.parentNode) box.parentNode.insertBefore(wrap, box.nextSibling);
    var done = false;
    var timer = setTimeout(function () { if (!done) { done = true; wrap.setAttribute('data-ai-status', 'error'); wrap.remove(); } }, 16000);
    fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(14000) : undefined
    }).then(function (r) {
      if (!r.ok) throw new Error('http');
      return r.json();
    }).then(function (d) {
      if (done) return;
      done = true; clearTimeout(timer);
      if (!d || typeof d.hint !== 'string' || !d.hint) { wrap.setAttribute('data-ai-status', 'error'); wrap.remove(); return; }
      var verdict = ['correct', 'incorrect', 'partial'].indexOf(d.verdict) >= 0 ? d.verdict : 'incorrect';
      wrap.setAttribute('data-ai-status', verdict);
      wrap.textContent = LABELS[LANG][verdict] + d.hint;
    }).catch(function () {
      if (done) return;
      done = true; clearTimeout(timer);
      wrap.setAttribute('data-ai-status', 'error');
      wrap.remove();
    });
  }

  function scan(root) {
    var boxes = (root || document).querySelectorAll('.explanation-box, .fixation-feedback');
    for (var i = 0; i < boxes.length; i++) {
      var box = boxes[i];
      if (box.getAttribute('data-ai-seen')) continue;
      box.setAttribute('data-ai-seen', '1');
      var card = null;
      try { card = box.closest('article, .panel, .fsp-test-card, .fixation-question, .lab-case-step'); } catch (e) { card = null; }
      if (!card) card = box.parentElement;
      if (!card || !card.querySelector('.wrong')) continue;
      var payload = extract(card);
      if (!payload) continue;
      var key = payload.question.slice(0, 120);
      var now = Date.now();
      if (COOLDOWN[key] && now - COOLDOWN[key] < 30000) continue;
      COOLDOWN[key] = now;
      mount(box, payload);
    }
  }

  var queued = false;
  function scheduleScan() {
    if (queued) return;
    queued = true;
    setTimeout(function () { queued = false; scan(document); }, 80);
  }

  function init() {
    ensureStyle();
    scan(document);
    if (typeof MutationObserver !== 'undefined') {
      new MutationObserver(scheduleScan).observe(document.documentElement, { childList: true, subtree: true });
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
  window.AiCheck = { scan: scan, lang: LANG };
})();
