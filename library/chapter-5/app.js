let lang=localStorage.getItem('medilibrary-language')||'ru';
let chosenCount=Math.min(20,questions.length),answers={},checked=false;
const $=id=>document.getElementById(id);
const chapterKey=location.pathname.match(/chapter-(\d+)/)?.[1]||'1';
const historyKey='medilibrary-ch'+chapterKey;
function shuffled(){const out=questions.map((_,i)=>i);for(let i=out.length-1;i>0;i--){const j=Math.floor(Math.random()*(i+1));[out[i],out[j]]=[out[j],out[i]]}return out}
let order=shuffled();
const words={ru:{size:'Вопросов в тесте',all:'Все вопросы',help:'Вопросы перемешиваются. Смените язык — ответы сохранятся.',answered:'Отвечено',last:'Последний результат'},en:{size:'Questions per test',all:'All questions',help:'Questions are shuffled. Your answers stay when you change language.',answered:'Answered',last:'Last result'}};
const toolbar=document.createElement('div');toolbar.className='quiz-toolbar';toolbar.innerHTML='<label for="questionCount" id="countLabel"></label><select id="questionCount" aria-describedby="quizHelp"></select><p id="quizHelp"></p><span id="answerProgress" aria-live="polite"></span>';$('quizForm').before(toolbar);
function activeIndices(){return order.slice(0,chosenCount)}
function render(){
 const t=content[lang],w=words[lang],li=lang==='ru'?0:1;document.documentElement.lang=lang;
 for(const [id,key] of [['title','title'],['subtitle','subtitle'],['back','back'],['notes','notes'],['questionnaire','questionnaire'],['source','source'],['quizTitle','quiz'],['check','check'],['reset','reset'],['download','download'],['gotoquiz','quiz']])$(id).textContent=t[key];
 $('download').href='chapter-'+chapterKey+'-'+lang+'.pdf';$('asideText').textContent=lang==='ru'?'Конспект и самопроверка':'Notes and self-assessment';
 document.querySelectorAll('[data-lang]').forEach(x=>x.classList.toggle('active',x.dataset.lang===lang));
 $('sections').innerHTML=t.sections.map(([h,p])=>`<section><h3>${h}</h3><p>${p}</p></section>`).join('');$('prompts').innerHTML=t.prompts.map(p=>`<li>${p}</li>`).join('');
 let saved=null;try{saved=JSON.parse(localStorage.getItem(historyKey)||'null')}catch{}$('history').textContent=saved?`${t.history}: ${saved.score}/${saved.total} · ${saved.percent}%`:t.noHistory;
 $('countLabel').textContent=w.size;const choices=[10,20,50,100].filter(x=>x<questions.length);if(!choices.includes(chosenCount)&&chosenCount<questions.length)choices.push(chosenCount);choices.sort((a,b)=>a-b);$('questionCount').innerHTML=choices.map(x=>`<option value="${x}">${x}</option>`).join('')+`<option value="${questions.length}">${w.all} (${questions.length})</option>`;$('questionCount').value=String(chosenCount);$('quizHelp').textContent=w.help;
 const indices=activeIndices();$('quizForm').innerHTML=indices.map((index,pos)=>{const q=questions[index];return `<fieldset class="question"><legend>${pos+1}. ${q[li]}</legend>${q[2].map((c,j)=>`<label class="option"><input type="radio" name="q${index}" value="${j}" ${answers[index]===j?'checked':''}>${c[li]}</label>`).join('')}<div id="feedback${index}"></div></fieldset>`}).join('');
 updateProgress();if(checked)showFeedback(false);else $('result').textContent='';
}
function updateProgress(){const indices=activeIndices();$('answerProgress').textContent=`${words[lang].answered}: ${indices.filter(i=>answers[i]!==undefined).length}/${indices.length}`}
function showFeedback(save){const t=content[lang],li=lang==='ru'?0:1,indices=activeIndices();let score=0;indices.forEach(index=>{const q=questions[index],ok=answers[index]===q[3];if(ok)score++;const el=$('feedback'+index);el.className='feedback'+(ok?'':' bad');el.textContent=`${ok?t.correct:t.incorrect}. ${!ok?t.correctAnswer+': '+q[2][q[3]][li]+'. ':''}${q[4][li]}`});const percent=Math.round(score/indices.length*100);$('result').textContent=`${t.score}: ${score}/${indices.length} · ${percent}%`;if(save){try{localStorage.setItem(historyKey,JSON.stringify({score,total:indices.length,percent,date:new Date().toISOString()}))}catch{}$('history').textContent=`${t.history}: ${score}/${indices.length} · ${percent}%`}}
document.querySelectorAll('[data-lang]').forEach(x=>x.addEventListener('click',()=>{lang=x.dataset.lang;try{localStorage.setItem('medilibrary-language',lang)}catch{}render()}));
$('quizForm').addEventListener('change',e=>{if(e.target.matches('input[type=radio]')){answers[Number(e.target.name.slice(1))]=Number(e.target.value);checked=false;document.querySelectorAll('.feedback').forEach(x=>{x.className='';x.textContent=''});$('result').textContent='';updateProgress()}});
$('questionCount').addEventListener('change',e=>{chosenCount=Number(e.target.value);answers={};checked=false;order=shuffled();render()});
$('check').onclick=()=>{if(activeIndices().some(i=>answers[i]===undefined)){$('result').textContent=content[lang].answered;return}checked=true;showFeedback(true)};
$('reset').onclick=()=>{answers={};checked=false;order=shuffled();render();$('quiz').scrollIntoView({behavior:'smooth'})};render();
