// Общая логика для Worker, клиента синхронизации, тестов и скриптов миграции.
// Работает на стандартных Web API (WebCrypto), без npm-зависимостей (Node 20+ и Cloudflare workerd).

export const DEFAULT_ORIGINS = ['https://oracle777-edu.github.io'];

// Публичные ключи из текущего бандла assets/index-v76.js (приватные ключи остаются ТОЛЬКО у админа в браузере).
export const PUBKEYS = {
  premium: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE1C6xgcoo1kHFTaQ4Aps3HhyWKaReyldDObE3gXjeowJbVugciWNnBYChtTWcmiBcQ6SNFvdk7qDqWEOVDueynA==', // oM (MLP2.)
  mock: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEh0FsOI0T2Q/wXZViaP2KKYawbBOOlJy0x1KHDwsxnh8hicZ8F/qID6z/ME6gs0BhSPANt1tjoJWDKLogL0PHXw==', // yM (MLM2.)
  grant: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEPUMpREbfe7nLBMdXLjlW6XslvQHtwywv4mQGzZs1/a6b4XCFjHIk8v6/CIhTt/gICAB/PHzmIlFQlg39oYWdNw==', // bN (MLG2. и админ-подпись MLA2)
};

// Таблица уровней Wh из index-v76.js — 1:1
export const LEVELS = [
  { level: 1, xp: 0, title: 'Стажёр', tier: 'bronze' },
  { level: 2, xp: 300, title: 'Студент-медик', tier: 'bronze' },
  { level: 3, xp: 800, title: 'Интерн', tier: 'silver' },
  { level: 4, xp: 1600, title: 'Ординатор', tier: 'silver' },
  { level: 5, xp: 2800, title: 'Практикант', tier: 'gold' },
  { level: 6, xp: 4500, title: 'Младший доктор', tier: 'gold' },
  { level: 7, xp: 7000, title: 'Клиницист', tier: 'gold' },
  { level: 8, xp: 10500, title: 'Специалист', tier: 'platinum' },
  { level: 9, xp: 15000, title: 'Ведущий специалист', tier: 'platinum' },
  { level: 10, xp: 21000, title: 'Эксперт', tier: 'platinum' },
  { level: 11, xp: 30000, title: 'Магистр медицины', tier: 'legend' },
  { level: 12, xp: 45000, title: 'Профессор', tier: 'legend' },
];

// Веса XP из Xx(e) в index-v76.js — 1:1. Сервер вычисляет XP сам, присланный браузером xp игнорируется.
export const XP_WEIGHTS = {
  attempts: 4,      // вопросы (ml-results)
  correct: 2,       // правильные ответы
  tests: 15,        // завершённые USMLE-тесты (ml-results.length)
  germanCards: 1,   // выученные карточки
  germanTests: 6,   // записи ml-german-results (в клиенте z.length * 6 — то, чего НЕ хватало в реестре!)
  fspTests: 12,     // записи ml-fsp-results (V.length * 12)
  tasksDone: 1,     // выполненные задачи планировщика
};

// Поля, которые клиент НЕ может задать напрямую через PATCH профиля:
// XP/статистика вопросов меняются только через /progress, Premium/Mock — через проверенные коды/гранты или админа.
export const PROTECTED_PATCH_KEYS = new Set([
  'id', 'revision', 'xp', 'level', 'title', 'tier', 'accuracy',
  'questions', 'correct', 'tests',
  'premium', 'premiumUntil', 'premiumLifetime', 'mock', 'mockUntil',
  'blocked', 'introSeen', 'createdAt',
]);

export function levelForXp(xp) {
  const t = Math.max(0, Math.round(Number(xp) || 0));
  let i = 0;
  for (let h = 0; h < LEVELS.length; h++) if (t >= LEVELS[h].xp) i = h;
  const row = LEVELS[i];
  return { xp: t, level: row.level, title: row.title, tier: row.tier };
}

export function xpFromMetrics(m) {
  const sum = (k) => {
    const v = Number(m && m[k] != null ? m[k] : 0);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  };
  return Math.max(0, Math.round(
    sum('attempts') * XP_WEIGHTS.attempts +
    sum('correct') * XP_WEIGHTS.correct +
    sum('tests') * XP_WEIGHTS.tests +
    sum('germanCards') * XP_WEIGHTS.germanCards +
    sum('germanTests') * XP_WEIGHTS.germanTests +
    sum('fspTests') * XP_WEIGHTS.fspTests +
    sum('tasksDone') * XP_WEIGHTS.tasksDone,
  ));
}

// SQL CASE-выражения для пересчёта level/title/tier по уже обновлённому столбцу xp.
export function sqlLevelCases(col = 'xp') {
  const conds = [];
  for (let i = LEVELS.length - 1; i >= 0; i--) {
    const l = LEVELS[i];
    conds.push(`WHEN ${col} >= ${l.xp} THEN ${l.level}`);
  }
  const levelCase = `CASE ${conds.join(' ')} ELSE 1 END`;
  const makeTextCase = (field) =>
    `CASE ${LEVELS.slice().reverse().map((l) => `WHEN ${col} >= ${l.xp} THEN '${l[field].replace(/'/g, "''")}'`).join(' ')} ELSE '${LEVELS[0][field]}' END`;
  return { level: levelCase, title: makeTextCase('title'), tier: makeTextCase('tier') };
}

// ---------- Base64 / hex / bytes ----------
export function bytesToB64u(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function b64uToBytes(str) {
  const clean = String(str).trim().replace(/-/g, '+').replace(/_/g, '/');
  const pad = clean.length % 4 ? clean.padEnd(Math.ceil(clean.length / 4) * 4, '=') : clean;
  const bin = atob(pad);
  const u = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
  return u;
}

export function bytesToHex(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let out = '';
  for (let i = 0; i < u.length; i++) out += u[i].toString(16).padStart(2, '0');
  return out;
}

export function hexToBytes(hex) {
  const clean = String(hex).trim();
  if (!/^[0-9a-fA-F]+$/.test(clean) || clean.length % 2) throw new Error('invalid hex');
  const u = new Uint8Array(clean.length / 2);
  for (let i = 0; i < u.length; i++) u[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return u;
}

const enc = new TextEncoder();
export const utf8 = (s) => enc.encode(s);

export async function sha256Hex(data) {
  const bytes = typeof data === 'string' ? utf8(data) : data;
  return bytesToHex(await crypto.subtle.digest('SHA-256', bytes));
}

export function randomBytes(n) {
  const u = new Uint8Array(n);
  crypto.getRandomValues(u);
  return u;
}

export function randomBearerToken() {
  return bytesToB64u(randomBytes(32)); // 256 бит энтропии
}

// Формат как у lM() в index-v76.js: ML-XXXX-XXXX-XXXX (48 бит, публичный идентификатор, НЕ пароль!)
export function randomMlId() {
  const h = bytesToHex(randomBytes(6)).toUpperCase();
  return `ML-${h.slice(0, 4)}-${h.slice(4, 8)}-${h.slice(8, 12)}`;
}

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford без I, L, O, U
function b32Block(len) {
  const b = randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += B32[b[i] % 32];
  return out;
}

// Одноразовый код для ввода админом/студентом: MLB-XXXXX-XXXXX (~49.5 бит, всегда хранится только SHA-256)
export function randomBindCode() {
  const raw = b32Block(10);
  return `MLB-${raw.slice(0, 5)}-${raw.slice(5)}`;
}

// Личный ключ восстановления, который студент может сохранить при привязке: MLR-... (~100 бит)
export function randomRecoveryKey() {
  const raw = b32Block(20);
  return `MLR-${raw.slice(0, 5)}-${raw.slice(5, 10)}-${raw.slice(10, 15)}-${raw.slice(15, 20)}`;
}

export function normalizeSecretCode(s) {
  return String(s || '').toUpperCase().replace(/\s+/g, '').trim();
}

// ---------- Canonical JSON (для детерминированного SHA-256 и проверок контента) ----------
export function canonicalize(v) {
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(canonicalize);
  const out = {};
  for (const k of Object.keys(v).sort()) {
    if (v[k] !== undefined) out[k] = canonicalize(v[k]);
  }
  return out;
}

export function stableStringify(v) {
  return JSON.stringify(canonicalize(v));
}

export function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// ---------- Безопасное слияние с сохранением неизвестных полей ----------
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function deepMerge(base, patch, depth = 0) {
  if (depth > 10) return base;
  if (!isPlainObject(patch)) return patch === undefined ? base : patch;
  const out = isPlainObject(base) ? { ...base } : {};
  for (const [k, val] of Object.entries(patch)) {
    if (UNSAFE_KEYS.has(k) || val === undefined) continue;
    if (isPlainObject(val) && isPlainObject(out[k])) {
      out[k] = deepMerge(out[k], val, depth + 1);
    } else if (isPlainObject(val)) {
      out[k] = deepMerge({}, val, depth + 1);
    } else {
      out[k] = val;
    }
  }
  return out;
}

// Санитизация PATCH от клиента: неизвестные поля разрешены и сохраняются, защищённые — игнорируются (записываются в ignored).
export function sanitizeClientPatch(rawPatch) {
  if (!isPlainObject(rawPatch)) return { patch: null, ignored: ['(not_object)'], error: 'patch_must_be_object' };
  const clean = {};
  const ignored = [];
  for (const [k, val] of Object.entries(rawPatch)) {
    if (UNSAFE_KEYS.has(k) || PROTECTED_PATCH_KEYS.has(k)) {
      ignored.push(k);
      continue;
    }
    if (k === 'name') {
      if (typeof val !== 'string') { ignored.push(k); continue; }
      clean.name = val.trim().slice(0, 80) || 'Студент';
      continue;
    }
    if (k === 'avatar') {
      if (val === null || (typeof val === 'string' && val.length <= 80000)) clean.avatar = val;
      else ignored.push('avatar:too_large');
      continue;
    }
    if (k === 'germanCards' || k === 'fspTests' || k === 'tasks') {
      const n = Number(val);
      if (Number.isInteger(n) && n >= 0 && n <= 1000000) clean[k] = n;
      else ignored.push(k);
      continue;
    }
    if (val === undefined) continue;
    clean[k] = val;
  }
  const json = JSON.stringify(clean);
  if (json.length > 90000) return { patch: null, ignored, error: 'patch_too_large' };
  return { patch: clean, ignored };
}

// Собирает data_json профиля так, чтобы поля, хранящиеся в авторитетных столбцах, совпадали с ними.
export function profileDataWithServerFields(dataJsonObj, row) {
  const base = isPlainObject(dataJsonObj) ? dataJsonObj : {};
  const nowSec = Math.floor(Date.now() / 1000);
  const pUntil = Number(row.premium_until) || 0;
  const mUntil = Number(row.mock_until) || 0;
  // Локальный bridge библиотеки трактует premium===true && !premiumUntil как бессрочный доступ.
  const pLifetime = Number(row.premium_lifetime) === 1 || (base.premium === true && pUntil === 0 && !base.premiumUntil);
  const mLifetime = base.mock === true && mUntil === 0 && !base.mockUntil;
  const merged = {
    ...base,
    id: row.id,
    name: row.name != null ? row.name : (base.name ?? 'Студент'),
    xp: Number(row.xp) || 0,
    level: Number(row.level) || 1,
    title: row.title || 'Стажёр',
    tier: row.tier || 'bronze',
    questions: Number(row.questions) || 0,
    correct: Number(row.correct) || 0,
    tests: Number(row.tests) || 0,
    accuracy: Number(row.accuracy) || 0,
    germanCards: Number(row.german_cards ?? base.germanCards ?? 0) || 0,
    fspTests: Number(row.fsp_tests ?? base.fspTests ?? 0) || 0,
    tasks: Number(row.tasks_done ?? base.tasks ?? 0) || 0,
    premium: !!(pLifetime || pUntil > nowSec),
    mock: !!(mLifetime || mUntil > nowSec),
    introSeen: row.intro_seen ? true : !!base.introSeen,
    lastSeen: row.last_seen || base.lastSeen,
    createdAt: row.created_at || base.createdAt,
  };
  if (pUntil > 0) merged.premiumUntil = pUntil;
  else delete merged.premiumUntil;
  if (mUntil > 0) merged.mockUntil = mUntil;
  else delete merged.mockUntil;
  return merged;
}

export function rowToFullProfile(row) {
  if (!row) return null;
  let parsed = {};
  try { parsed = JSON.parse(row.data_json || '{}'); } catch { parsed = {}; }
  return profileDataWithServerFields(parsed, row);
}

export function rowToPublicUser(row) {
  // Публичные витринные поля: совпадают по составу с publicSummary (GET /v1/profiles/:id без токена).
  // Нужны дашборду (CR), проверке introSeen (zM), админ-сводке (He) и карточкам статистики redesign.js.
  const d = rowToFullProfile(row);
  const pU = Number(row.premium_until) || 0;
  const mU = Number(row.mock_until) || 0;
  const out = {
    id: row.id,
    name: d.name || row.name || 'Студент',
    xp: Number(row.xp) || 0,
    level: Number(row.level) || 1,
    title: row.title || 'Стажёр',
    tier: row.tier || 'bronze',
    questions: Number(row.questions) || 0,
    correct: Number(row.correct) || 0,
    tests: Number(row.tests) || 0,
    accuracy: Number(row.accuracy) || 0,
    germanCards: Number(row.german_cards) || 0,
    fspTests: Number(row.fsp_tests) || 0,
    tasks: Number(row.tasks_done) || 0,
    premium: !!d.premium,
    mock: !!d.mock,
    introSeen: !!d.introSeen,
  };
  out.blocked = Number(row.blocked) === 1 || row.blocked === true;
  if (row.created_at || d.createdAt) out.createdAt = row.created_at || d.createdAt;
  if (row.last_seen || d.lastSeen) out.lastSeen = row.last_seen || d.lastSeen;
  if (pU > 0) out.premiumUntil = pU; // для бессрочного Premium (premium_lifetime=1) поле отсутствует, premium=true
  if (mU > 0) out.mockUntil = mU;
  if (d.avatar) out.avatar = d.avatar;
  return out;
}

// ---------- ECDSA P-256 проверка кодов ----------
export function derToRaw64(e) {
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
  const r1 = readInt();
  const r2 = readInt();
  const o = new Uint8Array(64);
  o.set(r1, 0);
  o.set(r2, 32);
  return o;
}

export function toRaw64(bytes) {
  return bytes.length === 64 ? bytes : derToRaw64(bytes);
}

const spkiCache = new Map();
export async function ecdsaVerify(spkiB64Std, sigB64u, messageStr) {
  try {
    const b64 = spkiB64Std.includes('BEGIN') ? spkiB64Std.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '') : spkiB64Std;
    let key = spkiCache.get(b64);
    if (!key) {
      key = await crypto.subtle.importKey('spki', b64uToBytes(b64), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      spkiCache.set(b64, key);
    }
    const raw = b64uToBytes(sigB64u);
    const sig = toRaw64(raw);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, utf8(messageStr));
  } catch {
    return false;
  }
}

// MLP2.<exp>.<sig> по строке `${id}:${exp}` (ровно как kf в index-v76.js)
export async function verifyPremiumCode(profileId, code, nowSec, pubkey = PUBKEYS.premium) {
  const parts = String(code || '').trim().split('.');
  if (parts.length !== 3 || parts[0] !== 'MLP2') return 0;
  const exp = Number(parts[1]);
  if (!Number.isInteger(exp) || exp <= nowSec) return 0;
  return (await ecdsaVerify(pubkey, parts[2], `${profileId}:${exp}`)) ? exp : 0;
}

// MLM2.<exp>.<sig> по строке `${id}:${exp}:mock` (ровно как Wv)
export async function verifyMockCode(profileId, code, nowSec, pubkey = PUBKEYS.mock) {
  const parts = String(code || '').trim().split('.');
  if (parts.length !== 3 || parts[0] !== 'MLM2') return 0;
  const exp = Number(parts[1]);
  if (!Number.isInteger(exp) || exp <= nowSec) return 0;
  return (await ecdsaVerify(pubkey, parts[2], `${profileId}:${exp}:mock`)) ? exp : 0;
}

// MLG2.<exp>.<sig> по строке `${id}:${exp}:${kind}` (ровно как Zs / $k — kind: 'premium', 'mock', 'attempt-ielts', ...)
export async function verifyGrantCode(profileId, kind, code, nowSec, pubkey = PUBKEYS.grant) {
  const k = String(kind || '');
  if (!/^[a-z0-9_-]{1,32}$/i.test(k)) return 0;
  const parts = String(code || '').trim().split('.');
  if (parts.length !== 3 || parts[0] !== 'MLG2') return 0;
  const exp = Number(parts[1]);
  if (!Number.isInteger(exp) || exp <= nowSec) return 0;
  return (await ecdsaVerify(pubkey, parts[2], `${profileId}:${exp}:${k}`)) ? exp : 0;
}

// Админ-токен MLA2.<exp>.<nonce>.<sig>, подписанный приватным grant-ключом админа прямо в его браузере.
// Сервер проверяет ТОЛЬКО публичным ключом (bN). TTL <= 600 сек.
export async function signAdminToken(privateKeyPemOrBase64, ttlSec = 180) {
  const pem = String(privateKeyPemOrBase64).trim();
  const b64 = pem.includes('BEGIN')
    ? pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
    : pem.replace(/\s+/g, '');
  const key = await crypto.subtle.importKey('pkcs8', b64uToBytes(b64), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const nonce = bytesToHex(randomBytes(16));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, utf8(`MLA-ADMIN:${exp}:${nonce}`)));
  return `MLA2.${exp}.${nonce}.${bytesToB64u(sig)}`;
}

export async function verifyAdminToken(token, nowSec, spkiB64 = PUBKEYS.grant) {
  const parts = String(token || '').split('.');
  if (parts.length !== 4 || parts[0] !== 'MLA2') return false;
  const exp = Number(parts[1]);
  const nonce = parts[2];
  if (!Number.isInteger(exp) || exp <= nowSec || exp > nowSec + 600) return false;
  if (!/^[0-9a-f]{16,64}$/i.test(nonce)) return false;
  return ecdsaVerify(spkiB64, parts[3], `MLA-ADMIN:${exp}:${nonce}`);
}

// ---------- Преобразование локальных результатов приложения в события прогресса ----------
// ml-results: {id, name, completedAt, questionIds[], answers{}, score, durationSec, mode}
export function eventsFromUsmleResults(results) {
  const out = [];
  for (const r of Array.isArray(results) ? results : []) {
    if (!r || typeof r.id !== 'string' || !r.id) continue;
    const cleanAnswers = {};
    if (isPlainObject(r.answers)) {
      for (const [qid, val] of Object.entries(r.answers)) {
        if (Number.isInteger(val) && val >= 0 && val <= 12 && qid.length <= 80) cleanAnswers[qid] = val;
      }
    }
    const ev = {
      eventId: `usmle:${r.id}`.replace(/[^A-Za-z0-9:_-]/g, '').slice(0, 100),
      kind: 'test',
      occurredAt: r.completedAt || null,
      answers: cleanAnswers,
      tests: 1,
    };
    // attempts и correct на сервере вычисляются ТОЛЬКО из answers по банку вопросов; локально ставим оценку для совместимости.
    out.push(ev);
  }
  return out;
}

// ml-german-results: клиент считает XP как germanTests = z.length * 6 (Xx(germanTests: z.length))
export function eventsFromGermanResults(germanResults) {
  const out = [];
  for (const g of Array.isArray(germanResults) ? germanResults : []) {
    if (!g || typeof g.id !== 'string' || !g.id) continue;
    out.push({
      eventId: `de:${g.id}`.slice(0, 100),
      kind: 'german',
      occurredAt: g.completedAt || null,
      germanTests: 1,
    });
  }
  return out;
}

// ml-fsp-results: fspTests = V.length * 12
export function eventsFromFspResults(fspResults) {
  const out = [];
  for (const f of Array.isArray(fspResults) ? fspResults : []) {
    if (!f || typeof f.id !== 'string' || !f.id) continue;
    out.push({
      eventId: `fsp:${f.id}`.slice(0, 100),
      kind: 'fsp',
      occurredAt: f.completedAt || null,
      fspTests: 1,
    });
  }
  return out;
}
