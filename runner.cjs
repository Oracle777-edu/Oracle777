const {JSDOM, VirtualConsole} = require('jsdom');
const fs = require('fs');
const file = process.argv[2];
const html = fs.readFileSync('/home/user/Oracle777/index.html','utf8');
const vc = new VirtualConsole();
const errors = [];
vc.on('jsdomError', e => errors.push('jsdomError: '+String(e.message||e).slice(0,300)));
const dom = new JSDOM(html, {url:'https://oracle777-edu.github.io/Oracle777/', runScripts:'outside-only', pretendToBeVisual:true, virtualConsole: vc});
const w = dom.window;
// стабы
w.fetch = () => Promise.resolve(new Response('{"ok":true}', {status:200, headers:{'content-type':'application/json'}}));
if(!w.matchMedia) w.matchMedia = () => ({matches:false, media:'', onchange:null, addListener(){}, removeListener(){}, addEventListener(){}, removeEventListener(){}, dispatchEvent(){return false}});
class RO { observe(){} unobserve(){} disconnect(){} }
w.ResizeObserver = w.ResizeObserver || RO;
w.IntersectionObserver = w.IntersectionObserver || class { observe(){} unobserve(){} disconnect(){} takeRecords(){return[]} };
w.scrollTo = () => {};
// экспорт в node global
const skip = new Set(['window','global','globalThis','process','Buffer','eval','fetch','Response','Request','Headers']);
for (const k of Object.getOwnPropertyNames(w)) {
  if (skip.has(k)) continue;
  try { if (!(k in global)) { const v = w[k]; if (typeof v === 'function') global[k] = v.bind(w); else global[k] = v; } } catch(e){}
}
global.window = w; global.self = w; global.document = w.document;
global.requestAnimationFrame = w.requestAnimationFrame ? w.requestAnimationFrame.bind(w) : (cb)=>setTimeout(cb,16);
global.cancelAnimationFrame = w.cancelAnimationFrame ? w.cancelAnimationFrame.bind(w) : clearTimeout;
const origErr = console.error;
console.error = (...a) => { errors.push('console.error: '+a.map(x=>{try{return String(x&&x.stack||x)}catch(e){return '?'}}).join(' ').slice(0,400)); };
const origWarn = console.warn;
console.warn = (...a) => { errors.push('console.warn: '+a.map(String).join(' ').slice(0,200)); };
process.on('uncaughtException', e => errors.push('uncaught: '+String(e.stack||e).split('\n').slice(0,4).join(' | ')));
process.on('unhandledRejection', e => errors.push('rejection: '+String(e&&e.stack||e).split('\n').slice(0,4).join(' | ')));
import(file).then(() => {
  setTimeout(report, 5000);
}).catch(e => {
  errors.push('IMPORT: '+String(e.stack||e).split('\n').slice(0,6).join(' || '));
  setTimeout(report, 100);
});
function report(){
  const root = w.document.getElementById('root');
  console.log('FILE:', file);
  console.log('root children:', root ? root.children.length : 'NO ROOT');
  console.log('root head:', (root?root.innerHTML:'').slice(0,200).replace(/\s+/g,' '));
  console.log('errors('+errors.length+'):');
  errors.slice(0,10).forEach(e=>console.log(' -', e.slice(0,500)));
  process.exit(0);
}
