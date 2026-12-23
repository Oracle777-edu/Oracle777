const {JSDOM, VirtualConsole} = require('jsdom');
const fs = require('fs');
const file = process.argv[2];
const html = fs.readFileSync('/home/user/Oracle777/index.html','utf8');
const vc = new VirtualConsole();
const errors = [];
vc.on('jsdomError', e => errors.push('jsdomError: '+String(e.message||e).slice(0,300)));
vc.on('error', (...a) => errors.push('console.error: '+a.map(String).join(' ').slice(0,300)));
const dom = new JSDOM(html, {url:'https://oracle777-edu.github.io/Oracle777/', runScripts:'outside-only', pretendToBeVisual:true, virtualConsole: vc});
const w = dom.window;
w.fetch = () => Promise.resolve(new w.Response('{}',{status:200,headers:{'content-type':'application/json'}}));
if(!w.matchMedia) w.matchMedia = () => ({matches:false, media:'', onchange:null, addListener(){}, removeListener(){}, addEventListener(){}, removeEventListener(){}, dispatchEvent(){return false}});
class RO { observe(){} unobserve(){} disconnect(){} }
w.ResizeObserver = w.ResizeObserver || RO;
w.IntersectionObserver = w.IntersectionObserver || class { observe(){} unobserve(){} disconnect(){} takeRecords(){return[]} };
w.scrollTo = () => {};
let code = fs.readFileSync(file,'utf8')
  .replace(/^import[^\n]*\n/, '')
  .replace(/import\.meta/g, '({url:""})');
try { w.eval(code); } catch(e){ errors.push('EVAL: '+String(e.stack||e).split('\n').slice(0,6).join(' || ')); }
setTimeout(()=>{
  const root = w.document.getElementById('root');
  console.log('FILE:', file);
  console.log('root children:', root ? root.children.length : 'NO ROOT');
  console.log('root html head:', (root?root.innerHTML:'').slice(0,200).replace(/\n/g,' '));
  console.log('errors('+errors.length+'):');
  errors.slice(0,10).forEach(e=>console.log(' -', e.slice(0,500)));
  process.exit(0);
}, 5000);
