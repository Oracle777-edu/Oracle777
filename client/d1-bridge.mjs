// Браузерный мост Medilingua на Cloudflare D1 (сайт на GitHub Pages + серверный воркер worker/src/worker.mjs).
// Подключается как ES-модуль в <head> index.html и 3d.html ДО основных бандлов.
// Использует публичный модуль client/sync-client.mjs (D1SyncClient, fetchLeaderboardSafe, работа с localStorage)
// и shared/core.mjs (signAdminToken MLA2, проверка кодов ECDSA публичными ключами).
//
// Безопасность и совместимость:
//  - В коде сайта НЕТ приватных ключей. Админ-действия подписываются MLA2 в браузере самого админа
//    его PEM-ключом из localStorage["ml-admin-grant-key"] (тем, что админ вставил в админ-панели).
//  - Привязка и изменения только по конкретному id/profileId (не по имени!). Изменение чужих профилей —
//    только админом через MLA2 (Bearer MLA2). Перенесённые профили с claimed_at=NULL не перехватываются
//    при синхронизации реестра: их владелец привязывает их через claim-код или recoveryKey (MLR-...).
//  - XP начисляет только сервер (POST /v1/profiles/:id/progress с событиями и answers; дедуп eventId на сервере).
//    Клиентские xp/premium в PATCH не отправляются (patch идёт с name/avatar и счётчиками карточек/задач).
//  - Поддерживаются локальные ключи: ml-device-token, ml-profile, ml-premium-until, ml-mock-until,
//    ml-admin-users, ml-admin-blocked, ml-results, ml-german-results, ml-fsp-results, ml-german-progress, ml-tasks,
//    medilingua_intro_seen, ml-intro-seen-v1; с library-premium-bridge.js мост совместим (обновляет LS и стейт без перезагрузки).
//  - Очередь синхронизации (outbox) хранится в localStorage (включая офлайн и закрытие вкладки — flushOnPageHide keepalive).

import {
  D1SyncClient,
  fetchLeaderboardSafe,
  createLocalStorageBackend,
  readAuthFromLocalStorage,
  saveAuthToLocalStorage,
} from './sync-client.mjs';
import {
  signAdminToken,
  verifyPremiumCode,
  verifyMockCode,
  verifyGrantCode,
  PUBKEYS,
} from '../shared/core.mjs';
import {
  isNotifyLegacyKey,
  buildMergedBody,
  pushRetry,
  dropRetry,
} from '../shared/notify-bridge.mjs';

// Реальный workers.dev-адрес аккаунта: субдомен azizsamiev161 (проверено GET /accounts/<id>/workers/subdomain
// и фактическим деплоем: https://mlp-api.azizsamiev161.workers.dev/v1/health -> {"ok":true,"profiles":92}).
// Поменять без перевыпуска сайта можно через localStorage['ml-d1-api-url'] или meta[name="mlp-d1-api"].
export const DEFAULT_D1_API_URL = 'https://mlp-api.azizsamiev161.workers.dev';
const LEGACY_FETCH_HOST = 'textdb' + '.dev';
const LEGACY_REGISTRY_KEY = 'ml777-students-k4x9q2';
const LS_BLOCKED_LOCAL = 'ml-admin-blocked';
const LS_AUX_STORE = 'ml-d1-aux-kv-v1';
const LS_REVOKE_LOCAL = 'ml-d1-local-revoke-map-v1';
const LS_METRIC_CURSOR = 'ml-d1-metric-cursor-v1';
const LS_PENDING_REDEEM = 'ml-d1-pending-redeems-v1';
const LS_LOCAL_PROFILE_GUARD = 'ml-d1-local-redeem-guard-v1';
const LS_NOTIFY_RETRY = 'ml-d1-notify-retry-v1';
const LS_CREDS_KEY = 'ml-d1-sync-creds-v1';
const LS_OWN_BLOCK_HINT = 'ml-d1-last-server-block-v1';
const LIFETIME_SEC = 4102444800; // 2100-01-01 UTC — согласовано с premiumActive/premiumUntil в приложении и библиотеке

function pubKeys() {
  try {
    const o = window.__MLP_D1_PUBLIC_KEYS__;
    if (o && typeof o === 'object') {
      return {
        premium: o.premium || PUBKEYS.premium,
        mock: o.mock || PUBKEYS.mock,
        grant: o.grant || PUBKEYS.grant,
      };
    }
  } catch {}
  return { premium: PUBKEYS.premium, mock: PUBKEYS.mock, grant: PUBKEYS.grant };
}

const backend = createLocalStorageBackend(window.localStorage);
const nativeFetch = (typeof window.__mlpOrigFetch === 'function' ? window.__mlpOrigFetch : window.fetch.bind(window));

let _hNInflight = null;
let _ensureInflight = null;
let _ensureRetryAt = 0;
let _redeemInflight = null;
let _pullInflight = null;
let _auxMem = null;

export const bridgeState = {
  lastState: 'init',
  pendingCount: 0,
  lastError: null,
  updatedAt: Date.now(),
  entitlements: null,
};

// ---------- localStorage helpers ----------
function lsGetJson(key, fallback) {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null || raw === undefined) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function lsSetJson(key, value) {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function readLsArray(key) {
  const v = lsGetJson(key, []);
  return Array.isArray(v) ? v : [];
}

function localDeviceToken() {
  try {
    const android = window.Android;
    if (android && typeof android.getDeviceToken === 'function') {
      const t = android.getDeviceToken();
      if (t) return String(t);
    }
  } catch {}
  let t = '';
  try { t = window.localStorage.getItem('ml-device-token') || ''; } catch {}
  if (!t) {
    try {
      const b = new Uint8Array(6);
      crypto.getRandomValues(b);
      const h = Array.from(b, (x) => x.toString(16).padStart(2, '0').toUpperCase()).join('');
      t = `ML-${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8, 12)}`;
      window.localStorage.setItem('ml-device-token', t);
    } catch {}
  }
  return t;
}

function profileNameFromLocal() {
  const p = lsGetJson('ml-profile', null);
  return p && typeof p.name === 'string' && p.name.trim() ? p.name.trim().slice(0, 80) : '';
}

function isIntroSeenLocal() {
  try {
    return window.localStorage.getItem('medilingua_intro_seen') === '1'
      || window.localStorage.getItem('ml-intro-seen-v1') === '1';
  } catch {
    return false;
  }
}

function setIntroSeenLocal() {
  try {
    window.localStorage.setItem('medilingua_intro_seen', '1');
    window.localStorage.setItem('ml-intro-seen-v1', '1');
  } catch {}
}

function nonNegInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

function getApiUrl() {
  try {
    for (const k of ['__MLP_D1_API_URL__', '__MLP_D1_API_URL', '__ML_D1_API_URL__', '__ML_D1_API_URL']) {
      if (typeof window[k] === 'string' && window[k].trim()) return window[k].trim().replace(/\/+$/, '');
    }
  } catch {}
  try {
    const ls = window.localStorage.getItem('ml-d1-api-url');
    if (ls && ls.trim()) return ls.trim().replace(/\/+$/, '');
  } catch {}
  try {
    const meta = document.querySelector('meta[name="mlp-d1-api"]');
    const c = meta && meta.getAttribute('content');
    if (c && c.trim()) return c.trim().replace(/\/+$/, '');
  } catch {}
  return DEFAULT_D1_API_URL;
}

// ---------- Безопасный клиентский PATCH (без xp/premium/защищённых полей) ----------
function buildSafePatch(obj = {}) {
  const patch = {};
  const rawName = typeof obj.name === 'string' ? obj.name.trim() : '';
  const name = rawName || profileNameFromLocal();
  if (name) patch.name = name.slice(0, 80);
  if (obj.avatar === null || (typeof obj.avatar === 'string' && obj.avatar.length <= 60000)) {
    patch.avatar = obj.avatar;
  }
  // Счётчики в абсолютных значениях (колонки german_cards и tasks_done).
  // fspTests намеренно НЕ передаём через PATCH: колонка fsp_tests увеличивается только событиями /progress,
  // чтобы не суммировать одно и то же дважды.
  const gc = nonNegInt(obj.germanCards);
  if (gc !== null && gc <= 1000000) patch.germanCards = gc;
  const tasks = nonNegInt(obj.tasks !== undefined ? obj.tasks : obj.tasksDone);
  if (tasks !== null && tasks <= 1000000) patch.tasks = tasks;
  return patch;
}

// ---------- Синхронизация своего blocked в локальный массив ml-admin-blocked (формат старого бандла) ----------
function readBlockedLocalList() {
  const arr = lsGetJson(LS_BLOCKED_LOCAL, []);
  return Array.isArray(arr) ? arr.filter((x) => typeof x === 'string') : [];
}

function syncOwnBlockedInLocalList(id, blockedVal) {
  if (!id || typeof blockedVal !== 'boolean') return false;
  const arr = readBlockedLocalList();
  const has = arr.includes(id);
  let changed = false;
  if (blockedVal && !has) {
    lsSetJson(LS_BLOCKED_LOCAL, [...arr, id]);
    changed = true;
  } else if (!blockedVal && has) {
    lsSetJson(LS_BLOCKED_LOCAL, arr.filter((x) => x !== id));
    changed = true;
  }
  try { window.localStorage.setItem(LS_OWN_BLOCK_HINT, blockedVal ? '1' : '0'); } catch {}
  if (changed) {
    try { window.dispatchEvent(new Event('ml-admin-block-changed')); } catch {}
  }
  return changed;
}

// ---------- Консистентная запись прав в localStorage для бандлов и library-premium-bridge.js ----------
function readOwnAdminEntry(arr, devId) {
  return Array.isArray(arr)
    ? arr.find((u) => u && (u.id === devId || u.device === devId)) || null
    : null;
}

// Единый перевод серверного rowToFullProfile (premium/premiumUntil/mock/mockUntil) в аргументы writeEntitlementsConsistent.
function entFromFullProfile(prof, overrides = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  const pr = prof && typeof prof === 'object' ? prof : {};
  const rawPU = overrides.pU !== undefined ? overrides.pU : pr.premiumUntil;
  const rawMU = overrides.mU !== undefined ? overrides.mU : pr.mockUntil;
  const pU = nonNegInt(Number(rawPU) || 0) || 0;
  const mU = nonNegInt(Number(rawMU) || 0) || 0;
  const pLife = overrides.pLife !== undefined ? !!overrides.pLife : !!(pr.premium === true && !(pU > nowSec));
  const mLife = overrides.mLife !== undefined ? !!overrides.mLife : !!(pr.mock === true && !(mU > nowSec));
  return { pU, mU, pLife, mLife, profile: prof };
}

function writeEntitlementsConsistent({ pU = 0, mU = 0, pLife = false, mLife = false, profile = null } = {}) {
  const nowSec = Math.floor(Date.now() / 1000);
  pU = nonNegInt(pU) || 0;
  mU = nonNegInt(mU) || 0;
  pLife = !!pLife && !(profile && profile.premium === false && !pLife);
  if (profile && profile.premium === false) pLife = false;
  if (profile && profile.mock === false) mLife = false;
  pLife = !!pLife;
  mLife = !!mLife;
  const PROMO_FREE_UNTIL_SEC = 1800903599; // бесплатный месяц: до 25.01.2027 23:59 (UTC+5)
  if (nowSec < PROMO_FREE_UNTIL_SEC) { pU = Math.max(pU, PROMO_FREE_UNTIL_SEC); mU = Math.max(mU, PROMO_FREE_UNTIL_SEC); }
  const premActive = !!(pLife || pU > nowSec);
  const mockActive = !!(mLife || mU > nowSec);
  // Для ml-premium-until используем секунды > nowSec при бессрочном доступе (4102444800), чтобы R=P>nowSec в React
  // и premiumActive() в библиотеке всегда давали true без перезагрузки. В ml-admin-users lifetime хранится канонично (premium:true, premiumUntil:0).
  const lsP = pLife ? LIFETIME_SEC : pU;
  const lsM = mLife ? LIFETIME_SEC : mU;
  const devId = (profile && profile.id) || localDeviceToken();

  lsSetJson('ml-premium-until', lsP);
  lsSetJson('ml-mock-until', lsM);

  try {
    const rawProf = lsGetJson('ml-profile', null);
    const pObj = rawProf && typeof rawProf === 'object' && !Array.isArray(rawProf) ? { ...rawProf } : {};
    pObj.premiumUntil = lsP;
    pObj.premium = premActive;
    lsSetJson('ml-profile', pObj);
  } catch {}

  try {
    const admRaw = readLsArray('ml-admin-users');
    const idx = admRaw.findIndex((u) => u && (u.id === devId || u.device === devId));
    const prev = idx >= 0 ? admRaw[idx] : {};
    const entry = {
      ...prev,
      id: devId,
      device: devId,
      premium: premActive,
      premiumUntil: pLife ? 0 : pU,
      mock: mockActive,
      mockUntil: mLife ? 0 : mU,
      createdAt: prev.createdAt || (profile && profile.createdAt) || new Date().toISOString(),
      firstSeen: prev.firstSeen || prev.createdAt || (profile && profile.createdAt) || new Date().toISOString(),
    };
    const next = admRaw.slice();
    if (idx >= 0) next[idx] = entry; else if (devId) next.push(entry);
    lsSetJson('ml-admin-users', next);
  } catch {}

  const detail = {
    premiumUntil: lsP,
    mockUntil: lsM,
    premiumLifetime: pLife,
    mockLifetime: mLife,
    premium: premActive,
    mock: mockActive,
  };
  bridgeState.entitlements = detail;
  try {
    window.dispatchEvent(new CustomEvent('ml-d1-entitlements', { detail }));
  } catch {}
}

// ---------- Курсоры немецких карточек и задач для XP-дельт (без двойного начисления за прошлое) ----------
function getMetricCursor(profileId) {
  const all = lsGetJson(LS_METRIC_CURSOR, {});
  const row = all && all[profileId];
  return row && typeof row === 'object'
    ? { germanCards: nonNegInt(row.germanCards) || 0, tasksDone: nonNegInt(row.tasksDone) || 0 }
    : null;
}

function saveMetricCursor(profileId, cur) {
  const all = lsGetJson(LS_METRIC_CURSOR, {});
  const base = all && typeof all === 'object' && !Array.isArray(all) ? { ...all } : {};
  base[profileId] = { germanCards: nonNegInt(cur.germanCards) || 0, tasksDone: nonNegInt(cur.tasksDone) || 0 };
  const ids = Object.keys(base);
  const compact = ids.length > 40
    ? ids.slice(-40).reduce((o, k) => { o[k] = base[k]; return o; }, {})
    : base;
  lsSetJson(LS_METRIC_CURSOR, compact);
}

function computeLocalMetricTotals() {
  const gp = lsGetJson('ml-german-progress', {});
  const germanCards = gp && typeof gp === 'object' && !Array.isArray(gp)
    ? Object.values(gp).filter((x) => x && (Number(x.box) || 0) >= 2).length
    : 0;
  const tasksArr = readLsArray('ml-tasks');
  const tasksDone = tasksArr.filter((t) => t && t.completed).length;
  return { germanCards, tasksDone };
}

function buildMetricDeltaEvents(profileId) {
  const cur = getMetricCursor(profileId);
  if (!cur) return [];
  const target = computeLocalMetricTotals();
  let nextGc = cur.germanCards;
  let nextTasks = cur.tasksDone;
  const events = [];
  const nowIso = new Date().toISOString();

  // EV_CAPS на сервере: germanCards <= 30 за событие, tasksDone <= 10 за событие — держим с запасом.
  while (target.germanCards > nextGc && events.length < 40) {
    const n = Math.min(20, target.germanCards - nextGc);
    events.push({
      eventId: `gc:${profileId}:${nextGc}`.slice(0, 100),
      kind: 'german_cards',
      occurredAt: nowIso,
      germanCards: n,
    });
    nextGc += n;
  }
  while (target.tasksDone > nextTasks && events.length < 50) {
    const n = Math.min(8, target.tasksDone - nextTasks);
    events.push({
      eventId: `task:${profileId}:${nextTasks}`.slice(0, 100),
      kind: 'task_done',
      occurredAt: nowIso,
      tasksDone: n,
    });
    nextTasks += n;
  }

  saveMetricCursor(profileId, { germanCards: nextGc, tasksDone: nextTasks });
  return events;
}

function syncProgressToClient() {
  if (!syncClient.profileId || !syncClient.token) return 0;
  let n = 0;
  try {
    n += syncClient.enqueueFromLocalStorageArrays({
      results: readLsArray('ml-results'),
      germanResults: readLsArray('ml-german-results'),
      fspResults: readLsArray('ml-fsp-results'),
    });
  } catch {}
  try {
    const extra = buildMetricDeltaEvents(syncClient.profileId);
    if (extra.length) n += syncClient.enqueueProgress(extra);
  } catch {}
  return n;
}

// ---------- Клиент D1SyncClient из client/sync-client.mjs ----------
const savedCreds = readAuthFromLocalStorage(backend) || {};
const syncClient = new D1SyncClient({
  apiUrl: getApiUrl(),
  profileId: savedCreds.profileId || null,
  token: savedCreds.token || null,
  backend,
  fetchImpl: (u, opts) => nativeFetch(u, opts),
  timeoutMs: 8000,
  baseBackoffMs: 2000,
  maxBackoffMs: 60000,
  autoKick: true,
  windowLike: window,
  onState: (st) => {
    bridgeState.lastState = st.status;
    bridgeState.pendingCount = st.pendingCount;
    bridgeState.lastError = st.lastError || null;
    bridgeState.updatedAt = Date.now();
  },
  onProfile: () => {
    // applyRemoteProfile уже обновил LS через applyEntitlementsToLocalStorage; досинхронизируем консистентно и уведомим React:
    const p = syncClient.getLocalViewProfile();
    if (p && typeof p === 'object' && p.id) {
      const nowS = Math.floor(Date.now() / 1000);
      writeEntitlementsConsistent({
        pU: Number(p.premiumUntil) || 0,
        mU: Number(p.mockUntil) || 0,
        pLife: !!p.premium && !(Number(p.premiumUntil) > nowS),
        mLife: !!p.mock && !(Number(p.mockUntil) > nowS),
        profile: p,
      });
    }
  },
});

function bindClientAuth(profileId, token) {
  syncClient.apiUrl = getApiUrl();
  if (profileId) syncClient.profileId = profileId;
  if (token) syncClient.token = token;
}

// Защита локально активированного кода от стирания до того, как код подтверждён сервером /redeem:
function getLocalCodeGuard() {
  const g = lsGetJson(LS_LOCAL_PROFILE_GUARD, null);
  return g && typeof g === 'object' ? g : {};
}

function applyLocalCodeGuard() {
  const g = getLocalCodeGuard();
  const nowSec = Math.floor(Date.now() / 1000);
  if (g.premiumUntil && Number(g.premiumUntil) > nowSec) {
    const curP = Number(lsGetJson('ml-premium-until', 0)) || 0;
    if (curP < Number(g.premiumUntil)) lsSetJson('ml-premium-until', Number(g.premiumUntil));
  }
  if (g.mockUntil && Number(g.mockUntil) > nowSec) {
    const curM = Number(lsGetJson('ml-mock-until', 0)) || 0;
    if (curM < Number(g.mockUntil)) lsSetJson('ml-mock-until', Number(g.mockUntil));
  }
}

function readPendingRedeems() {
  const arr = lsGetJson(LS_PENDING_REDEEM, []);
  return Array.isArray(arr) ? arr : [];
}

function writePendingRedeems(arr) {
  lsSetJson(LS_PENDING_REDEEM, arr);
}

function noteLocalRedeem(code, kind) {
  const c = String(code || '').trim();
  if (!c) return;
  const k = kind === 'mock' ? 'mock' : 'premium';
  const list = readPendingRedeems();
  if (!list.some((x) => x.code === c)) {
    list.push({ code: c, kind: k, addedAt: new Date().toISOString() });
    writePendingRedeems(list.slice(-50));
  }
  const g = getLocalCodeGuard();
  if (k === 'mock') g.mockUntil = Number(lsGetJson('ml-mock-until', 0)) || 0;
  else g.premiumUntil = Number(lsGetJson('ml-premium-until', 0)) || 0;
  lsSetJson(LS_LOCAL_PROFILE_GUARD, g);
  void flushPendingRedeems();
}

async function flushPendingRedeems() {
  if (_redeemInflight) return _redeemInflight;
  const items = readPendingRedeems();
  if (!items.length || !syncClient.profileId || !syncClient.token) return { ok: false, skipped: true };
  _redeemInflight = (async () => {
    const remain = [...items];
    for (const it of items.slice(0, 10)) {
      try {
        const r = await nativeFetch(`${getApiUrl()}/v1/profiles/${encodeURIComponent(syncClient.profileId)}/redeem`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${syncClient.token}` },
          body: JSON.stringify({ code: it.code, kind: it.kind }),
          cache: 'no-store',
          signal: AbortSignal.timeout(8000),
        });
        const b = await r.json().catch(() => null);
        if (r.ok && b && b.ok) {
          remain.splice(remain.indexOf(it), 1);
          const g = getLocalCodeGuard();
          if (b.kind === 'mock') delete g.mockUntil; else delete g.premiumUntil;
          lsSetJson(LS_LOCAL_PROFILE_GUARD, g);
          writeEntitlementsConsistent({
            pU: b.profile ? Number(b.profile.premiumUntil) || 0 : Number(b.premiumUntil) || 0,
            mU: b.profile ? Number(b.profile.mockUntil) || 0 : Number(b.mockUntil) || 0,
            profile: b.profile,
          });
        } else if (r.status === 400) {
          // Сервер сказал «код просрочен или выдан другому id»: убираем из очереди (локально действующий код не трогаем).
          remain.splice(remain.indexOf(it), 1);
        }
      } catch {
        // Офлайн / сбой сети — оставляем в очереди.
      }
    }
    writePendingRedeems(remain);
    return { ok: true, pending: remain.length };
  })().finally(() => { _redeemInflight = null; });
  return _redeemInflight;
}

// Единый путь активации кода учеником (MLP2., MLM2., MLG2.): сначала сервер /v1/profiles/:id/redeem, иначе локальная проверка с досылкой.
async function redeemOwn(code, kind = 'premium') {
  const c = String(code || '').trim();
  const wantMock = kind === 'mock';
  const kindStr = String(kind || 'premium');
  const isAttemptKind = kindStr.indexOf('attempt-') === 0;
  const localId = localDeviceToken();
  if (!c) return { ok: false, reason: 'invalid-key' };

  // Код MLG2 на конкретную попытку (attempt-usmle, attempt-fsp, attempt-testdaf, attempt-ielts):
  // проверяем подпись MLG2 публичным ключом локально и доставляем билет в UI через ml-d1-grant-tickets
  // (дедуп по id в ml-mock-grants-seen — повторный ввод того же кода не начисляет дважды).
  if (isAttemptKind) {
    if (!c.startsWith('MLG2.')) return { ok: false, reason: 'invalid-key' };
    const nowA = Math.floor(Date.now() / 1000);
    const pka = pubKeys();
    const idsToTry = [syncClient.profileId, localId].filter(Boolean);
    const uniqIds = Array.from(new Set(idsToTry));
    for (const checkId of uniqIds) {
      let exp = await verifyGrantCode(checkId, kindStr, c, nowA, pka.grant);
      if (!exp && pka.grant !== PUBKEYS.grant) exp = await verifyGrantCode(checkId, kindStr, c, nowA, PUBKEYS.grant);
      if (exp && exp > nowA) {
        const tId = ('rc:' + kindStr + ':' + exp + ':' + c.split('.').pop()).slice(0, 120).replace(/[^A-Za-z0-9:_-]/g, '').slice(0, 100);
        const tk = { id: tId, device: checkId, kind: kindStr, expiry: exp, code: c, days: 3650 };
        if (syncClient.token && syncClient.profileId) {
          try {
            await nativeFetch(`${getApiUrl()}/v1/profiles/${encodeURIComponent(syncClient.profileId)}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${syncClient.token}` },
              body: JSON.stringify({ patch: { mlpGrantTickets: { [tId]: tk } } }),
            });
          } catch {}
        }
        deliverGrantTickets([tk]);
        return { ok: true, attemptOnly: true, attemptKind: kindStr, until: exp, kind: kindStr, local: true };
      }
    }
    return { ok: false, reason: 'invalid-key' };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const pk = pubKeys();
  // Локальная проверка публичным ключом (офлайн-фолбэк). Сообщение ровно как на сервере и в v76 Zs/Wv:
  // MLP2 `${id}:${exp}`, MLM2 (см. verifyMockCode в core.mjs), MLG2 `${id}:${exp}:${kind}` (kind 'premium' или 'mock').
  const tryLocalCheck = async (checkPid) => {
    if (!checkPid) return 0;
    if (c.startsWith('MLP2.')) {
      if (wantMock) return 0;
      return verifyPremiumCode(checkPid, c, nowSec, pk.premium);
    }
    if (c.startsWith('MLM2.')) {
      if (!wantMock) return 0;
      return verifyMockCode(checkPid, c, nowSec, pk.mock);
    }
    if (c.startsWith('MLG2.')) {
      const k = wantMock ? 'mock' : 'premium';
      const r = await verifyGrantCode(checkPid, k, c, nowSec, pk.grant);
      if (r) return r;
      if (pk.grant !== PUBKEYS.grant) return verifyGrantCode(checkPid, k, c, nowSec, PUBKEYS.grant);
      return 0;
    }
    return 0;
  };

  // Обеспечиваем авторизацию своего профиля на сервере, чтобы серверный /redeem сразу записал премиум в D1.
  if (!syncClient.token || !syncClient.profileId) {
    try { await upsertRegistry({ id: localId, name: profileNameFromLocal() || 'Студент' }); } catch {}
  }
  const pid = syncClient.profileId || localId;
  let localExp = await tryLocalCheck(pid);
  if (!localExp && pid !== localId) localExp = await tryLocalCheck(localId);

  if (!localExp && c.startsWith('MLG2.')) {
    const attemptKinds = ['attempt-usmle', 'attempt-fsp', 'attempt-testdaf', 'attempt-ielts'];
    const candIds = Array.from(new Set([pid, localId].filter(Boolean)));
    for (const ak of attemptKinds) {
      let foundId = null;
      let foundExp = 0;
      for (const cid of candIds) {
        const e1 = await verifyGrantCode(cid, ak, c, nowSec, pk.grant);
        const e2 = (!e1 && pk.grant !== PUBKEYS.grant) ? await verifyGrantCode(cid, ak, c, nowSec, PUBKEYS.grant) : 0;
        const got = e1 || e2;
        if (got > nowSec) { foundId = cid; foundExp = got; break; }
      }
      if (foundId && foundExp > nowSec) {
        const tId = ('tk:' + ak + ':' + foundExp + ':' + c.split('.').pop()).replace(/[^A-Za-z0-9:_-]/g, '').slice(0, 100);
        const tk = { id: tId, device: foundId, kind: ak, expiry: foundExp, code: c, days: 3650 };
        if (syncClient.token && syncClient.profileId) {
          try {
            await nativeFetch(`${getApiUrl()}/v1/profiles/${encodeURIComponent(syncClient.profileId)}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${syncClient.token}` },
              body: JSON.stringify({ patch: { mlpGrantTickets: { [tId]: tk } } }),
              cache: 'no-store',
            });
          } catch {}
        }
        deliverGrantTickets([tk]);
        return { ok: true, attemptOnly: true, attemptKind: ak, until: foundExp, kind: ak };
      }
    }
  }

  if (syncClient.token && syncClient.profileId) {
    try {
      const r = await nativeFetch(`${getApiUrl()}/v1/profiles/${encodeURIComponent(syncClient.profileId)}/redeem`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${syncClient.token}` },
        body: JSON.stringify({ code: c, kind: wantMock ? 'mock' : 'premium' }),
        cache: 'no-store',
        signal: AbortSignal.timeout(10000),
      });
      const b = await r.json().catch(() => null);
      if (r.ok && b && b.ok) {
        const g = getLocalCodeGuard();
        if (b.kind === 'mock') delete g.mockUntil; else delete g.premiumUntil;
        lsSetJson(LS_LOCAL_PROFILE_GUARD, g);
        writePendingRedeems(readPendingRedeems().filter((x) => x.code !== c));
        const bp = b.profile || {};
        const ent = entFromFullProfile(bp);
        writeEntitlementsConsistent(ent);
        try { syncClient._saveServerProfile && syncClient._saveServerProfile(bp); } catch {}
        const pNow = ent.pLife || ent.pU > Math.floor(Date.now() / 1000);
        const mNow = ent.mLife || ent.mU > Math.floor(Date.now() / 1000);
        const untilOk = (b.kind === 'mock') ? (ent.mLife ? LIFETIME_SEC : ent.mU) : (ent.pLife ? LIFETIME_SEC : ent.pU);
        const hasTarget = (b.kind === 'mock') ? mNow : pNow;
        if (hasTarget && Number(untilOk) > Math.floor(Date.now() / 1000)) {
          return { ok: true, until: Number(untilOk), kind: b.kind, profile: b.profile, server: true };
        }
        return { ok: true, until: Number(b.until) || localExp, kind: b.kind, profile: b.profile, server: true };
      }
      if (b && b.error === 'code_invalid_expired_or_not_for_this_profile') {
        if (!localExp || localExp <= nowSec) return { ok: false, reason: 'invalid-key' };
      } else if (r.status === 400 || r.status === 403) {
        if (!localExp || localExp <= nowSec) return { ok: false, reason: 'invalid-key' };
      }
    } catch {
      // Офлайн или сбой сети — используем локальную активацию по проверенной ECDSA подписи ниже.
    }
  }

  // MLG2 код на разовую попытку (attempt-usmle / attempt-fsp / attempt-testdaf / attempt-ielts),
  // вставленный учеником в окно активации: начисляем именно попытку, НЕ премиум и НЕ мок-подписку!

  if (localExp > nowSec) {
    const lsNowP = Number(lsGetJson('ml-premium-until', 0)) || 0;
    const lsNowM = Number(lsGetJson('ml-mock-until', 0)) || 0;
    if (wantMock) {
      writeEntitlementsConsistent({ pU: lsNowP >= LIFETIME_SEC ? 0 : lsNowP, mU: localExp, pLife: lsNowP >= LIFETIME_SEC });
    } else {
      writeEntitlementsConsistent({ pU: localExp, mU: lsNowM >= LIFETIME_SEC ? 0 : lsNowM, mLife: lsNowM >= LIFETIME_SEC });
    }
    noteLocalRedeem(c, wantMock ? 'mock' : 'premium');
    return { ok: true, until: localExp, local: true };
  }

  return { ok: false, reason: 'invalid-key' };
}

// ---------- Локальное KV для второстепенных ключей старого облака (заказы/офис/журналы — без сети) ----------
function getAuxStore() {
  if (_auxMem) return _auxMem;
  const obj = lsGetJson(LS_AUX_STORE, {});
  _auxMem = obj && typeof obj === 'object' && !Array.isArray(obj) ? obj : {};
  return _auxMem;
}

function setAuxEntry(key, val) {
  const store = getAuxStore();
  store[key] = val;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const json = JSON.stringify(store);
      if (json.length > 3200000) {
        const keys = Object.keys(store).filter((k) => k !== key).slice(0, Math.ceil(Object.keys(store).length / 2));
        for (const k of keys) delete store[k];
      }
      window.localStorage.setItem(LS_AUX_STORE, JSON.stringify(store));
      return;
    } catch {
      const keys = Object.keys(store).slice(0, Math.max(1, Math.floor(Object.keys(store).length / 3)));
      for (const k of keys) delete store[k];
    }
  }
}

function revokeMapSync() {
  const r = lsGetJson(LS_REVOKE_LOCAL, {});
  return r && typeof r === 'object' && !Array.isArray(r) ? r : {};
}

// ---------- Сетевые помощники к D1 API (через nativeFetch — НЕ через обёрнутый window.fetch) ----------
async function postJson(path, body, token = null, timeoutMs = 12000) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await nativeFetch(`${getApiUrl()}${path}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body || {}),
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const b = await r.json().catch(() => null);
  return { status: r.status, body: b, ok: r.ok && !!(b && b.ok) };
}

async function getJson(path, token = null, timeoutMs = 8000) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const r = await nativeFetch(`${getApiUrl()}${path}`, {
    method: 'GET',
    headers,
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const b = await r.json().catch(() => null);
  return { status: r.status, body: b, ok: r.ok && !!(b && b.ok) };
}

// ---------- Лидерборд через fetchLeaderboardSafe (D1 + локальный кэш при сбое, никакого пустого затирания) ----------
async function leaderboardRaw(opts = {}) {
  try {
    return await fetchLeaderboardSafe({
      apiUrl: getApiUrl(),
      limit: opts.limit || 500,
      backend,
      fetchImpl: (u, o) => nativeFetch(u, o),
      timeoutMs: opts.timeoutMs || 8000,
      minIntervalMs: 0,
    });
  } catch {
    return { ok: false, users: null };
  }
}

async function hN(opts = {}) {
  if (_hNInflight && !opts.force) return _hNInflight;
  const run = (async () => {
    try {
      const res = await leaderboardRaw(opts);
      if (res && res.ok && Array.isArray(res.users)) {
        const users = res.users
          .filter((u) => u && typeof u === 'object' && u.name)
          .map((u) => ({ ...u, id: u.id }));
        return { ok: true, users, stale: !!res.stale };
      }
      return { ok: false, users: [] };
    } catch {
      return { ok: false, users: [] };
    }
  })();
  _hNInflight = run;
  try {
    return await run;
  } finally {
    if (_hNInflight === run) _hNInflight = null;
  }
}

async function leaderboardMap(opts = {}) {
  const res = await hN({ ...opts, limit: opts.limit || 1000 });
  const out = {};
  if (res.ok) {
    for (const u of res.users) {
      if (u && u.id && u.name) out[u.id] = { ...u, name: u.name };
    }
  }
  return { ok: res.ok, data: out, stale: !!res.stale };
}

async function fetchCloudUsers(force = false) {
  const res = await hN({ limit: 1000, force: !!force });
  if (res.ok) return { ok: true, users: res.users, stale: !!res.stale };
  // Даже при полном сбое и пустом LS-кэше возвращаем ok:false, чтобы redesign.js оставил свои прошлые данные.
  return { ok: false, users: null };
}

// ---------- Регистрация и синхронизация профиля (upsert только своего локального профиля, не всего реестра!) ----------
function applyFreshAuth(authBody) {
  const profileId = String(authBody.profileId || authBody.id || '').trim();
  const token = String(authBody.token || '').trim();
  if (!profileId || !token) return false;
  saveAuthToLocalStorage(backend, {
    profileId,
    token,
    recoveryKey: authBody.recoveryKey || null,
  });
  bindClientAuth(profileId, token);
  return true;
}

async function ensureProfileForLocalId(localId, patch) {
  if (syncClient.token && syncClient.profileId) return { ok: true, alreadyAuthed: true };
  if (Date.now() < _ensureRetryAt) return { ok: false, reason: 'retry_later' };

  const existing = await getJson(`/v1/profiles/${encodeURIComponent(localId)}`, null, 8000);
  if (existing.status === 200 && existing.body && existing.body.ok) {
    const info = existing.body.profile || {};
    saveMetricCursor(localId, {
      germanCards: nonNegInt(info.germanCards) ?? nonNegInt(patch.germanCards) ?? 0,
      tasksDone: nonNegInt(info.tasks) ?? nonNegInt(patch.tasks) ?? 0,
    });
    if (typeof existing.body.blocked === 'boolean') {
      syncOwnBlockedInLocalList(localId, existing.body.blocked);
    }
    // Если это перенесённый профиль (claimed: false) и у нас ещё нет токена — прогресс на сервер без токена не принимается
    // (403/401), он отправится сразу после claim/recover. Но публичные данные в D1 уже есть — не перезаписываем!
    return { ok: true, existed: true, claimed: !!existing.body.claimed };
  }

  if (existing.status !== 404 && existing.status !== 400) {
    _ensureRetryAt = Date.now() + 15000;
    return { ok: false, reason: 'lookup_unavailable', status: existing.status };
  }

  const body = {
    name: patch.name || profileNameFromLocal() || 'Студент',
    profile: patch,
  };
  if (/^ML-[A-Za-z0-9-]{7,63}$/.test(localId)) body.requestedId = localId;
  const created = await postJson('/v1/profiles', body, null, 12000);
  if (created.status === 201 && created.body && created.body.ok && created.body.token) {
    if (!applyFreshAuth(created.body)) return { ok: false, reason: 'auth_save_failed' };
    // Новый профиль имеет xp_base=0: считаем текущие карточки и задачи начальной дельтой XP с 0.
    saveMetricCursor(syncClient.profileId, { germanCards: 0, tasksDone: 0 });
    if (syncClient.profileId !== localId) saveMetricCursor(localId, { germanCards: 0, tasksDone: 0 });
    syncProgressToClient();
    if (isIntroSeenLocal()) void markIntroSeen(syncClient.profileId);
    writeEntitlementsConsistent({
      pU: Number(created.body.profile?.premiumUntil) || 0,
      mU: Number(created.body.profile?.mockUntil) || 0,
      profile: created.body.profile,
    });
    syncClient.kick(100);
    return { ok: true, created: true, profileId: syncClient.profileId };
  }
  if (created.status === 409) {
    return { ok: true, existed: true };
  }
  _ensureRetryAt = Date.now() + 15000;
  return { ok: false, reason: 'create_failed', status: created.status };
}

function upsertRegistry(obj = {}) {
  const patch = buildSafePatch(obj);
  const localId = String(localDeviceToken() || obj.id || '').trim();
  // Идентификатор нашего профиля — ml-device-token (если мост уже привязан к profileId — работаем с ним).
  const targetPatch = { ...patch };
  if (syncClient.profileId && syncClient.token) {
    syncClient.enqueuePatch(targetPatch);
    syncProgressToClient();
    syncClient.kick(150);
    if (isIntroSeenLocal()) void markIntroSeen(syncClient.profileId);
    return Promise.resolve(true);
  }

  if (!_ensureInflight) {
    _ensureInflight = ensureProfileForLocalId(localId, targetPatch).finally(() => {
      _ensureInflight = null;
    });
  }
  return _ensureInflight.then(async (res) => {
    if (res.ok && syncClient.token && syncClient.profileId && (res.created || res.alreadyAuthed)) {
      syncClient.enqueuePatch(targetPatch);
      syncProgressToClient();
      syncClient.kick(150);
    }
    return true;
  }).catch(() => true);
}

// ---------- introSeen ----------
async function markIntroSeen(id) {
  const target = String(id || localDeviceToken() || syncClient.profileId || '').trim();
  setIntroSeenLocal();
  if (!target) return false;
  const doPost = async (bearer) => {
    const headers = {};
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    return nativeFetch(`${getApiUrl()}/v1/profiles/${encodeURIComponent(target)}/intro-seen`, {
      method: 'POST',
      headers,
      cache: 'no-store',
      signal: AbortSignal.timeout(8000),
    });
  };
  try {
    const tok = (syncClient.token && (!syncClient.profileId || syncClient.profileId === target)) ? syncClient.token : null;
    let r = await doPost(tok);
    if (r.status === 404 && target === localDeviceToken()) {
      await upsertRegistry({ id: target, name: profileNameFromLocal() || 'Студент' });
      const tok2 = syncClient.token && syncClient.profileId === target ? syncClient.token : null;
      r = await doPost(tok2);
    }
    return r.ok;
  } catch {
    return false;
  }
}

async function checkIntroSeen(id) {
  const target = String(id || localDeviceToken() || '').trim();
  if (!target) return isIntroSeenLocal();
  try {
    const useMe = syncClient.token && syncClient.profileId === target;
    const r = await getJson(useMe ? '/v1/me' : `/v1/profiles/${encodeURIComponent(target)}`, useMe ? syncClient.token : null, 6000);
    if (r.status === 200 && r.body && r.body.ok) {
      const seen = r.body.introSeen === true || !!(r.body.profile && r.body.profile.introSeen);
      if (seen) setIntroSeenLocal();
      return seen || isIntroSeenLocal();
    }
    return isIntroSeenLocal();
  } catch {
    return isIntroSeenLocal();
  }
}

// ---------- Блокировка пользователя с сервера (и админ-блок через MLA2) ----------
async function isBlocked(id) {
  const key = String(id || '').trim();
  if (!key) return null;
  try {
    const headers = {};
    if (syncClient.token && syncClient.profileId === key) headers.Authorization = `Bearer ${syncClient.token}`;
    const r = await nativeFetch(`${getApiUrl()}/v1/profiles/${encodeURIComponent(key)}`, {
      method: 'GET',
      headers,
      cache: 'no-store',
      signal: AbortSignal.timeout(6000),
    });
    if (r.status === 200) {
      const b = await r.json().catch(() => null);
      if (b && b.ok && typeof b.blocked === 'boolean') {
        // Для своего устройства синхронизируем локальный список ml-admin-blocked (через ml-admin-block-changed обновится React).
        syncOwnBlockedInLocalList(key, b.blocked);
        return b.blocked;
      }
    }
    // Для старых не-D1 профилей, которых нет в D1 — null (сеть не смогла ответить определённо, не меняем флаг).
    if (r.status === 404) return false;
    return null;
  } catch {
    return null;
  }
}

async function adminSetBlocked(id, blocked) {
  const target = String(id || '').trim();
  if (!target) return false;
  const res = await adminRequest('PATCH', `/v1/admin/profiles/${encodeURIComponent(target)}`, { blocked: !!blocked });
  if (res.ok) {
    const myDev = localDeviceToken();
    if (target === myDev || target === syncClient.profileId) {
      syncOwnBlockedInLocalList(target, !!blocked);
    } else {
      // На админском устройстве тоже отражаем в ml-admin-users и ml-admin-blocked для своей админки (не трогая других!):
      const arr = readBlockedLocalList().filter((x) => x !== target);
      if (blocked) arr.push(target);
      lsSetJson(LS_BLOCKED_LOCAL, arr);
      try { window.dispatchEvent(new Event('ml-admin-block-changed')); } catch {}
      try {
        const users = readLsArray('ml-admin-users').map((u) => (u && (u.id === target || u.device === target)) ? { ...u, blocked: !!blocked } : u);
        lsSetJson('ml-admin-users', users);
      } catch {}
    }
    return true;
  }
  return false;
}

// ---------- MLA2 подпись в браузере админа из его PEM в localStorage["ml-admin-grant-key"] ----------
function getAdminGrantPem() {
  try {
    const raw = window.localStorage.getItem('ml-admin-grant-key');
    return raw && raw.trim() ? raw.trim() : null;
  } catch {
    return null;
  }
}

async function getAdminToken() {
  try {
    if (typeof window.__MLP_D1_ADMIN_TOKEN__ === 'string' && window.__MLP_D1_ADMIN_TOKEN__) {
      return window.__MLP_D1_ADMIN_TOKEN__;
    }
  } catch {}
  const pem = getAdminGrantPem();
  if (!pem) return null;
  try {
    return await signAdminToken(pem, 120);
  } catch {
    return null;
  }
}

async function adminRequest(method, path, body = undefined) {
  const tok = await getAdminToken();
  if (!tok) return { ok: false, status: 401, reason: 'missing-key', error: 'missing-key' };
  try {
    const headers = { Authorization: `Bearer ${tok}` };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await nativeFetch(`${getApiUrl()}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
    });
    const b = await r.json().catch(() => null);
    if (r.ok && b && b.ok) return { ok: true, status: r.status, ...b };
    const err = (b && b.error) || 'admin_request_failed';
    const reason = (r.status === 401 || r.status === 403) ? 'key-mismatch' : err;
    return { ok: false, status: r.status, error: err, reason };
  } catch (e) {
    return { ok: false, status: 0, reason: 'network', error: String((e && e.message) || e) };
  }
}

// Подпись MLG2-кода приватным ключом админа из его браузера (для разовых попыток attempt-*).
async function signGrantCodeWithAdminKey(deviceId, kind, days) {
  const pem = getAdminGrantPem();
  if (!pem) return null;
  const b64 = pem.includes('BEGIN')
    ? pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
    : pem.replace(/\s+/g, '');
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const key = await crypto.subtle.importKey('pkcs8', bytes.buffer, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const exp = Math.floor(Date.now() / 1000) + Math.min(3650, Math.max(1, days)) * 86400;
  const payload = new TextEncoder().encode(`${deviceId}:${exp}:${kind}`);
  const sigDer = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, payload));
  // Переводим DER в 64-байтный raw (r||s), как ожидает verifyGrantCode/Zs:
  const raw = derToRaw64Local(sigDer);
  const b64u = btoa(String.fromCharCode(...raw)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return { code: `MLG2.${exp}.${b64u}`, expiry: exp };
}

function derToRaw64Local(e) {
  if (e.length === 64) return e;
  let t = 2;
  const readInt = () => {
    if (e[t] !== 2) throw new Error('Invalid signature');
    t += 1;
    const c = e[t];
    t += 1;
    let u = e.slice(t, t + c);
    t += c;
    while (u.length > 32 && u[0] === 0) u = u.slice(1);
    const h = new Uint8Array(32);
    h.set(u, 32 - u.length);
    return h;
  };
  const r = readInt();
  const s = readInt();
  const out = new Uint8Array(64);
  out.set(r, 0);
  out.set(s, 32);
  return out;
}

// Выдача доступа админом (kind: 'premium', 'mock', 'attempt-usmle', 'attempt-fsp', 'attempt-testdaf', 'attempt-ielts').
async function adminGrant(opts = {}) {
  const device = String(opts.device || '').trim();
  if (!device) return { ok: false, reason: 'missing-device' };
  const kind = String(opts.kind || 'premium').trim();
  const isLife = opts.lifetime === true || opts.lifetime === 'true';
  const daysNum = Number(opts.days);
  if (!isLife && (!Number.isFinite(daysNum) || daysNum <= 0)) return { ok: false, reason: 'invalid-days' };
  const days = isLife ? 0 : Math.min(3650, Math.max(1, Math.round(daysNum)));
  const expSec = Math.floor(Date.now() / 1000) + days * 86400;

  const rm = { ...revokeMapSync() };
  if (rm[device]) {
    delete rm[device];
    lsSetJson(LS_REVOKE_LOCAL, rm);
    setAuxEntry(LEGACY_REGISTRY_KEY + '-revoke', rm);
    kvPushFireAndForget(LEGACY_REGISTRY_KEY + '-revoke', rm);
  }

  if (kind === 'premium') {
    const body = isLife ? { premiumUntil: 0, premiumLifetime: true } : { premiumUntil: expSec, premiumLifetime: false };
    const res = await adminRequest('PATCH', `/v1/admin/profiles/${encodeURIComponent(device)}`, body);
    if (!res.ok) return { ok: false, reason: res.reason || 'admin-request-failed', error: res.error };
    const ent = entFromFullProfile(res.profile, isLife ? { pLife: true, pU: 0 } : { pLife: false });
    if (device === localDeviceToken() || device === syncClient.profileId) {
      writeEntitlementsConsistent(ent);
    }
    try {
      const users = readLsArray('ml-admin-users').map((u) => (u && (u.id === device || u.device === device))
        ? { ...u, premium: ent.pLife || ent.pU > Math.floor(Date.now() / 1000), premiumUntil: ent.pLife ? 0 : ent.pU }
        : u);
      lsSetJson('ml-admin-users', users);
    } catch {}
    const untilOut = ent.pLife ? LIFETIME_SEC : (ent.pU || (isLife ? LIFETIME_SEC : expSec));
    return { ok: true, grant: { device, kind: 'premium', expiry: untilOut, lifetime: ent.pLife, days }, profile: res.profile };
  }

  if (kind === 'mock') {
    const body = isLife ? { mockUntil: 0, mockLifetime: true } : { mockUntil: expSec };
    const res = await adminRequest('PATCH', `/v1/admin/profiles/${encodeURIComponent(device)}`, body);
    if (!res.ok) return { ok: false, reason: res.reason || 'admin-request-failed', error: res.error };
    const ent = entFromFullProfile(res.profile, isLife ? { mLife: true, mU: 0 } : {});
    if (device === localDeviceToken() || device === syncClient.profileId) {
      writeEntitlementsConsistent(ent);
    }
    try {
      const users = readLsArray('ml-admin-users').map((u) => (u && (u.id === device || u.device === device))
        ? { ...u, mock: ent.mLife || ent.mU > Math.floor(Date.now() / 1000), mockUntil: ent.mLife ? 0 : ent.mU }
        : u);
      lsSetJson('ml-admin-users', users);
    } catch {}
    const mUntilOut = ent.mLife ? LIFETIME_SEC : (ent.mU || expSec);
    return { ok: true, grant: { device, kind: 'mock', expiry: mUntilOut, lifetime: ent.mLife, days }, profile: res.profile };
  }

  if (kind.startsWith('attempt-')) {
    // Выдача разовой попытки: подписываем MLG2 в браузере админа (без передачи приватного ключа наружу)
    // и записываем билет в служебное поле mlpGrantTickets профиля через PATCH с MLA2 админа (merge-patch объектов).
    const signed = await signGrantCodeWithAdminKey(device, kind, days);
    if (!signed) {
      // Если это совпадает с текущим устройством и нет grant-ключа, разовые попытки по-прежнему можно начислить локально:
      if (device === localDeviceToken()) {
        const attempts = lsGetJson('ml-mock-attempts', {}) || {};
        const shortName = kind.slice(8);
        attempts[shortName] = (Number(attempts[shortName]) || 0) + 1;
        lsSetJson('ml-mock-attempts', attempts);
        try { window.dispatchEvent(new CustomEvent('ml-d1-entitlements', { detail: { attemptsUpdated: true } })); } catch {}
        return { ok: true, grant: { device, kind, expiry: expSec, days }, localOnly: true };
      }
      return { ok: false, reason: 'missing-key' };
    }
    const ticketId = `gt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const res = await adminRequest('PATCH', `/v1/profiles/${encodeURIComponent(device)}`, {
      patch: { mlpGrantTickets: { [ticketId]: { id: ticketId, device, kind, expiry: signed.expiry, code: signed.code, days } } },
    });
    if (!res.ok) return { ok: false, reason: res.reason || 'admin-request-failed' };
    // Если билет выдан на наш же профиль — сразу обработаем локально (не ждём следующего опроса /me):
    if (device === syncClient.profileId || device === localDeviceToken()) {
      deliverGrantTickets([{ id: ticketId, kind, expiry: signed.expiry, code: signed.code }]);
    }
    return { ok: true, grant: { id: ticketId, device, kind, expiry: signed.expiry, days }, localOnly: res.profile ? false : true };
  }
  return { ok: false, reason: 'unsupported-kind' };
}

// Локальная проверка MLG2 подписи (kind любой: mock, premium, attempt-*). Проверяет настроенный публичный ключ и базовый.
async function verifyPremiumLocal(profileId, code) {
  try {
    const id = String(profileId || '').trim();
    const c = String(code || '').trim();
    if (!id || !c.startsWith('MLP2.')) return 0;
    const nowSec = Math.floor(Date.now() / 1000);
    const pk = pubKeys();
    const r = await verifyPremiumCode(id, c, nowSec, pk.premium);
    if (r) return r;
    if (pk.premium !== PUBKEYS.premium) return await verifyPremiumCode(id, c, nowSec, PUBKEYS.premium);
    return 0;
  } catch { return 0; }
}

async function verifyMockLocal(profileId, code) {
  try {
    const id = String(profileId || '').trim();
    const c = String(code || '').trim();
    if (!id || !c.startsWith('MLM2.')) return 0;
    const nowSec = Math.floor(Date.now() / 1000);
    const pk = pubKeys();
    const r = await verifyMockCode(id, c, nowSec, pk.mock);
    if (r) return r;
    if (pk.mock !== PUBKEYS.mock) return await verifyMockCode(id, c, nowSec, PUBKEYS.mock);
    return 0;
  } catch { return 0; }
}

async function verifyGrantLocal(profileId, kind, code) {
  try {
    const id = String(profileId || '').trim();
    const k = String(kind || '').trim();
    const c = String(code || '').trim();
    if (!id || !k || !/^[a-z0-9_-]{1,32}$/i.test(k)) return 0;
    const nowSec = Math.floor(Date.now() / 1000);
    const pk = pubKeys();
    const r = await verifyGrantCode(id, k, c, nowSec, pk.grant);
    if (r) return r;
    if (pk.grant !== PUBKEYS.grant) return await verifyGrantCode(id, k, c, nowSec, PUBKEYS.grant);
    return 0;
  } catch {
    return 0;
  }
}

// Проверка MLG2 кода разовой попытки (attempt-*) публичным ключом локально (без сети).
async function verifyTicket(deviceId, ticket) {
  try {
    if (!ticket || typeof ticket.code !== 'string' || typeof ticket.kind !== 'string') return false;
    if (ticket.kind.indexOf('attempt-') !== 0) return false;
    const nowSec = Math.floor(Date.now() / 1000);
    const dev = String(ticket.device || deviceId || localDeviceToken() || '').trim();
    if (!dev) return false;
    const pk = pubKeys();
    const exp = await verifyGrantCode(dev, ticket.kind, ticket.code, nowSec, pk.grant);
    if (exp) return true;
    if (pk.grant !== PUBKEYS.grant) return (await verifyGrantCode(dev, ticket.kind, ticket.code, nowSec, PUBKEYS.grant)) > 0;
    return false;
  } catch {
    return false;
  }
}

// Доставка MLG2 билетов разовых попыток в UI приложения (React состояние ml-mock-attempts слушает ml-d1-grant-tickets).
function deliverGrantTickets(tickets) {
  try {
    window.dispatchEvent(new CustomEvent('ml-d1-grant-tickets', { detail: { tickets } }));
  } catch {}
}

async function adminRedeemCode(opts = {}) {
  const device = String(opts.device || '').trim();
  const code = String(opts.code || '').trim();
  if (!device || !code) return { ok: false, reason: 'invalid-key' };
  const kind = code.startsWith('MLM2.') ? 'mock' : 'premium';
  const res = await adminRequest('POST', `/v1/profiles/${encodeURIComponent(device)}/redeem`, { code, kind });
  if (!res.ok) {
    if (res.reason === 'missing-key' || res.reason === 'key-mismatch') {
      // Без ключа MLA2 для MLM2 старого типа можно записать mockUntil напрямую, если воркер сам проверит код? Нет —
      // сервер защищён и требует MLA2 админа; сообщаем админу честную причину (для MLP2 локальная проверка есть в UI, но в D1 без авторизации не пишем).
      return { ok: false, reason: res.reason };
    }
    // Пробуем дать понятный текст, если код подписан другим ключом, но это MLM2 — нет, подделывать не будем:
    return { ok: false, reason: 'invalid-key' };
  }
  const pU = Number(res.profile?.premiumUntil ?? res.premiumUntil) || 0;
  const mU = Number(res.profile?.mockUntil ?? res.mockUntil) || 0;
  if (device === localDeviceToken() || device === syncClient.profileId) {
    writeEntitlementsConsistent({ pU, mU, profile: res.profile });
  }
  try {
    const users = readLsArray('ml-admin-users').map((u) => (u && (u.id === device || u.device === device))
      ? { ...u, ...(kind === 'mock' ? { mock: true, mockUntil: mU } : { premium: true, premiumUntil: pU }) }
      : u);
    lsSetJson('ml-admin-users', users);
  } catch {}
  return { ok: true, grant: { device, kind, expiry: res.until }, profile: res.profile };
}

async function adminRevokeAccess(device, kind = 'premium') {
  const target = String(device || '').trim();
  if (!target) return { ok: false, reason: 'missing-device' };
  const isMock = String(kind) === 'mock';
  const body = isMock ? { mockUntil: 0, mockLifetime: false } : { premiumUntil: 0, premiumLifetime: false };
  const res = await adminRequest('PATCH', `/v1/admin/profiles/${encodeURIComponent(target)}`, body);
  if (!res.ok) return { ok: false, reason: res.reason || 'admin-request-failed', error: res.error };
  const nowSec = Math.floor(Date.now() / 1000);
  const ent = entFromFullProfile(res.profile);
  try {
    const g = { ...getLocalCodeGuard() };
    if (isMock) delete g.mockUntil; else delete g.premiumUntil;
    lsSetJson(LS_LOCAL_PROFILE_GUARD, g);
  } catch {}
  if (!isMock) {
    const rm = { ...revokeMapSync() };
    rm[target] = new Date().toISOString();
    lsSetJson(LS_REVOKE_LOCAL, rm);
    setAuxEntry(LEGACY_REGISTRY_KEY + '-revoke', rm);
    kvPushFireAndForget(LEGACY_REGISTRY_KEY + '-revoke', rm);
  }
  if (target === localDeviceToken() || target === syncClient.profileId) {
    writeEntitlementsConsistent(ent);
  }
  try {
    const users = readLsArray('ml-admin-users').map((u) => (u && (u.id === target || u.device === target))
      ? (isMock
          ? { ...u, mock: ent.mLife || ent.mU > nowSec, mockUntil: ent.mLife ? 0 : ent.mU }
          : { ...u, premium: false, premiumUntil: 0, premiumRemovedAt: new Date().toISOString() })
      : u);
    lsSetJson('ml-admin-users', users);
  } catch {}
  return { ok: true, profile: res.profile };
}

async function setRevokeAdmin(device, revoke) {
  const target = String(device || '').trim();
  if (!target) return false;
  if (!revoke) {
    const m = { ...revokeMapSync() };
    delete m[target];
    lsSetJson(LS_REVOKE_LOCAL, m);
    setAuxEntry(LEGACY_REGISTRY_KEY + '-revoke', m);
    kvPushFireAndForget(LEGACY_REGISTRY_KEY + '-revoke', m);
    return true;
  }
  const r = await adminRevokeAccess(target, 'premium');
  return !!(r && r.ok);
}

// ---------- Применение ответа /me или публичной карточки к localStorage и событиям UI ----------
function applyProfileEnvelope(body, opts = {}) {
  const includeEntitlements = opts.includeEntitlements !== false;
  const p = body.profile || {};
  if (includeEntitlements) {
    const pU = Number(body.premiumUntil !== undefined ? body.premiumUntil : (p.premiumUntil || 0)) || 0;
    const mU = Number(body.mockUntil !== undefined ? body.mockUntil : (p.mockUntil || 0)) || 0;
    const pLife = body.premiumLifetime !== undefined ? !!body.premiumLifetime : undefined;
    const mLife = body.mockLifetime !== undefined ? !!body.mockLifetime : undefined;
    writeEntitlementsConsistent(entFromFullProfile(p, { pU, mU, pLife, mLife }));
  }

  if (body.introSeen === true || p.introSeen === true) setIntroSeenLocal();
  if (typeof body.blocked === 'boolean') syncOwnBlockedInLocalList(p.id || localDeviceToken(), body.blocked);
  if (p.mlpGrantTickets && typeof p.mlpGrantTickets === 'object') {
    const tks = Object.values(p.mlpGrantTickets).filter((t) => t && typeof t.code === 'string' && typeof t.kind === 'string' && t.kind.startsWith('attempt-'));
    if (tks.length) deliverGrantTickets(tks);
  }
}

async function pullOwnProfile() {
  if (_pullInflight) return _pullInflight;
  _pullInflight = (async () => {
    try {
      syncClient.apiUrl = getApiUrl();
      // Подтянем креды, если их сохранила другая вкладка после claim/recover:
      const c = readAuthFromLocalStorage(backend) || {};
      if (c.token && c.profileId && (c.token !== syncClient.token || c.profileId !== syncClient.profileId)) {
        bindClientAuth(c.profileId, c.token);
      }

      if (syncClient.profileId && syncClient.token) {
        await flushPendingRedeems();
        const me = await getJson('/v1/me', syncClient.token, 8000);
        if (me.ok && me.body.profile) {
          try { lsSetJson(LS_LOCAL_PROFILE_GUARD, {}); } catch {}
          // Сохраняем серверный профиль в кэш клиента, но права пишем через writeEntitlementsConsistent (учитывает premiumLifetime!):
          try { syncClient._saveServerProfile && syncClient._saveServerProfile(me.body.profile); } catch {}
          applyProfileEnvelope(me.body);
          syncProgressToClient();
          syncClient.kick(200);
          return { ok: true, profile: me.body.profile };
        }
        return { ok: false, status: me.status };
      }

      const devId = localDeviceToken();
      if (!devId) return { ok: false, error: 'no_device_id' };
      const pub = await getJson(`/v1/profiles/${encodeURIComponent(devId)}`, null, 8000);
      if (pub.ok && pub.body.profile) {
        // Публичный ответ без токена (например у перенесённого профиля до claim) — не трогаем локальные права Premium/Mock,
        // синхронизируем только block/introSeen/тикеты. Права приходят через авторизованный /me и /redeem.
        applyProfileEnvelope(pub.body, { includeEntitlements: false });
        return { ok: true, profile: pub.body.profile };
      }
      return { ok: false, status: pub.status };
    } catch {
      return { ok: false, error: 'network' };
    }
  })().finally(() => { _pullInflight = null; });
  return _pullInflight;
}

// ---------- claim / recover (привязка по одноразовому коду админа или recoveryKey MLR-..., только по id!) ----------
async function claimProfile(profileId, code) {
  const id = String(profileId || localDeviceToken() || '').trim();
  const res = await postJson(`/v1/profiles/${encodeURIComponent(id)}/claim`, { code: String(code || '').trim() }, null, 12000);
  if (res.ok && res.body.token) {
    applyFreshAuth(res.body);
    const info = res.body.profile || {};
    saveMetricCursor(res.body.profileId || id, {
      germanCards: nonNegInt(info.germanCards) || 0,
      tasksDone: nonNegInt(info.tasks) || 0,
    });
    if (info && info.id) {
      writeEntitlementsConsistent({ pU: Number(info.premiumUntil) || 0, mU: Number(info.mockUntil) || 0, pLife: !!info.premium && !(Number(info.premiumUntil) > Math.floor(Date.now()/1000)), mLife: !!info.mock && !(Number(info.mockUntil) > Math.floor(Date.now()/1000)), profile: info });
      if (info.introSeen) setIntroSeenLocal();
      void pullOwnProfile();
    }
    syncProgressToClient();
    if (isIntroSeenLocal()) void markIntroSeen(res.body.profileId || id);
    syncClient.kick(100);
    return { ok: true, profileId: res.body.profileId || id, token: res.body.token, recoveryKey: res.body.recoveryKey, profile: info };
  }
  return { ok: false, status: res.status, error: (res.body && res.body.error) || 'claim_failed', hint: res.body && res.body.hint };
}

async function recoverProfile(profileId, recoveryKey) {
  const id = String(profileId || localDeviceToken() || '').trim();
  const res = await postJson(`/v1/profiles/${encodeURIComponent(id)}/recover`, { code: String(recoveryKey || '').trim() }, null, 12000);
  if (res.ok && res.body.token) {
    applyFreshAuth(res.body);
    const info = res.body.profile || {};
    saveMetricCursor(res.body.profileId || id, {
      germanCards: nonNegInt(info.germanCards) || 0,
      tasksDone: nonNegInt(info.tasks) || 0,
    });
    if (info && info.id) {
      writeEntitlementsConsistent({ pU: Number(info.premiumUntil) || 0, mU: Number(info.mockUntil) || 0, pLife: !!info.premium && !(Number(info.premiumUntil) > Math.floor(Date.now()/1000)), mLife: !!info.mock && !(Number(info.mockUntil) > Math.floor(Date.now()/1000)), profile: info });
      if (info.introSeen) setIntroSeenLocal();
      void pullOwnProfile();
    }
    syncProgressToClient();
    syncClient.kick(100);
    return { ok: true, profileId: res.body.profileId || id, token: res.body.token, recoveryKey: res.body.recoveryKey, profile: info };
  }
  return { ok: false, status: res.status, error: (res.body && res.body.error) || 'recover_failed' };
}

async function adminCreateCodes(profileIds, purpose = 'claim', ttlSec = undefined) {
  const body = { profileIds: Array.isArray(profileIds) ? profileIds.slice(0, 200) : [], purpose };
  if (ttlSec) body.ttlSec = ttlSec;
  return adminRequest('POST', '/v1/admin/codes', body);
}

// ---------- Список пользователей для админ-синхронизации (He): /v1/admin/profiles с MLA2 или публичный /v1/leaderboard ----------
async function adminSyncUsers() {
  const adm = await adminRequest('GET', '/v1/admin/profiles?limit=2000');
  if (adm.ok && Array.isArray(adm.users)) {
    const users = adm.users.filter((u) => u && typeof u === 'object' && u.id).map((u) => ({
      ...u,
      id: u.id,
      name: u.name || 'Студент',
      premium: !!u.premium,
      premiumUntil: Number(u.premiumUntil) || 0,
      mock: !!u.mock,
      mockUntil: Number(u.mockUntil) || 0,
      blocked: !!u.blocked,
    }));
    try {
      const byId = new Map(users.map((u) => [u.id, u]));
      const prevLs = readLsArray('ml-admin-users');
      const merged = prevLs.map((p) => {
        if (!p || !p.id) return p;
        const s = byId.get(p.id);
        if (!s) return p;
        byId.delete(p.id);
        return { ...s, firstSeen: p.firstSeen || s.firstSeen || s.createdAt, source: p.source === 'local' ? 'local' : 'import' };
      });
      for (const u of byId.values()) merged.push({ ...u, source: 'import' });
      lsSetJson('ml-admin-users', merged);
    } catch {}
    return { ok: true, users, adminFull: true };
  }
  const pub = await hN({ limit: 1000, force: true });
  if (pub.ok && Array.isArray(pub.users)) {
    return { ok: true, users: pub.users.map((u) => ({ ...u, blocked: !!u.blocked })), adminFull: false, adminReason: adm.reason };
  }
  return { ok: false, users: [] };
}

// ---------- Обработка старых адресов TextDB внутри браузера (ноль сетевых вызовов на textdb.dev!) ----------
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data === undefined ? {} : data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

function legacyKeyFromUrl(u) {
  const p = u.pathname || '';
  const idx = p.indexOf('/api/data/');
  if (idx === -1) return null;
  return decodeURIComponent(p.slice(idx + '/api/data/'.length));
}

// ---------- Проброс очереди уведомлений админки (Telegram/email-поллер) ----------
// События админки (registration / error_spike / visit_entry / premium_interest / ...) читает
// ВНЕШНИЙ поллер прямо со старого хоста, поэтому их нельзя запирать в localStorage этого браузера:
// иначе бот глохнет полностью (что и случилось после перехода на D1). При этом наивный проброс
// тоже плох: документ — это один массив, и две вкладки, сделавшие read-modify-write одновременно,
// стирают события друг друга (в боёвке из 301 события обработано было только 131).
// Поэтому: читаем удалённый документ, объединяем по id (shared/notify-bridge.mjs) и пишем результат.
const LEGACY_DATA_BASE = 'https://' + LEGACY_FETCH_HOST + '/api/data/';

function notifyRetryQueue() {
  const q = lsGetJson(LS_NOTIFY_RETRY, []);
  return Array.isArray(q) ? q : [];
}

function notifyRetrySave(q) {
  lsSetJson(LS_NOTIFY_RETRY, Array.isArray(q) ? q.slice(-200) : []);
}

async function notifyRemoteGet(urlStr) {
  const r = await nativeFetch(urlStr, { method: 'GET', cache: 'no-store' });
  if (!r.ok) throw new Error('notify GET ' + r.status);
  const t = await r.text();
  if (!t || t === 'Not Found') return null;
  try { return JSON.parse(t); } catch { return null; }
}

async function notifyRemotePost(urlStr, body) {
  const r = await nativeFetch(urlStr, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  if (!r.ok) throw new Error('notify POST ' + r.status);
  return r;
}

async function handleNotifyFetch(u, key, method, init, inputObj) {
  const urlStr = LEGACY_DATA_BASE + encodeURIComponent(key);
  if (method === 'GET') {
    try {
      const remote = await notifyRemoteGet(urlStr);
      const val = remote === null ? (getAuxStore()[key] || {}) : remote;
      setAuxEntry(key, val);
      return jsonResponse(val, 200);
    } catch {
      const store = getAuxStore();
      // Офлайн: показываем последнее известное состояние, а не пустую очередь.
      if (Object.prototype.hasOwnProperty.call(store, key)) return jsonResponse(store[key], 200);
      return new Response('Not Found', { status: 404 });
    }
  }
  let raw = init && init.body !== undefined && init.body !== null ? init.body : null;
  if (raw === null && inputObj && typeof inputObj.clone === 'function') {
    try { raw = await inputObj.clone().text(); } catch { raw = '{}'; }
  }
  let incoming;
  try { incoming = JSON.parse(typeof raw === 'string' && raw ? raw : '{}'); } catch { incoming = {}; }
  let remote = null;
  try { remote = await notifyRemoteGet(urlStr); } catch {}
  const merged = buildMergedBody(key, LEGACY_REGISTRY_KEY, remote, incoming);
  setAuxEntry(key, merged.body);
  try {
    await notifyRemotePost(urlStr, merged.body);
    notifyRetrySave(dropRetry(notifyRetryQueue(), { key }));
    return jsonResponse({ ok: true, passedThrough: true, added: merged.added || 0 }, 200);
  } catch {
    // Сеть легаси-хоста недоступна — событие не выбрасываем: копим в localStorage и дозапишем.
    notifyRetrySave(pushRetry(notifyRetryQueue(), { key, body: merged.body, at: Date.now() }));
    return jsonResponse({ ok: true, queued: true }, 200);
  }
}

// ---------- Второстепенные легаси-ключи (заявки/реквизиты/объявления/гранты/визиты/фидбеки) → D1 через воркер ----------
// После закрытия TextDB эти документы живут в D1 (mlp_kv) и обслуживаются воркером /v1/kv/<key>.
// Ключи уведомлений админки (-admin-events*) СЮДА не входят: их по-прежнему читает внешний поллер с текст-хоста.
const KV_DOC_SUFFIXES = ['-orders', '-office', '-announcements', '-grants', '-revoke', '-blocked'];
function isKvDocKey(key) {
  if (typeof key !== 'string' || !key.startsWith(LEGACY_REGISTRY_KEY + '-')) return false;
  const suffix = key.slice(LEGACY_REGISTRY_KEY.length);
  return KV_DOC_SUFFIXES.indexOf(suffix) !== -1 || /^-(?:visits|feedback)-[0-9a-f]{8,64}$/.test(suffix);
}

async function kvRemoteGet(key) {
  try {
    const r = await nativeFetch(`${getApiUrl()}/v1/kv/${encodeURIComponent(key)}`, {
      method: 'GET', cache: 'no-store', signal: AbortSignal.timeout(6000),
    });
    if (r.status === 404) return { found: false };
    if (!r.ok) return { error: true };
    const j = await r.json().catch(() => null);
    if (j && j.ok && Object.prototype.hasOwnProperty.call(j, 'value')) return { found: true, value: j.value };
    return { error: true };
  } catch { return { error: true }; }
}

async function kvRemotePost(key, value) {
  const r = await nativeFetch(`${getApiUrl()}/v1/kv/${encodeURIComponent(key)}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(value === undefined ? null : value),
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
  });
  if (!r.ok) throw new Error('kv POST ' + r.status);
  return true;
}

// Fire-and-forget продвижение локальных записей (например, карты отзывов) в D1.
function kvPushFireAndForget(key, value) {
  try { kvRemotePost(key, value).catch(() => {}); } catch { /* ignore */ }
}

async function flushNotifyRetries() {
  const queue = notifyRetryQueue();
  if (!queue.length) return { attempted: 0, sent: 0, left: 0 };
  let sent = 0;
  for (const item of queue) {
    if (!item || typeof item.key !== 'string' || !isNotifyLegacyKey(LEGACY_REGISTRY_KEY, item.key)) {
      notifyRetrySave(dropRetry(notifyRetryQueue(), item));
      continue;
    }
    const urlStr = LEGACY_DATA_BASE + encodeURIComponent(item.key);
    try {
      let remote = null;
      try { remote = await notifyRemoteGet(urlStr); } catch {}
      const merged = buildMergedBody(item.key, LEGACY_REGISTRY_KEY, remote, item.body);
      await notifyRemotePost(urlStr, merged.body);
      setAuxEntry(item.key, merged.body);
      notifyRetrySave(dropRetry(notifyRetryQueue(), item));
      sent++;
    } catch { /* попробуем в следующий раз */ }
  }
  return { attempted: queue.length, sent, left: notifyRetryQueue().length };
}

async function handleLegacyFetch(u, init, methodArg, inputObj = null) {
  const key = legacyKeyFromUrl(u);
  const method = String(methodArg || (init && init.method) || 'GET').toUpperCase();
  if (!key || !key.startsWith(LEGACY_REGISTRY_KEY)) return new Response('Not Found', { status: 404 });

  if (isNotifyLegacyKey(LEGACY_REGISTRY_KEY, key)) return handleNotifyFetch(u, key, method, init, inputObj);

  if (method === 'GET') {
    if (key === LEGACY_REGISTRY_KEY) {
      const map = await leaderboardMap({ limit: 1000 });
      if (!map.ok) {
        // При сбое сети — возвращаем кэшированную базу лидерборда (если есть), а не пустой реестр!
        const cached = lsGetJson('ml-leaderboard-cache-v1', null);
        if (cached && Array.isArray(cached.users) && cached.users.length) {
          const dict = {};
          for (const u of cached.users) if (u && u.id) dict[u.id] = u;
          return jsonResponse(dict, 200);
        }
        return new Response('Service Unavailable', { status: 503 });
      }
      return jsonResponse(map.data, 200);
    }

    // Второстепенные легаси-документы (заявки/реквизиты/объявления/гранты/визиты/фидбеки): источник — D1 через воркер.
    if (isKvDocKey(key)) {
      const remote = await kvRemoteGet(key);
      if (remote.found) {
        setAuxEntry(key, remote.value);
        if (key === LEGACY_REGISTRY_KEY + '-revoke') {
          const rv = remote.value && typeof remote.value === 'object' && !Array.isArray(remote.value) ? remote.value : {};
          return jsonResponse({ ...rv, ...revokeMapSync(), ...(getAuxStore()[key] || {}) }, 200);
        }
        return jsonResponse(remote.value, 200);
      }
      // D1 недоступен или ключа ещё нет — резерв: локальный KV/последнее известное состояние.
      const store = getAuxStore();
      if (Object.prototype.hasOwnProperty.call(store, key)) {
        if (key === LEGACY_REGISTRY_KEY + '-revoke') {
          return jsonResponse({ ...revokeMapSync(), ...(store[key] || {}) }, 200);
        }
        return jsonResponse(store[key], 200);
      }
      if (key === LEGACY_REGISTRY_KEY + '-revoke') return jsonResponse({ ...revokeMapSync() }, 200);
      if (key === LEGACY_REGISTRY_KEY + '-grants' || key === LEGACY_REGISTRY_KEY + '-blocked') {
        return jsonResponse({}, 200);
      }
      if (remote.error) return new Response('Service Unavailable', { status: 503 });
      return new Response('Not Found', { status: 404 });
    }

    const store = getAuxStore();
    if (Object.prototype.hasOwnProperty.call(store, key)) return jsonResponse(store[key], 200);
    if (key === LEGACY_REGISTRY_KEY + '-grants' || key === LEGACY_REGISTRY_KEY + '-blocked') {
      return jsonResponse({}, 200);
    }
    return new Response('Not Found', { status: 404 });
  }

  let raw = init && init.body !== undefined && init.body !== null ? init.body : null;
  if (raw === null && inputObj && typeof inputObj.clone === 'function' && method !== 'GET') {
    try { raw = await inputObj.clone().text(); } catch { raw = '{}'; }
  }
  let bodyVal = {};
  try { bodyVal = JSON.parse(typeof raw === 'string' && raw ? raw : '{}'); } catch { bodyVal = {}; }

  // Защита от перезаписи реестра словарём из старого клиента/3D:
  // на POST базы применяем только запись нашего собственного устройства (без xp/premium — те серверные) и только в D1.
  if (key === LEGACY_REGISTRY_KEY) {
    const myId = localDeviceToken();
    const mine = bodyVal && typeof bodyVal === 'object' && myId && bodyVal[myId] && typeof bodyVal[myId] === 'object'
      ? bodyVal[myId]
      : null;
    if (mine) {
      void upsertRegistry({ id: myId, name: mine.name, avatar: mine.avatar, germanCards: mine.germanCards, tasks: mine.tasks });
    }
    return jsonResponse({ ok: true }, 200);
  }

  // Второстепенные легаси-ключи: сохраняем локально (зеркало на случай офлайна) и пробрасываем в D1 через воркер.
  // Визиты/фидбеки — телеметрия: при недоступности D1 оставляем локальную копию и отвечаем ok (не роняем запись).
  // Заявки/реквизиты/объявления/гранты — критичные: при недоступности D1 отвечаем 503, чтобы клиент не счёл запись доставленной.
  if (isKvDocKey(key)) {
    setAuxEntry(key, bodyVal);
    const telemetry = /^-(?:visits|feedback)-/.test(key.slice(LEGACY_REGISTRY_KEY.length));
    try {
      await kvRemotePost(key, bodyVal);
      return jsonResponse({ ok: true, persisted: 'd1' }, 200);
    } catch {
      if (telemetry) return jsonResponse({ ok: true, persisted: 'local' }, 200);
      return new Response('Service Unavailable', { status: 503 });
    }
  }

  // Прочие неизвестные ключи: сохраняем только локально, ничего не отправляя в старый реестр.
  setAuxEntry(key, bodyVal);
  return jsonResponse({ ok: true }, 200);
}

// Устанавливаем перехватчик window.fetch (и navigator.sendBeacon для legacy-хоста).
function installFetchGuard() {
  const cur = window.fetch;
  if (cur && cur.__mlpD1FullBridgeFetch) return;
  const wrapped = function mlpD1Fetch(input, init) {
    let urlStr = '';
    let method = String((init && init.method) || 'GET').toUpperCase();
    if (typeof input === 'string') urlStr = input;
    else if (input && typeof input.href === 'string') urlStr = input.href; // URL instance
    else if (input && typeof input.url === 'string') {
      urlStr = input.url; // Request instance
      if (!init || !init.method) method = String(input.method || method).toUpperCase();
    }
    try {
      const u = new URL(urlStr, window.location.href);
      if (u.hostname === LEGACY_FETCH_HOST || u.hostname.endsWith('.' + LEGACY_FETCH_HOST)) {
        const obj = input && typeof input === 'object' && !input.href ? input : null;
        return handleLegacyFetch(u, init || {}, method, obj).catch(() => jsonResponse({ ok: false }, 503));
      }
    } catch {}
    return nativeFetch(input, init);
  };
  wrapped.__mlpD1FullBridgeFetch = true;
  try { window.fetch = wrapped; } catch {}

  try {
    if (typeof navigator !== 'undefined' && navigator.sendBeacon && !navigator.sendBeacon.__mlpD1Guard) {
      const origBeacon = navigator.sendBeacon.bind(navigator);
      const bwrap = function (url, data) {
        try {
          const u = new URL(String(url), window.location.href);
          if (u.hostname === LEGACY_FETCH_HOST || u.hostname.endsWith('.' + LEGACY_FETCH_HOST)) return true;
        } catch {}
        return origBeacon(url, data);
      };
      bwrap.__mlpD1Guard = true;
      navigator.sendBeacon = bwrap;
    }
  } catch {}
}

installFetchGuard();

// ---------- Фоновые события ----------
window.addEventListener('online', () => {
  _ensureRetryAt = 0;
  setTimeout(() => {
    syncCredsFromStorageToClient();
    void pullOwnProfile();
    void flushNotifyRetries();
  }, 500);
});

window.addEventListener('pagehide', () => {
  try { syncClient.flushOnPageHide(); } catch {}
});

window.addEventListener('storage', (ev) => {
  if (ev.key === LS_CREDS_KEY) syncCredsFromStorageToClient();
});

function syncCredsFromStorageToClient() {
  const c = readAuthFromLocalStorage(backend) || {};
  if (c.token && c.profileId && (c.profileId !== syncClient.profileId || c.token !== syncClient.token)) {
    bindClientAuth(c.profileId, c.token);
  }
  syncClient.apiUrl = getApiUrl();
}

// ---------- Публичный интерфейс моста ----------
const bridge = {
  get apiUrl() { return getApiUrl(); },
  notifyQueue: () => notifyRetryQueue(),
  flushNotifyRetries: () => flushNotifyRetries(),
  syncClient,
  client: syncClient,
  state: bridgeState,
  get entitlements() { return bridgeState.entitlements; },
  getStatus: () => ({
    lastState: bridgeState.lastState,
    pendingCount: bridgeState.pendingCount,
    lastError: bridgeState.lastError,
    apiUrl: getApiUrl(),
    profileId: syncClient.profileId,
    hasToken: !!syncClient.token,
    outboxCount: syncClient.getOutbox().length,
  }),
  hN: (opts) => hN(opts),
  verifyTicket,
  verifyGrantLocal,
  verifyPremiumLocal,
  verifyMockLocal,
  LIFETIME_SEC,
  leaderboard: (opts) => hN(opts),
  fetchLeaderboardSafe: (opts) => leaderboardRaw(opts || {}),
  fetchCloudUsers: (force) => fetchCloudUsers(force),
  leaderboardMap,
  upsertRegistry,
  jM: upsertRegistry,
  markIntroSeen,
  introSeen: markIntroSeen,
  checkIntroSeen,
  isBlocked,
  adminSetBlocked,
  adminGrant,
  adminRedeemCode,
  setRevokeAdmin,
  adminRevokeAccess,
  revokeAccess: adminRevokeAccess,
  adminGrantLifetime: (device, kind = 'premium') => adminGrant({ device, kind, lifetime: true, days: 3650 }),
  revokeMapSync,
  Px: () => Promise.resolve(revokeMapSync()),
  pullOwnProfile,
  pullProfile: pullOwnProfile,
  pullMe: pullOwnProfile,
  flush: async () => { syncCredsFromStorageToClient(); return syncClient.flush(); },
  redeemOwn,
  noteLocalRedeem,
  flushPendingRedeems,
  claim: claimProfile,
  claimProfile,
  recover: recoverProfile,
  recoverProfile,
  adminCreateCodes,
  adminSyncUsers,
  adminRequest,
  getAdminToken,
  getApiUrl,
  hasAdminKey: () => !!getAdminGrantPem(),
  localDeviceToken,
};

window.__MLP_D1__ = bridge;
window.MLBridge = bridge;

// Первичный фоновый запуск:
syncCredsFromStorageToClient();
setTimeout(() => { void pullOwnProfile(); }, 350);
setInterval(() => {
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  syncCredsFromStorageToClient();
  void pullOwnProfile();
}, 5000);
try {
  window.addEventListener('focus', () => {
    syncCredsFromStorageToClient();
    void pullOwnProfile();
  });
  window.addEventListener('pageshow', () => {
    syncCredsFromStorageToClient();
    void pullOwnProfile();
  });
} catch {}
try {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      syncCredsFromStorageToClient();
      void pullOwnProfile();
    }
  });
} catch {}
setInterval(() => {
  if (syncClient.token && syncClient.profileId) void flushPendingRedeems();
}, 30000);
// Очередь уведомлений: дозаписываем то, что не ушло при офлайне (поллер читает старый хост).
setInterval(() => { void flushNotifyRetries(); }, 60000);
try { window.addEventListener('focus', () => { void flushNotifyRetries(); }); } catch {}
