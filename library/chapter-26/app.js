/* ===== Синхронизация темы с основным приложением (ml-profile + атрибуты родителя) ===== */
(function () {
  function sync() {
    var r = document.documentElement, t = null;
    try { if (window.top !== window.self && window.top.document) t = window.top.document.documentElement; } catch (e) {}
    var p = {};
    try { p = JSON.parse(localStorage.getItem('ml-profile') || '{}'); } catch (e) {}
    r.dataset.theme = (t && t.dataset.theme) || (p.theme === 'dark' ? 'dark' : 'light');
    r.dataset.color = (t && t.dataset.color) || p.colorScheme || 'jade';
    var skin = (t && t.dataset.skin) || p.skin || 'default';
    if (skin && skin !== 'default') r.dataset.skin = skin; else delete r.dataset.skin;
    if (p.fontSize) r.dataset.fontSize = p.fontSize;
    if (p.fontStyle) r.dataset.fontStyle = p.fontStyle;
    if (window.top !== window.self) r.classList.add('embedded');
  }
  sync();
  window.addEventListener('storage', function (e) { if (!e.key || e.key === 'ml-profile') sync(); });
  try {
    if (window.top !== window.self && window.top.document) {
      new MutationObserver(sync).observe(window.top.document.documentElement,
        { attributes: true, attributeFilter: ['data-theme', 'data-color', 'data-skin', 'data-font-size', 'data-font-style'] });
    }
  } catch (e) {}
})();
/* MediLingua Library chapter runtime: navigator · tabs · notes · poll · quiz */
let lang = localStorage.getItem('medilibrary-language') || 'ru';
const $ = id => document.getElementById(id);
const chapterKey = location.pathname.match(/chapter-(\d+)/)?.[1] || '1';
const historyKey = 'medilibrary-ch' + chapterKey;
const inFolder = /chapter-\d+/.test(location.pathname);
const BASE = inFolder ? '../' : './';
const li = () => (lang === 'ru' ? 0 : 1);

/* ---------------- Premium / демо-доступ ---------------- */
function premiumActive(value) {
  const n = Number(value || 0);
  if (!n) return false;
  /* Main app stores Unix seconds; accept milliseconds too for old backups. */
  return (n < 1e12 ? n * 1000 : n) > Date.now();
}
/* Parent app sends its live React Premium state when localStorage is isolated
   by a browser/WebView or when the iframe has a different storage partition. */
let bridgedPremium = null;
function isPremium() {
  if (bridgedPremium && bridgedPremium.premium) {
    if (!bridgedPremium.until || premiumActive(bridgedPremium.until)) return true;
  }
  try {
    const p = JSON.parse(localStorage.getItem('ml-profile') || '{}');
    if (premiumActive(p.premiumUntil)) return true;
    if (p.premium === true && !p.premiumUntil) return true;
    let until = 0;
    try { until = Number(JSON.parse(localStorage.getItem('ml-premium-until') || '0')); } catch (e) {}
    if (premiumActive(until)) return true;
    try {
      const native = window.Android;
      if (native && typeof native.getPremiumUntil === 'function' && premiumActive(native.getPremiumUntil())) return true;
    } catch (e) {}
    const dev = localStorage.getItem('ml-device-token');
    if (dev) {
      const users = JSON.parse(localStorage.getItem('ml-admin-users') || '[]');
      for (let i = 0; i < users.length; i++) {
        const u = users[i];
        if (u && u.id === dev && (premiumActive(u.premiumUntil) || (u.premium && !u.premiumUntil))) return true;
      }
    }
  } catch (e) {}
  return false;
}
let PREMIUM = isPremium();
const demoChapter = chapterKey === '1';   /* глава 1 — бесплатное демо */
const FREE_POLL_Q = 10;                   /* бесплатных вопросов опросника в демо */

function paywallHTML(w, sub) {
  return `<div class="paywall">
    <div class="pay-lock" aria-hidden="true">🔒</div>
    <h4>${w.payTitle}</h4>
    <p>${sub || w.paySub}</p>
    <button type="button" class="pay-cta">${w.payCta} →</button>
    <small>${w.payDemo}</small>
  </div>`;
}
function updateDemoBadge() {
  const old = document.getElementById('demoBadge');
  if (!(demoChapter && !PREMIUM)) { if (old) old.remove(); return; }
  if (old || !$('subtitle')) return;
  const b = document.createElement('span');
  b.id = 'demoBadge'; b.className = 'demo-badge';
  b.textContent = lang === 'ru' ? 'ДЕМО' : 'DEMO';
  $('subtitle').insertAdjacentElement('afterend', b);
}

const ui = {
  ru: { chapters:'Главы', notes:'Конспект', poll:'Опросник', quiz:'Тест',
    notesSub:'Конспект по всем разделам главы — читайте онлайн, ничего не нужно скачивать.',
    pollSub:'Ответьте на вопрос — сразу увидите верно/неверно и объяснение.',
    quizSub:'Перемешанные вопросы с результатом в конце.',
    size:'Вопросов в тесте', all:'Все вопросы', help:'Вопросы перемешиваются. Язык можно переключать в любой момент.',
    answered:'Отвечено', last:'Последний результат', prev:'Назад', next:'Далее', page:'Страница',
    score:'Результат', needAll:'Ответьте на все вопросы перед проверкой.',
    correct:'Верно', incorrect:'Неверно', rightAnswer:'Правильный ответ',
    check:'Показать результат', reset:'Начать заново', restart:'Пройти заново',
    answeredShort:'Отвечено', correctN:'Верно', wrongN:'Неверно', progress:'Прогресс',
    finished:'Опросник пройден!', of:'из', questions:'вопросов',
    open:'Открыть навигатор', close:'Закрыть навигатор',
    expl:'Объяснение', historyLabel:'Последний результат', noHistory:'Пока нет результатов',
    map:'Схема главы', facts:'Ключевые факты', jump:'Раздел',
    payTitle:'Раздел доступен в Premium', paySub:'Конспект, опросник и тест этой главы открываются по подписке Premium.',
    payCta:'Оформить Premium', payDemo:'Демо-глава: конспект бесплатный, в опроснике — 10 вопросов.',
    payPollFree:'Бесплатный доступ: {n} вопросов из {all}. Остальные — в Premium.' },
  en: { chapters:'Chapters', notes:'Notes', poll:'Quick poll', quiz:'Test',
    notesSub:'Notes covering every section of the chapter — read online, nothing to download.',
    pollSub:'Answer a question and instantly see correct/incorrect with an explanation.',
    quizSub:'Shuffled questions with a score at the end.',
    size:'Questions per test', all:'All questions', help:'Questions are shuffled. You can switch language any time.',
    answered:'Answered', last:'Last result', prev:'Back', next:'Next', page:'Page',
    score:'Score', needAll:'Please answer every question before checking.',
    correct:'Correct', incorrect:'Incorrect', rightAnswer:'Correct answer',
    check:'Show results', reset:'Start again', restart:'Try again',
    answeredShort:'Answered', correctN:'Correct', wrongN:'Incorrect', progress:'Progress',
    finished:'Poll completed!', of:'of', questions:'questions',
    open:'Open navigator', close:'Close navigator',
    expl:'Explanation', historyLabel:'Last result', noHistory:'No results yet',
    map:'Chapter map', facts:'Key facts', jump:'Section',
    payTitle:'Premium section', paySub:'Notes, quick poll and test for this chapter open with a Premium subscription.',
    payCta:'Get Premium', payDemo:'Demo chapter: notes are free, the poll has 10 free questions.',
    payPollFree:'Free access: {n} of {all} questions. The rest is in Premium.' }
};

/* ---------------- navigator ---------------- */
function buildNavigator() {
  const t = content[lang], L = li();
  const list = $('chapterList');
  if (list && typeof libraryChapters !== 'undefined') {
    list.innerHTML = libraryChapters.map(([ru, en, q, n]) => {
      const title = lang === 'ru' ? ru : en;
      const other = lang === 'ru' ? en : ru;
      return `<li><a href="${BASE}${n === 1 ? '' : 'chapter-' + n + '/'}" class="${String(n) === String(chapterKey) ? 'current' : ''}">
        <span class="nav-num">${n}</span>
        <span>${title}<span class="nav-en">${other}</span></span>
        <span class="nav-q">${q} ${ui[lang].questions}</span></a></li>`;
    }).join('');
  }
  const sl = $('sectionList');
  if (sl) sl.innerHTML = t.sections.map(([h], i) =>
    `<li><a href="#sec-${i + 1}" data-jump="sec-${i + 1}"><span class="nav-num">${i + 1}</span><span>${h}</span></a></li>`).join('');
  const st = $('navToggle');
  if (st) {
    const nav = $('navigator');
    st.querySelector('.lbl').textContent = ui[lang].chapters;
  }
}
function toggleNav(force) {
  const nav = $('navigator'), btn = $('navToggle');
  const open = force !== undefined ? force : !nav.classList.contains('open');
  nav.classList.toggle('open', open);
  btn.setAttribute('aria-expanded', String(open));
  btn.querySelector('.lbl').textContent = ui[lang].chapters;
}

/* ---------------- notes ---------------- */
/* --- структурирование и подсветка терминов --- */
function esc(s) { return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'); }
const GLOSSARY_RU = ['атеросклер','аллерг','амилоид','анеми','апоптоз','аутоиммун','базофил','бактери','белок','воспалени','гипокси','гранулём','гранулом','гемоглобин','герпес','гистамин','гранулёмат','дегрануляц','дефенсин','дифференциров','дисплаз','эмбол','энзим','фермент','инфильтрат','ишеми','карцином','келоид','коллаген','комплемент','лейкоз','лейкоцит','лимфом','лимфоцит','лизосом','макрофаг','мембран','метаплаз','метастаз','миелом','митохондри','мутаци','мутаген','некроз','нейтрофил','обструкц','онкоген','опухол','отёк','паразит','плазматическ','пузыр','регенерац','рибосом','рубц','саркома','секрец','супрессор','свёртыван','тромбоцит','тромб','токсин','фиброз','фибрин','фагоцит','хемотакс','хромосом','экссудат','эозинофил','эритроцит','эпители','эндотели','язв','аллерген','антиген','антител','антител','гистолог','некробиоз','лейкеми','аденом','полип','метаболизм','стади','градац','биопси','канцероген','вирус','гриб','иммунодефицит','гипертроф','атрофи','рецептор','фермент','глюкоз','протеин','протеаз','кож','кардиомиоцит','миозин','сокращен'];
const GLOSSARY_EN = ['atheroscler','allerg','amyloid','anemi','apopto','autoimmun','basophil','bacteri','protein','inflamm','hypoxi','granulom','hemoglobin','herpes','histamine','degranul','defensin','differentiat','dysplas','embol','enzym','infiltrat','ischemi','carcinom','keloid','collagen','complement','leukemi','leukocyt','lymphom','lymphocyt','lysosom','macrophag','membran','metaplas','metastas','myeloma','mitochondri','mutati','mutagen','necros','neutrophil','obstruct','oncogen','neoplasi','edema','parasit','plasma cell','blister','regenerat','ribosom','scar','sarcoma','secret','suppressor','coagul','thrombo','toxin','fibros','fibrin','phagocyto','chemotax','chromosom','exudat','eosinoph','erythrocyt','epitheli','endotheli','ulcer','antigen','antibod','histolog','necrobios','adenom','polyp','metabolis','staging','grading','biopsi','carcinogen','virus','fungi','immunodeficien','hypertroph','atrophy','receptor','glucose','proteas','platelet','myocard','infarct','angina','atheroma','stenosis','aneurysm','vasculit','edema','circulat','hypertens','diabetes','insulin','uremi','creatinin','glomerul','tubul','nephrit','hepat','cirrhos','bilirubin','cholest','pancrea','gallbladd','mucosa','villus','diarrhea','meningit','encephal','neuron','gliosis','synapse','myelin','seizure','migraine','pneumon','bronch','alveol','emphysema','asthma','pleura','erythrocyt','reticuloc','sideroblas','hemostas','hemorrhage','hypoxia','ischemia'];
let _termRe = null;
function termRe() {
  if (_termRe) return _termRe;
  const ru = GLOSSARY_RU.slice().sort((a, b) => b.length - a.length);
  const en = GLOSSARY_EN.slice().sort((a, b) => b.length - a.length);
  const reRU = new RegExp('(?<![А-Яа-яЁё])(' + ru.join('|') + ')[А-Яа-яЁё-]*', 'gi');
  const reEN = new RegExp('\\b(' + en.join('|') + ')[a-z-]*', 'gi');
  _termRe = { ru: reRU, en: reEN };
  return _termRe;
}
function hl(s) {
  const e = esc(s);
  const r = termRe();
  return e.replace(r.ru, m => '<span class="term">' + m + '</span>')
          .replace(r.en, m => '<span class="term">' + m + '</span>');
}
function splitSentences(p) {
  const arr = String(p).match(/[^.!?]+[.!?]+["»']?|[^.!?]+$/g) || [String(p)];
  const clean = arr.map(x => x.trim()).filter(Boolean);
  return { lead: clean[0] || '', rest: clean.slice(1) };
}
function renderNotes() {
  const t = content[lang], w = ui[lang];
  /* демо/Premium: конспект открыт только в главе-демо или с подпиской */
  if (!PREMIUM && !demoChapter) {
    const om = document.getElementById('noteMap'); if (om) om.remove();
    const of = document.getElementById('factsWrap'); if (of) of.remove();
    $('sections').innerHTML = paywallHTML(w, w.paySub);
    $('source').textContent = '';
    updateDemoBadge();
    return;
  }
  /* схема главы — кликабельная цепочка разделов */
  let map = document.getElementById('noteMap');
  if (!map) { map = document.createElement('div'); map.id = 'noteMap'; map.className = 'note-map'; $('sections').before(map); }
  map.innerHTML = t.sections.map(([h], i) =>
    `${i ? '<span class="map-arrow">→</span>' : ''}<button type="button" class="map-chip a${i % 4}" data-jump="sec-${i + 1}"><span>${i + 1}</span>${esc(h)}</button>`).join('');
  /* разделы: лид + структурированные пункты */
  $('sections').innerHTML = t.sections.map(([h, p], i) => {
    const { lead, rest } = splitSentences(p);
    return `
    <details class="sec a${i % 4}" id="sec-${i + 1}">
      <summary class="sec-head"><span class="sec-num">${String(i + 1).padStart(2, '0')}</span><h3>${hl(h)}</h3></summary>
      <p class="lead">${hl(lead)}</p>
      ${rest.length ? `<ul class="bullets">${rest.map(x => `<li>${hl(x)}</li>`).join('')}</ul>` : ''}
    </details>`;
  }).join('');
  /* ключевые факты — сетка */
  const facts = []; /* Full notes open only after the learner chooses a topic. */
  let fw = document.getElementById('factsWrap');
  if (facts.length) {
    if (!fw) { fw = document.createElement('div'); fw.id = 'factsWrap'; fw.className = 'facts-wrap';
      document.getElementById('source').before(fw); }
    fw.innerHTML = `<div class="facts-title">◆ ${w.facts}</div><div class="facts-grid">` +
      facts.slice(0, 16).map(([term, st], i) =>
        `<div class="fact f${i % 4}"><b>${hl(term)}</b><p>${hl(st)}</p></div>`).join('') + '</div>';
  } else if (fw) fw.remove();
  $('source').textContent = t.source;
  updateDemoBadge();
}

/* ---------------- опросник (instant feedback) ---------------- */
let pollOrder = [], pollAnswers = {}, pollPage = 0, pollView = 0, pollCount = 20;
const POLL_SIZE = 25;
function shuffledIdx(n) { const a = [...Array(n).keys()]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1));[a[i], a[j]] = [a[j], a[i]]; } return a; }
function pollInit() { pollOrder = shuffledIdx(questions.length); pollAnswers = {}; pollPage = 0; }
function pollRender() {
  const t = content[lang], w = ui[lang], L = li();
  const all = pollOrder.length;
  /* Показываем только доступные размеры, не предлагая демо-студенту недоступные 20 или 50. */
  const available = PREMIUM ? all : (demoChapter ? Math.min(FREE_POLL_Q, all) : 0);
  if (available) pollCount = Math.min(pollCount, available);
  const sizes = [10, 20, 50, 100, available].filter((n, i, a) => n > 0 && n <= available && a.indexOf(n) === i).sort((x,y) => x-y);
  const selector = available ? `<label>${lang === 'ru' ? 'Вопросов в занятии' : 'Questions per session'} <select id="pollCountSelect">${sizes.map(n=>`<option value="${n}" ${n===pollCount?'selected':''}>${n}</option>`).join('')}</select></label>` : '';
  $('pollSub').innerHTML = `${esc(w.pollSub)} · ${lang === 'ru' ? 'Всего в банке' : 'Total in bank'}: ${questions.length} ${selector}`;
  const view = Math.min(pollCount, available);
  pollView = view;
  if (view === 0) {
    $('pollBar').innerHTML = '';
    $('pollList').innerHTML = paywallHTML(w, w.paySub);
    $('pollPrev').disabled = true; $('pollNext').disabled = true;
    $('pollPageInfo').textContent = ''; $('pollDone').textContent = '';
    return;
  }
  const total = view;
  const done = Math.min(Object.keys(pollAnswers).length, view);
  const rightReal = Object.entries(pollAnswers).filter(([k, v]) => questions[k][3] === v && Number(k) < 1e9 && pollOrder.indexOf(Number(k)) < view).length;
  const wrong = done - rightReal;
  const start = pollPage * POLL_SIZE, end = Math.min(start + POLL_SIZE, total);
  $('pollBar').innerHTML = `
    <div class="poll-stat"><b>${done}/${total}</b><span>${w.answeredShort}</span></div>
    <div class="poll-stat right"><b>${rightReal}</b><span>${w.correctN}</span></div>
    <div class="poll-stat wrong"><b>${wrong}</b><span>${w.wrongN}</span></div>
    <div class="poll-progress" title="${w.progress}"><i style="width:${total ? (done / total * 100).toFixed(1) : 0}%"></i></div>`;
  $('pollList').innerHTML = pollOrder.slice(start, end).map((qIdx, pos) => {
    const q = questions[qIdx], picked = pollAnswers[qIdx];
    const answered = picked !== undefined;
    const opts = q[2].map((c, j) => {
      let cls = 'opt', mark = String.fromCharCode(65 + j);
      if (answered) {
        if (j === q[3]) { cls += ' correct'; mark = '✓'; }
        else if (j === picked) { cls += ' wrong'; mark = '✗'; }
        else cls += ' dim';
      }
      return `<div class="${cls}" data-q="${qIdx}" data-j="${j}" role="button" tabindex="0">
        <span class="key">${mark}</span><span>${c[L]}</span></div>`;
    }).join('');
    let expl = '';
    if (answered) {
      const ok = picked === q[3];
      expl = `<div class="expl ${ok ? 'ok' : 'no'}"><b>${ok ? w.correct : w.incorrect} · ${w.rightAnswer}: ${q[2][q[3]][L]}.</b> ${q[4][L]}</div>`;
    }
    return `<div class="q-card"><div class="q-title"><span class="q-idx">${start + pos + 1}.</span><span>${q[L]}</span></div>${opts}${expl}</div>`;
  }).join('');
  if (!PREMIUM && demoChapter) {
    $('pollList').insertAdjacentHTML('beforeend',
      paywallHTML(w, w.payPollFree.replace('{n}', Math.min(FREE_POLL_Q, all)).replace('{all}', all)));
  }
  const lastPage = Math.max(0, Math.ceil(total / POLL_SIZE) - 1);
  $('pollPrev').disabled = pollPage === 0;
  $('pollNext').disabled = pollPage >= lastPage;
  $('pollPageInfo').textContent = `${w.page} ${pollPage + 1} / ${lastPage + 1}`;
  $('pollDone').textContent = done === total && total > 0 ? `${w.finished} ${rightReal}/${total} · ${Math.round(rightReal / total * 100)}%` : '';
}
document.addEventListener('click', e => {
  const o = e.target.closest('#pollList .opt');
  if (o && !o.classList.contains('correct') && !o.classList.contains('wrong')) {
    const qIdx = Number(o.dataset.q);
    if (pollAnswers[qIdx] === undefined) { pollAnswers[qIdx] = Number(o.dataset.j); pollRender(); }
  }
  const jump = e.target.closest('[data-jump]');
  if (jump) { e.preventDefault(); toggleNav(false); const el = document.getElementById(jump.dataset.jump); if (el) { if (el.tagName === 'DETAILS') el.open = true; el.scrollIntoView({ behavior: 'smooth' }); } }
});
document.addEventListener('keydown', e => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('#pollList .opt')) { e.preventDefault(); e.target.click(); }
});
/* CTA премиум-блоков: внутри приложения — открываем оплату в профиле, иначе — в приложение */
document.addEventListener('click', e => {
  const c = e.target.closest('.pay-cta');
  if (!c) return;
  e.preventDefault(); e.stopPropagation();
  try {
    if (window.parent && window.parent !== window) { window.parent.postMessage({ ml: 'premium' }, '*'); return; }
  } catch (err) {}
  location.href = BASE + 'index.html';
});

/* ---------------- тест ---------------- */
let chosenCount = Math.min(20, questions.length), quizAnswers = {}, checked = false, quizOrder = shuffledIdx(questions.length);
function quizInit() { quizOrder = shuffledIdx(questions.length); quizAnswers = {}; checked = false; }
const quizWords = { ru: { answered:'Отвечено' }, en: { answered:'Answered' } };
function quizRender() {
  const t = content[lang], w = ui[lang], L = li();
  $('quizSub').textContent = `${w.quizSub} · ${lang === 'ru' ? 'Всего в банке' : 'Total in bank'}: ${questions.length}`;
  /* тест — всегда Premium */
  if (!PREMIUM) {
    ['countLabel', 'questionCount', 'quizHelp', 'check', 'reset'].forEach(id => { const el = $(id); if (el) el.hidden = true; });
    $('quizForm').innerHTML = paywallHTML(w, w.paySub);
    $('quizProgress').textContent = ''; $('result').textContent = ''; $('result').className = '';
    return;
  }
  ['countLabel', 'questionCount', 'quizHelp', 'check', 'reset'].forEach(id => { const el = $(id); if (el) el.hidden = false; });
  $('countLabel').textContent = w.size;
  const choices = [10, 20, 50, 100].filter(x => x < questions.length);
  if (!choices.includes(chosenCount) && chosenCount < questions.length) choices.push(chosenCount);
  choices.sort((a, b) => a - b);
  $('questionCount').innerHTML = choices.map(x => `<option value="${x}">${x}</option>`).join('') +
    `<option value="${questions.length}">${w.all} (${questions.length})</option>`;
  $('questionCount').value = String(chosenCount);
  $('quizHelp').textContent = w.help;
  const idx = quizOrder.slice(0, chosenCount);
  $('quizForm').innerHTML = idx.map((qIdx, pos) => {
    const q = questions[qIdx];
    return `<fieldset class="question"><legend>${pos + 1}. ${q[L]}</legend>` +
      q[2].map((c, j) => `<label class="option${quizAnswers[qIdx] === j ? ' picked' : ''}"><input type="radio" name="q${qIdx}" value="${j}" ${quizAnswers[qIdx] === j ? 'checked' : ''}>${c[L]}</label>`).join('') +
      `<div id="feedback${qIdx}"></div></fieldset>`;
  }).join('');
  $('check').textContent = w.check; $('reset').textContent = w.reset;
  const done = idx.filter(i => quizAnswers[i] !== undefined).length;
  $('quizProgress').textContent = `${quizWords[lang].answered}: ${done}/${idx.length}`;
  if (checked) quizFeedback(false); else { $('result').textContent = ''; $('result').className = ''; }
}
function quizFeedback(save) {
  const t = content[lang], w = ui[lang], L = li(), idx = quizOrder.slice(0, chosenCount);
  let score = 0;
  idx.forEach(qIdx => {
    const q = questions[qIdx], ok = quizAnswers[qIdx] === q[3];
    if (ok) score++;
    const el = $('feedback' + qIdx);
    el.className = 'feedback' + (ok ? '' : ' bad');
    el.textContent = `${ok ? w.correct : w.incorrect}. ${!ok ? w.rightAnswer + ': ' + q[2][q[3]][L] + '. ' : ''}${q[4][L]}`;
  });
  const percent = Math.round(score / idx.length * 100);
  const r = $('result');
  r.textContent = `${w.score}: ${score}/${idx.length} · ${percent}%`;
  r.className = percent >= 70 ? 'ok' : 'bad';
  if (save) {
    try { localStorage.setItem(historyKey, JSON.stringify({ score, total: idx.length, percent, date: new Date().toISOString() })); } catch { }
    renderHistory();
  }
}
function renderHistory() {
  const t = content[lang], w = ui[lang];
  let saved = null; try { saved = JSON.parse(localStorage.getItem(historyKey) || 'null'); } catch { }
  $('history').textContent = saved ? `${w.last}: ${saved.score}/${saved.total} · ${saved.percent}%` : w.noHistory;
}

/* ---------------- tabs ---------------- */
function switchTab(name) {
  document.querySelectorAll('.tab').forEach(b => b.classList.toggle('active', b.dataset.tab === name));
  $('panel-notes').hidden = name !== 'notes';
  $('panel-poll').hidden = name !== 'poll';
  $('panel-quiz').hidden = name !== 'quiz';
  try { history.replaceState(null, '', '#' + name); } catch { }
}

/* ---------------- language ---------------- */
function uiLabels() {
  const w = ui[lang];
  document.querySelectorAll('[data-ui]').forEach(el => { el.textContent = w[el.dataset.ui]; });
  $('pollTitle').textContent = w.poll;
  $('quizTitle').textContent = w.quiz;
  $('pollPrev').textContent = '← ' + w.prev;
  $('pollNext').textContent = w.next + ' →';
  $('pollRestart').textContent = w.restart;
  const nav = $('navigator'), btn = $('navToggle');
  btn.querySelector('.lbl').textContent = w.chapters;
}
function render() {
  const t = content[lang], L = li();
  document.documentElement.lang = lang;
  $('title').textContent = t.title;
  $('subtitle').textContent = t.subtitle;
  document.querySelectorAll('[data-lang]').forEach(x => x.classList.toggle('active', x.dataset.lang === lang));
  uiLabels();
  buildNavigator();
  renderNotes();
  pollRender();
  quizRender();
  renderHistory();
  const active = document.querySelector('.tab.active')?.dataset.tab || 'notes';
  switchTab(active);
}

/* ---------------- wire up ---------------- */
document.querySelectorAll('[data-lang]').forEach(x => x.addEventListener('click', () => {
  lang = x.dataset.lang;
  try { localStorage.setItem('medilibrary-language', lang); } catch { }
  render();
}));
$('navToggle').addEventListener('click', () => toggleNav());
document.addEventListener('keydown', e => { if (e.key === 'Escape') toggleNav(false); });
document.querySelectorAll('.tab').forEach(b => b.addEventListener('click', () => switchTab(b.dataset.tab)));
$('pollPrev')?.addEventListener('click', () => { if (pollPage > 0) { pollPage--; pollRender(); } });
$('pollNext')?.addEventListener('click', () => { if ((pollPage + 1) * POLL_SIZE < pollView) { pollPage++; pollRender(); } });
$('pollRestart')?.addEventListener('click', () => { pollInit(); pollRender(); });
$('questionCount').addEventListener('change', e => { chosenCount = Number(e.target.value); quizInit(); quizRender(); });
$('quizForm').addEventListener('change', e => {
  if (e.target.matches('input[type=radio]')) {
    quizAnswers[Number(e.target.name.slice(1))] = Number(e.target.value);
    checked = false;
    document.querySelectorAll('.feedback').forEach(x => { x.className = ''; x.textContent = ''; });
    $('result').textContent = '';
    const idx = quizOrder.slice(0, chosenCount);
    $('quizProgress').textContent = `${quizWords[lang].answered}: ${idx.filter(i => quizAnswers[i] !== undefined).length}/${idx.length}`;
    document.querySelectorAll('#quizForm .option').forEach(l => l.classList.toggle('picked', l.querySelector('input')?.checked));
  }
});
$('check').onclick = () => {
  if (quizOrder.slice(0, chosenCount).some(i => quizAnswers[i] === undefined)) { $('result').textContent = ui[lang].needAll; $('result').className = ''; return; }
  checked = true; quizFeedback(true);
};
$('reset').onclick = () => { quizInit(); quizRender(); $('panel-quiz').scrollIntoView({ behavior: 'smooth' }); };

pollInit(); quizInit();
if (location.hash === '#quiz') switchTab('quiz'); else if (location.hash === '#poll') switchTab('poll');
render();
function refreshPremium() {
  const next = isPremium();
  if (next === PREMIUM) return;
  PREMIUM = next;
  render();
}
window.addEventListener('storage', e => {
  if (!e.key || ['ml-premium-until', 'ml-profile', 'ml-admin-users', 'ml-device-token'].includes(e.key)) refreshPremium();
});
window.addEventListener('focus', refreshPremium);
window.addEventListener('pageshow', refreshPremium);

/* Premium bridge: only the trusted parent frame can update this signal. */
window.addEventListener('message', e => {
  if (window.parent === window || e.source !== window.parent) return;
  const data = e.data;
  if (!data || data.ml !== 'premium-state') return;
  bridgedPremium = {
    premium: data.premium === true,
    until: Number(data.until || 0)
  };
  refreshPremium();
});
try {
  if (window.parent !== window) window.parent.postMessage({ ml: 'premium-ready' }, '*');
} catch (e) {}

document.addEventListener('change', e => { if (e.target.id === 'pollCountSelect') { pollCount = Number(e.target.value); pollInit(); pollRender(); } });
