#!/usr/bin/env node
// Генератор D1-совместимых бандлов сайта из исходных бандлов (не меняет оригиналы!).
// Вход:  assets/index-v76.js (побайтово как в master), assets/patient3d-app-C2Eq-2jm.js (как в master).
// Выход: assets/index-v77.js, assets/patient3d-app-d1.js.
// Каждая замена проверяется по точному количеству вхождений, чтобы ни одна не пропала молча.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function replaceExact(text, oldStr, newStr, expected = 1, label = '') {
  const count = text.split(oldStr).length - 1;
  if (count !== expected) {
    throw new Error(`[build-frontend-d1] Ожидали ${expected} вхождений, получили ${count} (${label}): ${oldStr.slice(0, 120)}...`);
  }
  return text.split(oldStr).join(newStr);
}


function replaceSliceFn(text, startMark, nextMark, newCode, label = '') {
  const c = text.split(startMark).length - 1;
  if (c !== 1) throw new Error(`[build-frontend-d1] startMark count=${c} (${label}): ${startMark}`);
  const i = text.indexOf(startMark);
  const j = text.indexOf(nextMark, i + startMark.length);
  if (j <= i) throw new Error(`[build-frontend-d1] nextMark не найден после ${label}: ${nextMark}`);
  const oldSlice = text.slice(i, j);
  return text.slice(0, i) + newCode + text.slice(j);
}

function sliceBetween(text, startMark, endMark, label) {
  const i = text.indexOf(startMark);
  if (i < 0) throw new Error(`[build-frontend-d1] Не найдено начало среза ${label}: ${startMark.slice(0, 80)}`);
  const j = text.indexOf(endMark, i);
  if (j <= i) throw new Error(`[build-frontend-d1] Не найден конец среза ${label} после ${i}`);
  return { text: text.slice(i, j), i, j };
}

// ---------- 1. index-v77.js ----------
const srcV76 = fs.readFileSync(path.join(ROOT, 'assets/index-v76.js'), 'utf8');
let v77 = srcV76;

// Заменяем целиком легаси-функции синхронизации/грантов с точными границами функций (оригинал остаётся в index-v76.js).
v77 = replaceSliceFn(v77, 'function jM(e){', 'async function hN(){',
  'async function jM(e){try{if(window.__MLP_D1__&&e&&typeof e==="object")return await window.__MLP_D1__.upsertRegistry(e)}catch{}return!0}', 'jM');

v77 = replaceSliceFn(v77, 'async function hN(){', 'async function Yk(){',
  'async function hN(){try{if(window.__MLP_D1__)return await window.__MLP_D1__.hN({limit:1000})}catch{}return{ok:!1,users:[]}}', 'hN');

v77 = replaceSliceFn(v77, 'async function SM(e){', 'async function zM(e,t){',
  'async function SM(e){const t=e||kv();try{localStorage.setItem("medilingua_intro_seen","1"),localStorage.setItem("ml-intro-seen-v1","1")}catch{}try{if(window.__MLP_D1__)return await window.__MLP_D1__.markIntroSeen(t)}catch{}return!1}', 'SM');

v77 = replaceSliceFn(v77, 'async function zM(e,t){', 'async function l8(e,t){',
  'async function zM(e,t){try{if(window.__MLP_D1__)return await window.__MLP_D1__.checkIntroSeen(e)}catch{}try{return localStorage.getItem("medilingua_intro_seen")==="1"||localStorage.getItem("ml-intro-seen-v1")==="1"}catch{return!1}}', 'zM (только по id e, без имени)');

v77 = replaceSliceFn(v77, 'async function l8(e,t){', 'async function AM(e){',
  'async function l8(e,t){try{if(window.__MLP_D1__)return await window.__MLP_D1__.adminSetBlocked(e,!!t)}catch{}return!1}', 'l8');

v77 = replaceSliceFn(v77, 'async function AM(e){', 'async function Px(){',
  'async function AM(e){try{if(window.__MLP_D1__)return await window.__MLP_D1__.isBlocked(e)}catch{}return null}', 'AM');

v77 = replaceSliceFn(v77, 'async function Px(){', 'async function ib(e,t){',
  'async function Px(){try{return window.__MLP_D1__?window.__MLP_D1__.revokeMapSync():{}}catch{return{}}}', 'Px');

v77 = replaceSliceFn(v77, 'async function ib(e,t){', 'const Ma=',
  'async function ib(e,t){try{if(window.__MLP_D1__)return await window.__MLP_D1__.setRevokeAdmin(e,!!t)}catch{}return!1}', 'ib');

v77 = replaceSliceFn(v77, 'async function e2(){', 'async function wN(e){',
  'async function e2(){return[]}', 'e2 (права в D1 полях профиля, а не MLG2 списках)');

v77 = replaceSliceFn(v77, 'async function kf(e,t){', 'const yM=',
  'async function kf(e,t){try{if(window.__MLP_D1__&&window.__MLP_D1__.verifyPremiumLocal)return await window.__MLP_D1__.verifyPremiumLocal(e,t)}catch{}return 0}', 'kf');
v77 = replaceSliceFn(v77, 'async function Wv(e,t){', 'function kM(){',
  'async function Wv(e,t){try{if(window.__MLP_D1__&&window.__MLP_D1__.verifyMockLocal)return await window.__MLP_D1__.verifyMockLocal(e,t)}catch{}return 0}', 'Wv');

v77 = replaceSliceFn(v77, 'async function Zs(e,t,n){', 'async function Zv(){',
  'async function Zs(e,t,n){try{if(window.__MLP_D1__&&window.__MLP_D1__.verifyGrantLocal)return await window.__MLP_D1__.verifyGrantLocal(e,t,n)}catch{}return 0}', 'Zs');

v77 = replaceSliceFn(v77, 'async function wv(e){', 'async function GM(e){',
  'async function wv(e){try{if(window.__MLP_D1__)return await window.__MLP_D1__.adminGrant(e||{})}catch{}return{ok:!1,reason:"network"}}', 'wv');

v77 = replaceSliceFn(v77, 'async function GM(e){', 'async function jN(e){',
  'async function GM(e){try{if(window.__MLP_D1__)return await window.__MLP_D1__.adminRedeemCode(e||{})}catch{}return{ok:!1,reason:"network"}}', 'GM');

v77 = replaceSliceFn(v77, 'async function jN(e){', 'function KM(e,t){',
  'async function jN(e){return!0}', 'jN');

v77 = replaceSliceFn(v77, 'async function i9(e){', 'const n2="ml-admin-pass-hash"',
  'async function i9(e){const t=Array.isArray(e)?e:[];return{events:[],totals:{entries:0,exits:0},checkedDevices:t.length,failedDevices:0,failedDeviceIds:[]}}', 'i9');

// CR: рейтинг дашборда работает через D1 независимо от At() и не стирает список при сбое.
v77 = replaceExact(
  v77,
  'B.useEffect(()=>{if(!At()){de("error");return}let W=!0;const ye=async()=>{const we=await hN();W&&(we.ok&&te(we.users),de(we.ok?"ok":"error"))};ye();const ke=window.setInterval(ye,6e4);return()=>{W=!1,window.clearInterval(ke)}},[])',
  'B.useEffect(()=>{let W=!0;const ye=async()=>{const we=await hN();W&&(we.ok&&we.users&&we.users.length&&te(we.users),de(we.ok?"ok":"error"))};ye();const ke=window.setInterval(ye,3e4);return()=>{W=!1,window.clearInterval(ke)}},[])',
  1, 'CR leaderboard effect',
);

// R9: применение entitlements из D1 в React ($n) без перезагрузки и разовые попытки по MLG2 билетам.
v77 = replaceExact(
  v77,
  '[P,I]=$n("ml-premium-until",cM()),R=P>Date.now()/1e3,[q,G]=$n("ml-mock-until",kM()),ee=q>Date.now()/1e3,',
  '[P,I]=$n("ml-premium-until",cM()),[pLv,sPLv]=B.useState(()=>{try{return localStorage.getItem("ml-d1-p-life")==="1"}catch{return!1}}),R=P>Date.now()/1e3||pLv,[q,G]=$n("ml-mock-until",kM()),[mLv,sMLv]=B.useState(()=>{try{return localStorage.getItem("ml-d1-m-life")==="1"}catch{return!1}}),ee=q>Date.now()/1e3||mLv,',
  1, 'R9 premium/mock state vars',
);

v77 = replaceExact(
  v77,
  'ne=B.useRef(de);B.useEffect(()=>{ne.current=de},[de]);',
  `ne=B.useRef(de);B.useEffect(()=>{ne.current=de},[de]);B.useEffect(()=>{const ev=evArg=>{const d=(evArg&&evArg.detail)||(window.__MLP_D1__&&window.__MLP_D1__.entitlements)||{};const lsP=Number(JSON.parse(localStorage.getItem('ml-premium-until')||'0'))||0;const lsM=Number(JSON.parse(localStorage.getItem('ml-mock-until')||'0'))||0;const pl=d.premiumLifetime!==undefined?!!d.premiumLifetime:lsP>=4102444800;const ml2=d.mockLifetime!==undefined?!!d.mockLifetime:lsM>=4102444800;const pFinal=pl?4102444800:(Number(d.premiumUntil)||lsP);const mFinal=ml2?4102444800:(Number(d.mockUntil)||lsM);sPLv(!!pl),sMLv(!!ml2);try{localStorage.setItem('ml-d1-p-life',pl?'1':'0'),localStorage.setItem('ml-d1-m-life',ml2?'1':'0')}catch{}I(pFinal||0),G(mFinal||0)},ea=()=>{try{const a=JSON.parse(localStorage.getItem('ml-mock-attempts')||'{}');a&&typeof a==='object'&&ae(pr=>({...pr,...a}))}catch{}},tg=async eArg=>{const ls=eArg&&eArg.detail&&Array.isArray(eArg.detail.tickets)?eArg.detail.tickets:[];for(const it of ls){if(!it||typeof it.kind!=='string'||it.kind.indexOf('attempt-')!==0||ne.current.includes(it.id))continue;const okT=window.__MLP_D1__&&window.__MLP_D1__.verifyTicket?await window.__MLP_D1__.verifyTicket(kv(),it):!1;if(!okT)continue;ne.current=[...ne.current,it.id],Q(ne.current);const sh=it.kind.slice(8);ae(pr=>({...pr,[sh]:(pr[sh]||0)+1}))}};return window.addEventListener('ml-d1-entitlements',ev),window.addEventListener('ml-d1-grant-tickets',tg),window.addEventListener('ml-d1-attempts-local',ea),()=>{window.removeEventListener('ml-d1-entitlements',ev),window.removeEventListener('ml-d1-grant-tickets',tg),window.removeEventListener('ml-d1-attempts-local',ea)}},[]);`,
  1, 'R9 ml-d1-entitlements listener',
);

// Полностью убираем старый опрос грантов из TextDB в R9 (права приходят из D1 через мост /me и событие ml-d1-entitlements):
v77 = replaceSliceFn(
  v77,
  'B.useEffect(()=>{if(!At())return;let Be=!0;const Ie=async()=>{const[wt,Tn]=await Promise.all([e2(),Px()]);',
  'function re(Be,Ie,yt,wt)',
  'B.useEffect(()=>{},[W]);',
  'old R9 grants/revoke poll',
);

// R9: sync своего профиля в D1 не привязан к At() (старый TextDB-флаг локального облака)
v77 = replaceExact(
  v77,
  'if(At()){let Be=!0,Ie=!1,yt=0,wt;const Tn=async()=>',
  'if(true){let Be=!0,Ie=!1,yt=0,wt;const Tn=async()=>',
  1, 'R9 sync effect At() gate',
);

// R9: проверка/опрос блокировки с сервера D1 (без reload и без At() гейта).
v77 = replaceExact(
  v77,
  'B.useEffect(()=>{if(!At())return;let Be=!0;const Ie=async()=>{const wt=await AM(W);Be&&wt===!0&&r(!0)};Ie();const yt=window.setInterval(Ie,12e4);return()=>{Be=!1,window.clearInterval(yt)}},[W])',
  'B.useEffect(()=>{let Be=!0;const Ie=async()=>{const wt=await AM(W);Be&&wt!==null&&r(!!wt)};Ie();const yt=window.setInterval(Ie,15e3);return()=>{Be=!1,window.clearInterval(yt)}},[W])',
  1, 'R9 block poll effect',
);

// Me / lt — активация кодов ТОЛЬКО через D1 мост (сервер /redeem первичен + проверенный мостом офлайн ECDSA фолбэк):
{
  const { text: pair } = sliceBetween(v77, 'async function Me(Be){let Ie=await kf(W,Be);', 'function A(Be,Ie){h({open:!0,kind:Be,mockKind:Ie})}', 'Me/lt');
  const cut = pair.indexOf('async function lt(Be){');
  if (cut < 0) throw new Error('Me/lt разделитель не найден');
  const origMe = pair.slice(0, cut);
  const origLt = pair.slice(cut);
  const meSucc = origMe.slice(origMe.indexOf('Ie>0?(') + 6, origMe.lastIndexOf(',!0):!1}'));
  const ltSucc = origLt.slice(origLt.indexOf('Ie>0?(') + 6, origLt.lastIndexOf(',!0):!1}'));
  const newMe = `async function Me(Be){if(!window.__MLP_D1__||typeof Be!=='string'||!Be.trim())return!1;const r0=await window.__MLP_D1__.redeemOwn(Be.trim(),'premium').catch(()=>null);if(r0&&r0.ok){if(r0.attemptOnly)return!0;if(!(r0.until>0))return!1;const Ie=r0.until;${meSucc};return!0}return!1}`;
  const newLt = `async function lt(Be){if(!window.__MLP_D1__||typeof Be!=='string'||!Be.trim())return!1;const r0=await window.__MLP_D1__.redeemOwn(Be.trim(),'mock').catch(()=>null);if(r0&&r0.ok){if(r0.attemptOnly)return!0;if(!(r0.until>0))return!1;const Ie=r0.until;${ltSucc};return!0}return!1}`;
  v77 = replaceExact(v77, pair, newMe + newLt, 1, 'Me+lt clean');
}

// Интро: серверный introSeen (zM/SM) вызывается независимо от At(), но по id устройства.
v77 = replaceExact(
  v77,
  'let q=!1;if(At()&&navigator.onLine&&(q=await Promise.race([zM(e,t.name),new Promise(G=>window.setTimeout(()=>G(!1),1800))])),!!I){if(q){V8();return}i(!0)}',
  'let q=!1;q=await Promise.race([zM(e),new Promise(G=>window.setTimeout(()=>G(!1),2500))]);if(I){if(q){V8();return}i(!0)}',
  1, 'UR intro zM call',
);
v77 = replaceExact(
  v77,
  'V8(),At()&&navigator.onLine&&SM(e)}',
  'V8(),SM(e)}',
  1, 'UR intro SM call on close',
);

// He — админская синхронизация пользователей из D1 (MLA2 /v1/admin/profiles или публичный /v1/leaderboard).
{
  const { text: sliceH } = sliceBetween(v77, 'async function He(le=!1){if(!At()){st("fail");return}', 'B.useEffect(()=>{x&&We()},[x,t.length,u.length,e.name])', 'He');
  const newHe = 'async function He(le=!1){Nt("syncing"),st("loading");try{const M=window.__MLP_D1__;const rs=M&&M.adminSyncUsers?await M.adminSyncUsers():{ok:!1,users:[]};if(!rs||!rs.ok){st("fail"),Nt("fail");return}const $e=rs.users||[];g9($e.map(rt=>({id:rt.id,name:rt.name||"Студент",avatar:rt.avatar,device:rt.id,firstSeen:rt.firstSeen||rt.createdAt||rt.lastSeen,lastSeen:rt.lastSeen||new Date().toISOString(),blocked:!!(rt.blocked||$s(rt.id)),tests:rt.tests??0,questions:rt.questions??0,accuracy:rt.accuracy??0,germanCards:rt.germanCards??0,tasks:rt.tasks??0,results:rt.tests??0,premium:!!rt.premium,premiumUntil:rt.premiumUntil||0,premiumIntent:rt.premiumIntent,premiumIntentAt:rt.premiumIntentAt,mock:!!rt.mock,mockUntil:rt.mockUntil||0,visits:0,source:"import"}))),R(Uo()),oe([]),Ne({entries:0,exits:0}),st("ok"),Nt("ok"),le||ne(`Синхронизировано из D1: ${$e.length} пользователей`)}catch{Nt("fail"),st("fail")}}';
  v77 = replaceExact(v77, sliceH, newHe, 1, 'He');
}
v77 = replaceExact(
  v77,
  'B.useEffect(()=>{x&&At()&&He(!0)},[x]);',
  'B.useEffect(()=>{x&&He(!0)},[x]);',
  1, 'admin auto He on open',
);

// je — блок/разблок в админке: мгновенно React (R(Uo())), затем сервер D1 через MLA2 (l8), без перезагрузки страницы.
{
  const { text: sliceJ } = sliceBetween(v77, 'function je(le){const $e=le.device||le.id;le.blocked?', 'async function tt(le){', 'je');
  const newJe = 'function je(le){const $e=le.device||le.id,nb=!le.blocked;nb?l9($e):c9($e);try{oa(ii,Mi(ii,[]).map(rt=>rt&&(rt.id===$e||rt.device===$e)?{...rt,blocked:nb}:rt))}catch{}l8($e,nb).then(ok=>{if(!ok)ne(nb?"Заблокировано локально (для записи в D1 нужен grant-ключ администратора в localStorage ml-admin-grant-key)":"Разблокировано локально (для записи в D1 нужен grant-ключ)")});pi(e.name,nb?`Заблокирован пользователь: ${le.name}`:`Разблокирован пользователь: ${le.name}`,$e),ne(nb?`Пользователь ${le.name} заблокирован`:`Пользователь ${le.name} разблокирован`),R(Uo()),J(rt=>rt?Uo().find(Cn=>Cn.id===rt.id)??null:null),L(null),window.dispatchEvent(new Event("ml-admin-block-changed"))}';
  v77 = replaceExact(v77, sliceJ, newJe, 1, 'je');
}

// nt (grant premium days): убрать снятие revoke из старого облака по At(), пусть D1 PATCH сделает правильный срок.
v77 = replaceExact(
  v77,
  'try{At()&&(await ib($e,!1),we(void 0));const rt=await wv({device:$e,kind:"premium",days:gt,by:e.name||"Администратор"})',
  'try{const rt=await wv({device:$e,kind:"premium",days:gt,by:e.name||"Администратор"})',
  1, 'nt grant premium',
);

// me (admin revoke premium): отзыв сразу на сервере в D1 (premiumUntil:0, premiumLifetime:false) по MLA2.
{
  const { text: sliceMR } = sliceBetween(v77, 'async function me(){const le=K;if(!le)return;const $e=le.device||le.id;Ue(!0);', 'async function ut(){', 'me (admin revoke)');
  const newMR = 'async function me(){const le=K;if(!le)return;const $e=le.device||le.id;Ue(!0);try{const okR=await ib($e,!0);const gt=await Px();we(gt[$e]),m9($e,le.name),R(Uo()),J(Uo().find(gt=>gt.id===le.id)??null),ne(okR?`Premium отозван у ${le.name} на сервере D1 — у ученика выключится автоматически без перезагрузки`:`Отзыв на сервере не выполнен: вставьте действующий grant-ключ администратора (ml-admin-grant-key).`)}finally{Ue(!1)}}';
  v77 = replaceExact(v77, sliceMR, newMR, 1, 'admin me');
}

v77 = 'import "../client/d1-bridge.mjs";\n' + v77;
fs.writeFileSync(path.join(ROOT, 'assets/index-v77.js'), v77, 'utf8');
console.log('Wrote assets/index-v77.js:', v77.length, 'chars (original index-v76.js untouched:', srcV76.length, ')');

// ---------- 2. patient3d-app-d1.js ----------
const src3D = fs.readFileSync(path.join(ROOT, 'assets/patient3d-app-C2Eq-2jm.js'), 'utf8');
let b77 = src3D;

b77 = replaceExact(
  b77,
  'async function w0(s){if(!Qi())return!1;const c=await mr(dr)??{};return c[s.id]=s,z0(Mt,q0(c))}',
  'async function w0(s){try{if(window.__MLP_D1__&&s&&typeof s==="object")return await window.__MLP_D1__.upsertRegistry(s)}catch{}return!0}',
  1, '3D w0',
);

b77 = replaceExact(
  b77,
  'async function S0(){const s=await mr(dr);return s?Object.entries(s).map(([c,d])=>({...d,id:d.id||c})).filter(c=>c&&c.name):[]}',
  'async function S0(){try{if(window.__MLP_D1__){const r=await window.__MLP_D1__.hN({limit:1000});return r&&r.ok&&Array.isArray(r.users)?r.users:[]}}catch{}return[]}',
  1, '3D S0',
);

b77 = replaceExact(
  b77,
  'async function x0(s){if(!Qi())return null;const c=await mr(`${dr}-blocked`);return c===null?null:c[s]===!0}',
  'async function x0(s){try{if(window.__MLP_D1__)return await window.__MLP_D1__.isBlocked(s)}catch{}return null}',
  1, '3D x0',
);

b77 = replaceExact(
  b77,
  'async function A0(){return await mr(`${dr}-revoke`)??{}}',
  'async function A0(){try{return window.__MLP_D1__?window.__MLP_D1__.revokeMapSync():{}}catch{return{}}}',
  1, '3D A0',
);

// 3D: стейты бессрочного premium/mock, дополненные значениями из D1 (для ограниченных сроков работает Ea/X):
b77 = replaceExact(
  b77,
  '[Ea,ba]=Mi("ml-premium-until",u0()),ya=Ea>Date.now()/1e3,[X,na]=Mi("ml-mock-until",g0()),va=X>Date.now()/1e3,',
  '[Ea,ba]=Mi("ml-premium-until",u0()),[pLife3,sPLife3]=O.useState(()=>{try{return localStorage.getItem("ml-d1-p-life-3")==="1"}catch{return!1}}),ya=Ea>Date.now()/1e3||pLife3,[X,na]=Mi("ml-mock-until",g0()),[mLife3,sMLife3]=O.useState(()=>{try{return localStorage.getItem("ml-d1-m-life-3")==="1"}catch{return!1}}),va=X>Date.now()/1e3||mLife3,',
  1, '3D premium vars + lifetime states',
);

// Вставим слушатель entitlements/tickets ПОСЛЕ всего тела старого grant-effect (заменим старый effect целиком нашим эффектом + слушателем).
{
  const startMark = 'O.useEffect(()=>{if(!Qi())return;let S=!0;const A=async()=>{const[ra,Xa]=await Promise.all([V0(),A0()]);';
  const { text: sl } = sliceBetween(b77, startMark, 'function pn(S,A,I,ra){', '3D grants polling effect');
  const newEff = 'O.useEffect(()=>{if(!window.__MLP_D1__)return;let S=!0;const A=async()=>{await window.__MLP_D1__.pullOwnProfile()};A();const I=window.setInterval(()=>{document.visibilityState!=="hidden"&&A()},2e4);return()=>{S=!1,window.clearInterval(I)}},[P]),O.useEffect(()=>{const ev=eArg=>{const d=eArg&&eArg.detail||window.__MLP_D1__&&window.__MLP_D1__.entitlements||{};let p=Number(d.premiumUntil),m=Number(d.mockUntil);if(!Number.isFinite(p)){try{p=Number(JSON.parse(localStorage.getItem("ml-premium-until")||"0"))||0}catch{p=0}}if(!Number.isFinite(m)){try{m=Number(JSON.parse(localStorage.getItem("ml-mock-until")||"0"))||0}catch{m=0}}sPLife3(!!d.premiumLifetime),sMLife3(!!d.mockLifetime);try{localStorage.setItem("ml-d1-p-life-3",d.premiumLifetime?"1":"0"),localStorage.setItem("ml-d1-m-life-3",d.mockLifetime?"1":"0")}catch{}ba(p||0),na(m||0)},tg=async eArg=>{const ls=eArg&&eArg.detail&&Array.isArray(eArg.detail.tickets)?eArg.detail.tickets:[];for(const Gt of ls){if(!Gt||typeof Gt.kind!=="string"||Gt.kind.indexOf("attempt-")!==0||Ga.current.includes(Gt.id))continue;if(!(window.__MLP_D1__&&window.__MLP_D1__.verifyTicket?await window.__MLP_D1__.verifyTicket(P,Gt):!1))continue;Ga.current=[...Ga.current,Gt.id],Ba(Ga.current);const ri=Gt.kind.slice(8);Na(Ti=>({...Ti,[ri]:(Ti[ri]||0)+1}))}},eb=()=>{try{const a=JSON.parse(localStorage.getItem("ml-mock-attempts")||"{}");a&&typeof a==="object"&&Na(pr=>({...pr,...a}))}catch{}};return window.addEventListener("ml-d1-entitlements",ev),window.addEventListener("ml-d1-grant-tickets",tg),window.addEventListener("ml-d1-attempts-local",eb),()=>{window.removeEventListener("ml-d1-entitlements",ev),window.removeEventListener("ml-d1-grant-tickets",tg),window.removeEventListener("ml-d1-attempts-local",eb)}},[P]);';
  b77 = replaceExact(b77, sl, newEff, 1, '3D D1 entitlements poll+listeners');
}

// 3D redeem yl/gr — ТОЛЬКО через D1 мост redeemOwn (сервер /redeem + проверенный офлайн ECDSA фолбэк, 0 запросов к TextDB):
{
  const { text: pair } = sliceBetween(b77, 'async function yl(S){let A=await Fy(P,S);', 'function pr(S,A){M({open:!0,kind:S,mockKind:A})}', '3D yl/gr');
  const cut = pair.indexOf('async function gr(S){');
  if (cut < 0) throw new Error('3D yl/gr разделитель не найден');
  const origY = pair.slice(0, cut);
  const origGr = pair.slice(cut);
  const ySucc = origY.slice(origY.indexOf('A>0?(') + 5, origY.lastIndexOf(',!0):!1}'));
  const grSucc = origGr.slice(origGr.indexOf('A>0?(') + 5, origGr.lastIndexOf(',!0):!1}'));
  const newY = `async function yl(S){if(!window.__MLP_D1__||typeof S!=='string'||!S.trim())return!1;const r0=await window.__MLP_D1__.redeemOwn(S.trim(),'premium').catch(()=>null);if(r0&&r0.ok){if(r0.attemptOnly)return!0;if(!(r0.until>0))return!1;const A=r0.until;${ySucc};return!0}return!1}`;
  const newGr = `async function gr(S){if(!window.__MLP_D1__||typeof S!=='string'||!S.trim())return!1;const r0=await window.__MLP_D1__.redeemOwn(S.trim(),'mock').catch(()=>null);if(r0&&r0.ok){if(r0.attemptOnly)return!0;if(!(r0.until>0))return!1;const A=r0.until;${grSucc};return!0}return!1}`;
  b77 = replaceExact(b77, pair, newY + newGr, 1, '3D yl+gr clean');
}

// 3D блок с сервера без перезагрузки (и при снятии блока):
b77 = replaceExact(
  b77,
  'O.useEffect(()=>{if(!Qi())return;let S=!0;const A=async()=>{const ra=await x0(P);S&&ra===!0&&m(!0)};A();const I=window.setInterval(A,12e4);return()=>{S=!1,window.clearInterval(I)}},[P])',
  'O.useEffect(()=>{let S=!0;const A=async()=>{const ra=await x0(P);S&&ra!==null&&m(!!ra)};A();const I=window.setInterval(A,15e3);return()=>{S=!1,window.clearInterval(I)}},[P])',
  1, '3D x0 block effect',
);

b77 = 'import "../client/d1-bridge.mjs";\n' + b77;
fs.writeFileSync(path.join(ROOT, 'assets/patient3d-app-d1.js'), b77, 'utf8');
console.log('Wrote assets/patient3d-app-d1.js:', b77.length, 'chars (original patient3d-app-C2Eq-2jm.js untouched:', src3D.length, ')');
