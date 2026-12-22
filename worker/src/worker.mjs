// Cloudflare Worker API для реестра студентов сайта https://oracle777-edu.github.io/Oracle777/ (база Cloudflare D1).
// Проектирован под пункты 1, 2, 3 (серверная часть), 4, 5 (admin-эндпоинт импорта) и 6, 7:
//  - Полный профиль (data_json) с глубоким слиянием: неизвестные поля переживают обновления.
//  - Имя НИКОГДА не используется для поиска, привязки или авторизации. id = ML-... публичный идентификатор.
//  - Изменять профиль, получать XP и тратить/получать Premium/Mock можно только по секретному Bearer-токену
//    (в D1 хранится только SHA-256 токена) или админ-подписи MLA2 (ECDSA приватным ключом админа в его браузере).
//  - Привязка перенесённого профиля — по одноразовому коду привязки (claim) или восстановления (recover),
//    выданному админом, либо личным ключом восстановления (recoveryKey) с ротацией при использовании.
//  - XP считает ТОЛЬКО сервер из валидированных дельт прогресса по весам формулы Xx; поле xp из браузера игнорируется.
//    Повторная отправка того же eventId не даёт XP повторно (PK в mlp_progress_events, всё в одной транзакции db.batch).
//  - Лидерборд и чтения не превращают ошибку D1 в «пустую базу»: либо свежие данные, либо кэш последнего успешного ответа (stale:true),
//    либо HTTP 503 {ok:false} без массива users.

import {
  DEFAULT_ORIGINS, PUBKEYS, LEVELS, PROTECTED_PATCH_KEYS,
  isPlainObject, deepMerge, sanitizeClientPatch, stableStringify, canonicalize,
  rowToFullProfile, rowToPublicUser, profileDataWithServerFields, levelForXp, xpFromMetrics, sqlLevelCases,
  sha256Hex, utf8, randomBearerToken, randomMlId, randomBindCode, randomRecoveryKey,
  verifyPremiumCode, verifyMockCode, verifyGrantCode, verifyAdminToken,
} from '../../shared/core.mjs';
import { DEFAULT_TEXTDB_URL, importFreshSnapshot, verifyImportedSnapshot, restoreFromSnapshot } from '../../shared/import-lib.mjs';
import { reconcileLegacy } from '../../shared/reconcile.mjs';
import { runNotifyTick } from './notify.mjs';
import { gradeQuestionAnswers } from './verify-answers.mjs';

const VERSION = '1.0.0';

// Кэш последнего успешного лидерборда внутри изолята Worker (страховка, если D1 временно перегружен).
const leaderboardCache = new Map(); // key = limit -> { users, at }
// Простой счётчик неудачных попыток ввода кодов по IP в памяти изолята (не жжёт квоту D1 rows_written при брутфорсе).
const codeFailBuckets = new Map();

function checkIpCodeLimit(request, env = {}) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  const maxAttempts = Number(env.CLAIM_RATE_MAX) > 0 ? Number(env.CLAIM_RATE_MAX) : 200;
  const now = Date.now();
  const winMs = 5 * 60 * 1000;
  const cur = codeFailBuckets.get(ip) || { n: 0, reset: now + winMs };
  if (now > cur.reset) { cur.n = 0; cur.reset = now + winMs; }
  if (cur.n >= maxAttempts) return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((cur.reset - now) / 1000)) };
  cur.n += 1; // увеличиваем сразу на попытку; при успехе сбрасываем
  codeFailBuckets.set(ip, cur);
  return { blocked: false };
}
function resetIpCodeLimit(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  codeFailBuckets.delete(ip);
}

// Выбор fetch для обращений к legacy TextDB (реестр/-grants/-revoke).
// В проде env приходит из Cloudflare (только строковые vars/биндинги), поэтому всегда используется нативный fetch.
// Необязательный DI-параметр env.__legacyFetchImpl используется ТОЛЬКО программной обёрткой внутри одного изолята
// (например, тестовой обёрткой воркера в памяти изолята); обычный Cloudflare runtime передаёт только строковые vars и binding DB.
function legacyFetch(env) {
  return env && typeof env.__legacyFetchImpl === 'function' ? env.__legacyFetchImpl : fetch;
}

function allowedOrigin(env, origin) {
  const list = String(env.ALLOWED_ORIGINS || DEFAULT_ORIGINS.join(','))
    .split(',').map((s) => s.trim()).filter(Boolean);
  if (!origin) return list[0] || 'https://oracle777-edu.github.io';
  return list.includes(origin) ? origin : null;
}

function makeCorsHeaders(env, request) {
  const origin = request.headers.get('Origin');
  const okOrigin = allowedOrigin(env, origin);
  const h = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    Vary: 'Origin',
  };
  if (okOrigin) {
    h['Access-Control-Allow-Origin'] = okOrigin;
    h['Access-Control-Allow-Methods'] = 'GET, POST, PATCH, PUT, DELETE, OPTIONS';
    h['Access-Control-Allow-Headers'] = 'Authorization, Content-Type';
    h['Access-Control-Max-Age'] = '86400';
  }
  return h;
}

function json(env, request, data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: makeCorsHeaders(env, request) });
}

async function readJsonBody(request, maxBytes = 100000) {
  const len = Number(request.headers.get('Content-Length') || 0);
  if (len > maxBytes) return { error: 'body_too_large', status: 413 };
  const text = await request.text();
  if (new TextEncoder().encode(text).length > maxBytes) return { error: 'body_too_large', status: 413 };
  try {
    const data = text ? JSON.parse(text) : {};
    if (!isPlainObject(data)) return { error: 'json_object_required', status: 400 };
    return { data };
  } catch {
    return { error: 'invalid_json', status: 400 };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function getBearer(request) {
  const h = request.headers.get('Authorization') || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? m[1].trim() : null;
}

async function isValidAdminToken(request, env) {
  const tok = getBearer(request);
  if (!tok) return false;
  if (env.ADMIN_API_KEY && tok === env.ADMIN_API_KEY) return true;
  const spki = env.ADMIN_PUBLIC_KEY_SPKI || PUBKEYS.grant;
  return verifyAdminToken(tok, Math.floor(Date.now() / 1000), spki);
}

async function findProfileByToken(env, rawToken) {
  if (!rawToken || rawToken.length > 512) return null;
  const th = await sha256Hex(rawToken);
  const r = await env.DB.prepare(
    'SELECT profile_id FROM mlp_tokens WHERE token_hash = ? AND revoked_at IS NULL',
  ).bind(th).first();
  return r ? r.profile_id : null;
}

// Проверка права менять конкретный профиль: свой Bearer-токен или админ. Чужой токен -> 403, без токена/неизвестный -> 401.
async function authorizeProfile(env, request, profileId) {
  const tok = getBearer(request);
  if (tok) {
    const ownerId = await findProfileByToken(env, tok);
    if (ownerId) {
      if (ownerId === profileId) return { ok: true, mode: 'user' };
      return { ok: false, status: 403, error: 'cannot_edit_other_profile' };
    }
    if (await isValidAdminToken(request, env)) return { ok: true, mode: 'admin' };
    return { ok: false, status: 401, error: 'invalid_token' };
  }
  return { ok: false, status: 401, error: 'token_required' };
}

async function requireAdmin(env, request) {
  if (await isValidAdminToken(request, env)) return { ok: true };
  return { ok: false, status: 401, error: 'admin_auth_required' };
}

async function loadRow(env, id) {
  return env.DB.prepare('SELECT * FROM mlp_profiles WHERE id = ?').bind(id).first();
}

function publicSummary(row) {
  const d = rowToFullProfile(row);
  const nowSec = Math.floor(Date.now() / 1000);
  const pLifetime = Number(row.premium_lifetime) === 1 || (d.premium && !row.premium_until);
  const mLifetime = d.mock && !row.mock_until;
  return {
    id: row.id,
    name: d.name,
    avatar: d.avatar || null,
    xp: d.xp,
    level: d.level,
    title: d.title,
    tier: d.tier,
    questions: d.questions,
    correct: d.correct,
    tests: d.tests,
    accuracy: d.accuracy,
    germanCards: d.germanCards,
    fspTests: d.fspTests,
    tasks: d.tasks,
    premium: !!(pLifetime || d.premiumUntil > nowSec || row.premium_until > nowSec),
    premiumUntil: row.premium_until || (pLifetime ? null : undefined),
    mock: !!(mLifetime || row.mock_until > nowSec),
    mockUntil: row.mock_until || (mLifetime ? null : undefined),
    introSeen: !!row.intro_seen,
    blocked: !!row.blocked,
    claimed: !!row.claimed_at,
    lastSeen: row.last_seen,
    createdAt: row.created_at,
  };
}

async function insertNewToken(env, profileId, tokenPlain, label = '') {
  const th = await sha256Hex(tokenPlain);
  const nowIso = new Date().toISOString();
  return { stmt: env.DB.prepare(
    'INSERT INTO mlp_tokens (token_hash, profile_id, label, created_at) VALUES (?, ?, ?, ?)',
  ).bind(th, profileId, String(label || '').slice(0, 40), nowIso), hash: th };
}

// ---------- Второстепенные легаси-ключи TextDB (заявки, реквизиты, объявления, гранты, визиты, фидбеки) в D1 ----------
// После закрытия второго облака эти документы живут в mlp_kv (целиком JSON, как в TextDB /api/data/<key>).
// Суффиксы ключей, которые обслуживает D1-хранилище (без префикса ml777-students-k4x9q2):
const KV_EXACT_SUFFIXES = new Set(['-orders', '-office', '-announcements', '-grants', '-revoke', '-blocked']);
const KV_PREFIX_SUFFIX_RE = /^-(?:visits|feedback)-[0-9a-f]{8,64}$/;

function isKvStorageKey(key) {
  if (typeof key !== 'string' || key.length < 10 || key.length > 200) return false;
  const base = 'ml777-students-k4x9q2';
  if (!key.startsWith(base + '-')) return false;
  const suffix = key.slice(base.length);
  return KV_EXACT_SUFFIXES.has(suffix) || KV_PREFIX_SUFFIX_RE.test(suffix);
}

async function handleKvStorage(env, request, key, method) {
  if (!isKvStorageKey(key)) return json(env, request, { ok: false, error: 'key_not_allowed' }, 400);
  if (method === 'GET') {
    try {
      const row = await env.DB.prepare('SELECT value, updated_at FROM mlp_kv WHERE key = ?').bind(key).first();
      if (!row) return json(env, request, { ok: false, error: 'not_found' }, 404);
      let value = null;
      try { value = JSON.parse(row.value); } catch { value = null; }
      return json(env, request, { ok: true, key, value, updatedAt: row.updated_at });
    } catch {
      return json(env, request, { ok: false, error: 'd1_unavailable' }, 503);
    }
  }
  if (method === 'POST' || method === 'PUT') {
    const body = await readJsonBody(request, 250000);
    if (body.error) return json(env, request, { ok: false, error: body.error }, body.status);
    try {
      await env.DB.prepare(
        'INSERT INTO mlp_kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      ).bind(key, JSON.stringify(body.data ?? null), new Date().toISOString()).run();
      return json(env, request, { ok: true, key });
    } catch {
      return json(env, request, { ok: false, error: 'd1_unavailable' }, 503);
    }
  }
  return json(env, request, { ok: false, error: 'method_not_allowed' }, 405);
}

// ---------- Premium / Mock гранты из -grants (опциональная синхронизация с проверкой подписи ECDSA) ----------
async function applySignedGrantsForProfile(env, row) {
  const grantUrl = env.GRANTS_URL || `${env.LEGACY_REGISTRY_URL || DEFAULT_TEXTDB_URL}-grants`;
  const revokeUrl = env.REVOKE_URL || `${env.LEGACY_REGISTRY_URL || DEFAULT_TEXTDB_URL}-revoke`;
  const nowSec = Math.floor(Date.now() / 1000);
  const fetchJson = async (u) => {
    try {
      const r = await legacyFetch(env)(u, { signal: AbortSignal.timeout(6000), cache: 'no-store' });
      if (!r.ok) return null;
      const t = await r.text();
      if (!t || t === 'Not Found') return {};
      const j = JSON.parse(t);
      return isPlainObject(j) ? j : null;
    } catch { return null; }
  };
  // Основной источник — D1 (mlp_kv, ключи переехали из закрытого TextDB); текст-хост — резерв
  // для CI-моков и переходного периода, пока не выполнена заливка mlp_kv.
  const loadKvDoc = async (suffix) => {
    try {
      const r = await env.DB.prepare('SELECT value FROM mlp_kv WHERE key = ?').bind(`ml777-students-k4x9q2${suffix}`).first();
      if (!r) return null;
      const j = JSON.parse(r.value);
      return isPlainObject(j) ? j : null;
    } catch { return null; }
  };
  const [kvGrants, kvRevoke] = await Promise.all([loadKvDoc('-grants'), loadKvDoc('-revoke')]);
  let grantsObj = kvGrants;
  let revokeObj = kvRevoke;
  if (grantsObj === null || revokeObj === null) {
    // Резерв (CI-моки / период до заливки mlp_kv): догоняем недостающие документы с текст-хоста.
    const [lg, lr] = await Promise.all([
      grantsObj === null ? fetchJson(grantUrl) : Promise.resolve(null),
      revokeObj === null ? fetchJson(revokeUrl) : Promise.resolve(null),
    ]);
    if (grantsObj === null) grantsObj = lg;
    if (revokeObj === null) revokeObj = lr;
  }
  // Если источник грантов недоступен — НЕ сбрасываем премиум в 0! Просто оставляем текущие значения в D1.
  if (!grantsObj) return { row, synced: false };

  const revokeAt = isPlainObject(revokeObj) && typeof revokeObj[row.id] === 'string' ? revokeObj[row.id] : null;
  const revokeSec = revokeAt ? Math.floor(new Date(revokeAt).getTime() / 1000) : 0;

  let pUntil = Number(row.premium_until) || 0;
  let mUntil = Number(row.mock_until) || 0;
  const kindP = (env.GRANT_PUBLIC_KEY || PUBKEYS.grant);
  const kindMlp = (env.PREMIUM_PUBLIC_KEY || PUBKEYS.premium);

  for (const g of Object.values(grantsObj)) {
    if (!g || typeof g !== 'object' || g.device !== row.id || !g.code || !g.kind) continue;
    if (g.kind !== 'premium' && g.kind !== 'mock') continue; // attempt-ielts и т.п. продолжает вести клиент локально как раньше
    const exp = normExp(g.expiry);
    if (!exp || exp <= nowSec) continue;
    if (revokeSec && g.createdAt) {
      const gSec = Math.floor(new Date(g.createdAt).getTime() / 1000);
      if (Number.isFinite(gSec) && gSec < revokeSec) continue; // выдача старше отзыва не действует
    }
    let okExp = 0;
    if (g.code.startsWith('MLG2.')) okExp = await verifyGrantCode(row.id, g.kind, g.code, nowSec, kindP);
    else if (g.kind === 'premium' && g.code.startsWith('MLP2.')) okExp = await verifyPremiumCode(row.id, g.code, nowSec, kindMlp);
    if (okExp === exp || (okExp && okExp > 0 && !g.expiry)) {
      if (g.kind === 'premium') pUntil = Math.max(pUntil, exp);
      else mUntil = Math.max(mUntil, exp);
    }
  }
  if (revokeSec && (!row.updated_at || new Date(row.updated_at).getTime() <= revokeSec * 1000 + 60000)) {
    // Отзыв администратора обнуляет текущий premium_until (если не было более новой подписанной выдачи после revokeSec — выше уже проверили)
    const hasPostRevokeGrant = pUntil >= revokeSec;
    if (!hasPostRevokeGrant) pUntil = 0;
  }
  if (pUntil !== row.premium_until || mUntil !== row.mock_until) {
    const nextObj = rowToFullProfile(row);
    nextObj.premiumUntil = pUntil || undefined;
    nextObj.mockUntil = mUntil || undefined;
    if (pUntil === 0) delete nextObj.premiumUntil;
    if (mUntil === 0) delete nextObj.mockUntil;
    await env.DB.prepare(
      'UPDATE mlp_profiles SET premium_until = ?, mock_until = ?, data_json = ?, revision = revision + 1, updated_at = ? WHERE id = ?',
    ).bind(pUntil, mUntil, JSON.stringify({ ...nextObj, id: row.id }), new Date().toISOString(), row.id).run();
    return { row: await loadRow(env, row.id), synced: true };
  }
  return { row, synced: true };
}

function normExp(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n >= 1e12 ? n / 1000 : n);
}

// ---------- Валидация событий прогресса для серверного XP (п. 4) ----------
const EV_CAPS = { attempts: 200, correct: 200, tests: 3, germanCards: 30, germanTests: 5, fspTests: 3, tasksDone: 10 };

function validateProgressEvents(rawEvents, row, nowMs, maxDailyXp) {
  if (!Array.isArray(rawEvents) || rawEvents.length < 1 || rawEvents.length > 50) {
    return { error: 'events_array_1_to_50_required' };
  }
  const valid = [];
  const seenInReq = new Set();
  const errors = [];
  let ignoredBeforeEpoch = 0;
  const epochMs = Date.parse(row.xp_epoch || '') || 0;

  for (let i = 0; i < rawEvents.length; i++) {
    const e = rawEvents[i];
    if (!isPlainObject(e) || typeof e.eventId !== 'string' || !/^[A-Za-z0-9:_-]{1,100}$/.test(e.eventId)) {
      errors.push({ index: i, reason: 'invalid_event_id' });
      continue;
    }
    if (seenInReq.has(e.eventId)) continue;
    seenInReq.add(e.eventId);

    const nums = { attempts: 0, correct: 0, tests: 0, germanCards: 0, germanTests: 0, fspTests: 0, tasksDone: 0 };
    const hasServerGrading = isPlainObject(e.answers) || Array.isArray(e.answers);
    // Если передан answers, то attempts/correct/tests берутся ИСКЛЮЧИТЕЛЬНО от серверного подсчёта по банку вопросов
    // (клиентские 999, 999999 и т.п. даже не читаются). Остальные малые счётчики проверяются по EV_CAPS.
    let bad = null;
    for (const [k, cap] of Object.entries(EV_CAPS)) {
      if (hasServerGrading && (k === 'attempts' || k === 'correct' || k === 'tests')) continue;
      const v = e[k] === undefined || e[k] === null ? 0 : e[k];
      if (!Number.isInteger(v) || v < 0 || v > cap) { bad = k; break; }
      nums[k] = v;
    }
    if (hasServerGrading) {
      const graded = gradeQuestionAnswers(e.answers, 200);
      if (graded.error) { errors.push({ index: i, eventId: e.eventId, reason: graded.error }); continue; }
      nums.attempts = graded.attempts;
      nums.correct = graded.correct;
      nums.tests = graded.attempts > 0 ? 1 : 0;
    }
    if (bad) { errors.push({ index: i, eventId: e.eventId, reason: `bad_${bad}` }); continue; }
    if (nums.correct > nums.attempts) {
      errors.push({ index: i, eventId: e.eventId, reason: 'correct_exceeds_attempts' });
      continue;
    }
    const xpDelta = xpFromMetrics(nums);
    if (xpDelta <= 0) { errors.push({ index: i, eventId: e.eventId, reason: 'zero_xp_event' }); continue; }

    // История до момента свежего снимка уже сидит в xp_base — не начисляем её второй раз.
    let occMs = nowMs;
    let occurredIso = null;
    if (e.occurredAt !== undefined && e.occurredAt !== null && e.occurredAt !== '') {
      const t = typeof e.occurredAt === 'number' ? e.occurredAt : Date.parse(String(e.occurredAt));
      if (Number.isFinite(t)) {
        if (epochMs && row.source !== 'new' && t < epochMs - 5 * 60 * 1000) { ignoredBeforeEpoch++; continue; }
        occMs = Math.min(t, nowMs + 5 * 60 * 1000);
        occurredIso = new Date(occMs).toISOString();
      }
    }
    valid.push({
      eventId: e.eventId,
      kind: typeof e.kind === 'string' ? e.kind.slice(0, 24) : 'activity',
      xpDelta,
      ...nums,
      occurredAt: occurredIso,
    });
  }
  return { valid, errors, ignoredBeforeEpoch };
}

async function applyProgressBatch(env, row, validEvents, maxDailyXp) {
  const nowIso = new Date().toISOString();
  const todayDay = nowIso.slice(0, 10); // сутки по серверному времени (UTC) — клиент не может их подделать сдвигом даты события
  const pId = row.id;
  const lc = sqlLevelCases('xp');

  // Все шаги идут в одном атомарном env.DB.batch (одна транзакция SQLite в D1):
  // 1) вставляем только новые (profile_id, event_id) через json_each (4 параметра, 1 запрос);
  // 2) суммируем неприменённые строки applied=0 и обновляем профиль с учётом дневного лимита XP;
  // 3) level/title/tier/accuracy;
  // 4) зеркалим ключевые поля в data_json (неизвестные поля сохраняются json_set'ом);
  // 5) помечаем applied=1; 6) читаем итоговую строку.
  const stmts = [
    env.DB.prepare(
      `INSERT INTO mlp_progress_events
        (profile_id, event_id, kind, xp_delta, attempts, correct, tests, german_cards, german_tests, fsp_tests, tasks_done, occurred_at, received_day, created_at, applied)
       SELECT ?1, json_extract(value, '$.eventId'), json_extract(value, '$.kind'), json_extract(value, '$.xpDelta'),
              json_extract(value, '$.attempts'), json_extract(value, '$.correct'), json_extract(value, '$.tests'),
              json_extract(value, '$.germanCards'), json_extract(value, '$.germanTests'), json_extract(value, '$.fspTests'),
              json_extract(value, '$.tasksDone'), json_extract(value, '$.occurredAt'), ?2, ?3, 0
       FROM json_each(?4) WHERE 1
       ON CONFLICT(profile_id, event_id) DO NOTHING`,
    ).bind(pId, todayDay, nowIso, JSON.stringify(validEvents)),

    env.DB.prepare(
      `UPDATE mlp_profiles SET
        progress_xp = progress_xp + (MIN((SELECT COALESCE(SUM(xp_delta),0) FROM mlp_progress_events WHERE profile_id = ?1 AND applied = 0), MAX(0, ?3 - (CASE WHEN day_key = ?2 THEN day_xp ELSE 0 END)))),
        xp = xp_base + progress_xp + (MIN((SELECT COALESCE(SUM(xp_delta),0) FROM mlp_progress_events WHERE profile_id = ?1 AND applied = 0), MAX(0, ?3 - (CASE WHEN day_key = ?2 THEN day_xp ELSE 0 END)))),
        day_xp = (CASE WHEN day_key = ?2 THEN day_xp ELSE 0 END) + (MIN((SELECT COALESCE(SUM(xp_delta),0) FROM mlp_progress_events WHERE profile_id = ?1 AND applied = 0), MAX(0, ?3 - (CASE WHEN day_key = ?2 THEN day_xp ELSE 0 END)))),
        day_key = ?2,
        questions = questions + COALESCE((SELECT SUM(attempts) FROM mlp_progress_events WHERE profile_id = ?1 AND applied = 0), 0),
        correct = correct + COALESCE((SELECT SUM(correct) FROM mlp_progress_events WHERE profile_id = ?1 AND applied = 0), 0),
        tests = tests + COALESCE((SELECT SUM(tests) FROM mlp_progress_events WHERE profile_id = ?1 AND applied = 0), 0),
        fsp_tests = fsp_tests + COALESCE((SELECT SUM(fsp_tests) FROM mlp_progress_events WHERE profile_id = ?1 AND applied = 0), 0),
        last_seen = ?4,
        updated_at = ?4,
        last_sync_source = 'api',
        revision = revision + 1
       WHERE id = ?1 AND EXISTS (SELECT 1 FROM mlp_progress_events WHERE profile_id = ?1 AND applied = 0)`,
    ).bind(pId, todayDay, maxDailyXp, nowIso),

    env.DB.prepare(
      `UPDATE mlp_profiles SET
        level = ${lc.level}, title = ${lc.title}, tier = ${lc.tier},
        accuracy = CASE WHEN questions > 0 THEN CAST(ROUND(correct * 100.0 / questions) AS INTEGER) ELSE accuracy END
      WHERE id = ?1 AND EXISTS (SELECT 1 FROM mlp_progress_events WHERE profile_id = ?1 AND applied = 0)`,
    ).bind(pId),

    env.DB.prepare(
      `UPDATE mlp_profiles SET data_json = json_set(
        COALESCE(data_json, '{}'),
        '$.xp', xp, '$.level', level, '$.title', title, '$.tier', tier,
        '$.questions', questions, '$.correct', correct, '$.tests', tests, '$.accuracy', accuracy,
        '$.germanCards', german_cards, '$.fspTests', fsp_tests, '$.tasks', tasks_done
      ) WHERE id = ?1 AND EXISTS (SELECT 1 FROM mlp_progress_events WHERE profile_id = ?1 AND applied = 0)`,
    ).bind(pId),

    env.DB.prepare('UPDATE mlp_progress_events SET applied = 1 WHERE profile_id = ?1 AND applied = 0').bind(pId),

    env.DB.prepare('SELECT * FROM mlp_profiles WHERE id = ?1').bind(pId),
  ];

  const res = await env.DB.batch(stmts);
  const finalRow = (res[5].results || [])[0] || (await loadRow(env, pId));
  return finalRow;
}

// ---------- Маршруты ----------

async function handleCreateProfile(env, request) {
  const b = await readJsonBody(request, 100000);
  if (b.error) return json(env, request, { ok: false, error: b.error }, b.status);
  const nowIso = new Date().toISOString();
  const requestedId = typeof b.data.requestedId === 'string' ? b.data.requestedId.trim() : '';
  const id = requestedId && /^ML-[A-Za-z0-9-]{7,63}$/.test(requestedId) ? requestedId : randomMlId();

  if (await loadRow(env, id)) {
    return json(env, request, {
      ok: false, error: 'profile_id_exists', hint: 'Этот идентификатор уже существует. Чтобы получить чужой ранее созданный профиль — нужна привязка кодом (claim), а не перезапись.',
    }, 409);
  }

  const initPatchInput = isPlainObject(b.data.profile) ? b.data.profile : {};
  const san = sanitizeClientPatch({ ...initPatchInput, ...(b.data.name !== undefined ? { name: b.data.name } : {}) });
  if (san.error) return json(env, request, { ok: false, error: san.error }, 400);
  const profilePatch = san.patch;
  const name = typeof profilePatch.name === 'string' && profilePatch.name ? profilePatch.name : 'Студент';
  const token = randomBearerToken();
  const recoveryKey = randomRecoveryKey();
  const recHash = await sha256Hex(normalizeRKey(recoveryKey));
  const tokHash = await sha256Hex(token);

  const dataObj = { ...profilePatch, name, id };
  const rowObj = {
    id, name, data_json: stableStringify(dataObj), xp_epoch: nowIso, xp_base: 0, progress_xp: 0, xp: 0,
    questions: 0, correct: 0, tests: 0, german_cards: 0, fsp_tests: 0, tasks_done: 0,
    accuracy: 0, level: 1, title: LEVELS[0].title, tier: LEVELS[0].tier,
    intro_seen: profilePatch.introSeen ? 1 : 0, source: 'new', last_sync_source: 'api',
    last_seen: nowIso, created_at: nowIso, updated_at: nowIso, claimed_at: nowIso, recovery_hash: recHash,
  };
  delete dataObj.introSeen;

  const cols = Object.keys(rowObj);
  const sql = `INSERT INTO mlp_profiles (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
  try {
    await env.DB.batch([
      env.DB.prepare(sql).bind(...cols.map((c) => rowObj[c])),
      env.DB.prepare('INSERT INTO mlp_tokens (token_hash, profile_id, label, created_at) VALUES (?, ?, ?, ?)')
        .bind(tokHash, id, 'initial', nowIso),
    ]);
  } catch (e) {
    if (String(e).includes('UNIQUE') || String(e).includes('constraint')) {
      return json(env, request, { ok: false, error: 'profile_id_exists' }, 409);
    }
    throw e;
  }
  const fresh = await loadRow(env, id);
  return json(env, request, { ok: true, profileId: id, id, token, recoveryKey, profile: rowToFullProfile(fresh) }, 201);
}

function normalizeRKey(s) {
  // Для recoveryKey (MLR-...) хешируем букву за буквой без дефисов и пробелов, чтобы ввод с пробелами/без дефисов всегда совпадал.
  return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}
function normalizeBindCode(s) {
  return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

async function handleClaim(env, request, profileId) {
  const lim = checkIpCodeLimit(request, env);
  if (lim.blocked) return json(env, request, { ok: false, error: 'too_many_attempts' }, 429);
  const b = await readJsonBody(request, 10000);
  if (b.error) return json(env, request, { ok: false, error: b.error }, b.status);
  const rawCode = b.data.code || '';
  const codeHashFormatted = await sha256Hex(normalizeBindCode(rawCode));

  const row = await loadRow(env, profileId);
  if (!row) return json(env, request, { ok: false, error: 'profile_not_found' }, 404);
  if (row.claimed_at) return json(env, request, { ok: false, error: 'already_claimed', hint: 'Профиль уже привязан. Используйте восстановление (recover).' }, 409);

  const nowIso = new Date().toISOString();
  const nowSec = Math.floor(Date.now() / 1000);
  const token = randomBearerToken();
  const recoveryKey = randomRecoveryKey();
  const recHash = await sha256Hex(normalizeRKey(recoveryKey));
  const tokHash = await sha256Hex(token);
  const marker = `${nowIso}:${tokHash.slice(0, 12)}`;

  const useCodeSql = `UPDATE mlp_codes SET used_at = ?
    WHERE code_hash = ? AND profile_id = ? AND purpose = 'claim' AND used_at IS NULL AND expires_at > ?`;

  // Выдаём токен ТОЛЬКО если код только что погашен в ЭТОЙ транзакции (used_at = marker).
  const batchRes = await env.DB.batch([
    env.DB.prepare(useCodeSql).bind(marker, codeHashFormatted, profileId, nowSec),
    env.DB.prepare(`UPDATE mlp_profiles SET claimed_at = COALESCE(claimed_at, ?), recovery_hash = ?, last_sync_source = 'api'
                    WHERE id = ? AND EXISTS (SELECT 1 FROM mlp_codes WHERE code_hash = ? AND used_at = ?)`)
      .bind(nowIso, recHash, profileId, codeHashFormatted, marker),
    env.DB.prepare(`INSERT INTO mlp_tokens (token_hash, profile_id, label, created_at)
                    SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM mlp_codes WHERE code_hash = ? AND used_at = ?)`)
      .bind(tokHash, profileId, 'claim', nowIso, codeHashFormatted, marker),
    env.DB.prepare('SELECT * FROM mlp_profiles WHERE id = ?').bind(profileId),
    env.DB.prepare('SELECT token_hash FROM mlp_tokens WHERE token_hash = ?').bind(tokHash),
  ]);

  // Проверяем реальную вставленную строку токена (в D1 у INSERT...SELECT meta.changes может быть 0 даже при вставке).
  if (!batchRes[4] || !(batchRes[4].results || []).length) {
    return json(env, request, { ok: false, error: 'invalid_or_used_code' }, 403);
  }
  resetIpCodeLimit(request);
  const fresh = batchRes[3].results[0];
  return json(env, request, {
    ok: true, profileId, token, recoveryKey, profile: rowToFullProfile(fresh),
    message: 'Профиль привязан к этому устройству. Сохраните ключ восстановления recoveryKey — он показывается один раз.',
  });
}



async function handleRecover(env, request, profileId) {
  const lim = checkIpCodeLimit(request, env);
  if (lim.blocked) return json(env, request, { ok: false, error: 'too_many_attempts' }, 429);
  const b = await readJsonBody(request, 10000);
  if (b.error) return json(env, request, { ok: false, error: b.error }, b.status);
  const codeInput = String(b.data.code || '').trim();
  const row = await loadRow(env, profileId);
  if (!row) return json(env, request, { ok: false, error: 'profile_not_found' }, 404);

  const nowIso = new Date().toISOString();
  const nowSec = Math.floor(Date.now() / 1000);
  const token = randomBearerToken();
  const newRecoveryKey = randomRecoveryKey();
  const newRecHash = await sha256Hex(normalizeRKey(newRecoveryKey));
  const tokHash = await sha256Hex(token);

  if (normalizeRKey(codeInput).startsWith('MLR') && normalizeRKey(codeInput).length >= 10) {
    // Личный recoveryKey студента: атомарно ротируем на новый, токен выдаётся только при совпадении старого хеша.
    const oldHash = await sha256Hex(normalizeRKey(codeInput));
    if (!row.recovery_hash || row.recovery_hash !== oldHash) {
      return json(env, request, { ok: false, error: 'invalid_recovery_key' }, 403);
    }
    const batchRes = await env.DB.batch([
      env.DB.prepare('UPDATE mlp_profiles SET recovery_hash = ?, last_sync_source = ? WHERE id = ? AND recovery_hash = ?')
        .bind(newRecHash, 'api', profileId, oldHash),
      env.DB.prepare(`INSERT INTO mlp_tokens (token_hash, profile_id, label, created_at)
                      SELECT ?, ?, 'recover', ? WHERE EXISTS (SELECT 1 FROM mlp_profiles WHERE id = ? AND recovery_hash = ?)`)
        .bind(tokHash, profileId, nowIso, profileId, newRecHash),
      env.DB.prepare('SELECT * FROM mlp_profiles WHERE id = ?').bind(profileId),
      env.DB.prepare('SELECT token_hash FROM mlp_tokens WHERE token_hash = ?').bind(tokHash),
    ]);
    if (!(batchRes[3].results || []).length) {
      return json(env, request, { ok: false, error: 'recovery_key_already_used' }, 409);
    }
    resetIpCodeLimit(request);
    return json(env, request, {
      ok: true, profileId, token, recoveryKey: newRecoveryKey, profile: rowToFullProfile(batchRes[2].results[0]),
      message: 'Восстановлено на этом устройстве. Старый ключ восстановления аннулирован — сохраните новый.',
    });
  }

  // Иначе — одноразовый админ-код восстановления из mlp_codes (purpose='recover').
  const codeHash = await sha256Hex(normalizeBindCode(codeInput));
  const marker = `${nowIso}:${tokHash.slice(0, 12)}`;
  const batchRes = await env.DB.batch([
    env.DB.prepare(`UPDATE mlp_codes SET used_at = ?
                    WHERE code_hash = ? AND profile_id = ? AND purpose = 'recover' AND used_at IS NULL AND expires_at > ?`)
      .bind(marker, codeHash, profileId, nowSec),
    env.DB.prepare(`UPDATE mlp_profiles SET recovery_hash = ?, claimed_at = COALESCE(claimed_at, ?), last_sync_source = 'api'
                    WHERE id = ? AND EXISTS (SELECT 1 FROM mlp_codes WHERE code_hash = ? AND used_at = ?)`)
      .bind(newRecHash, nowIso, profileId, codeHash, marker),
    env.DB.prepare(`INSERT INTO mlp_tokens (token_hash, profile_id, label, created_at)
                    SELECT ?, ?, 'recover-admin', ? WHERE EXISTS (SELECT 1 FROM mlp_codes WHERE code_hash = ? AND used_at = ?)`)
      .bind(tokHash, profileId, nowIso, codeHash, marker),
    env.DB.prepare('SELECT * FROM mlp_profiles WHERE id = ?').bind(profileId),
    env.DB.prepare('SELECT token_hash FROM mlp_tokens WHERE token_hash = ?').bind(tokHash),
  ]);
  if (!(batchRes[4].results || []).length) {
    return json(env, request, { ok: false, error: 'invalid_or_used_code' }, 403);
  }
  resetIpCodeLimit(request);
  return json(env, request, {
    ok: true, profileId, token, recoveryKey: newRecoveryKey, profile: rowToFullProfile(batchRes[3].results[0]),
  });
}

async function handleRedeem(env, request, profileId) {
  const auth = await authorizeProfile(env, request, profileId);
  if (!auth.ok) return json(env, request, { ok: false, error: auth.error }, auth.status);
  const b = await readJsonBody(request, 10000);
  if (b.error) return json(env, request, { ok: false, error: b.error }, b.status);
  const code = String(b.data.code || '').trim();
  const row = await loadRow(env, profileId);
  if (!row) return json(env, request, { ok: false, error: 'profile_not_found' }, 404);
  const nowSec = Math.floor(Date.now() / 1000);

  let kind = null;
  let exp = 0;
  if (code.startsWith('MLP2.')) {
    kind = 'premium';
    exp = await verifyPremiumCode(row.id, code, nowSec, env.PREMIUM_PUBLIC_KEY || PUBKEYS.premium);
  } else if (code.startsWith('MLM2.')) {
    kind = 'mock';
    exp = await verifyMockCode(row.id, code, nowSec, env.MOCK_PUBLIC_KEY || PUBKEYS.mock);
  } else if (code.startsWith('MLG2.')) {
    kind = b.data.kind === 'mock' ? 'mock' : 'premium';
    exp = await verifyGrantCode(row.id, kind, code, nowSec, env.GRANT_PUBLIC_KEY || PUBKEYS.grant);
  }
  if (!exp) return json(env, request, { ok: false, error: 'code_invalid_expired_or_not_for_this_profile' }, 400);

  const nowIso = new Date().toISOString();
  if (kind === 'premium') {
    await env.DB.prepare(`UPDATE mlp_profiles SET premium_until = MAX(premium_until, ?), premium_lifetime = 0,
      last_sync_source = 'api', revision = revision + 1, updated_at = ? WHERE id = ?`)
      .bind(exp, nowIso, row.id).run();
  } else {
    await env.DB.prepare(`UPDATE mlp_profiles SET mock_until = MAX(mock_until, ?),
      last_sync_source = 'api', revision = revision + 1, updated_at = ? WHERE id = ?`)
      .bind(exp, nowIso, row.id).run();
  }
  const fresh = await loadRow(env, row.id);
  const full = rowToFullProfile(fresh);
  return json(env, request, {
    ok: true, kind, until: exp, profile: full,
    premium: full.premium, premiumUntil: full.premiumUntil || 0, mock: full.mock, mockUntil: full.mockUntil || 0,
    // Значения, которые фронтенд сразу пишет в localStorage для library-premium-bridge и AppProvider (секунды!):
    localStorageUpdates: {
      'ml-premium-until': String(fresh.premium_until || 0),
      'ml-mock-until': String(fresh.mock_until || 0),
    },
  });
}

async function handlePatchProfile(env, request, profileId) {
  const auth = await authorizeProfile(env, request, profileId);
  if (!auth.ok) return json(env, request, { ok: false, error: auth.error }, auth.status);
  const b = await readJsonBody(request, 120000);
  if (b.error) return json(env, request, { ok: false, error: b.error }, b.status);

  const rawPatch = isPlainObject(b.data.patch) ? b.data.patch : b.data;
  const san = sanitizeClientPatch(rawPatch);
  if (san.error) return json(env, request, { ok: false, error: san.error, ignored: san.ignored }, 400);

  const opId = typeof b.data.opId === 'string' ? b.data.opId.slice(0, 100) : null;
  const nowIso = new Date().toISOString();

  // Одно АТОМИРОВАННОЕ SQL-обновление внутри самого SQLite D1:
  // json_patch выполняет рекурсивный merge-patch (RFC 7396) внутри строки — параллельные PATCH разных полей
  // выстраиваются в одну очередь записи SQLite и применяются ВСЕ, не требуя CAS-перезапросов и не давая 409.
  // Защищённые поля (xp, level, premium, ...) и опасные ключи (__proto__ и т.п.) уже удалены sanitizeClientPatch выше.
  // Поле lastSeen в json_set обновляем явно (оно входит в патч дополнительно — но в данные от клиента не доверяем значению lastSeen).
  const patchForSql = { ...san.patch, lastSeen: nowIso };
  const patchStr = JSON.stringify(patchForSql);
  const nameParam = typeof san.patch.name === 'string' && san.patch.name.trim() ? san.patch.name : null;
  const gcParam = typeof san.patch.germanCards === 'number' ? san.patch.germanCards : null;
  const ftParam = typeof san.patch.fspTests === 'number' ? san.patch.fspTests : null;
  const tdParam = typeof san.patch.tasks === 'number' ? san.patch.tasks : null;

  const batchRes = await env.DB.batch([
    env.DB.prepare(
      `UPDATE mlp_profiles SET
        name = COALESCE(?2, name),
        german_cards = COALESCE(?3, german_cards),
        fsp_tests = COALESCE(?4, fsp_tests),
        tasks_done = COALESCE(?5, tasks_done),
        last_seen = ?6,
        updated_at = ?6,
        revision = revision + 1,
        last_sync_source = 'api',
        data_json = json_set(
          json_patch(CASE WHEN json_valid(COALESCE(data_json, '')) = 1 THEN data_json ELSE '{}' END, ?1),
          '$.lastSeen', ?6
        )
       WHERE id = ?7`,
    ).bind(patchStr, nameParam, gcParam, ftParam, tdParam, nowIso, profileId),
    env.DB.prepare('SELECT * FROM mlp_profiles WHERE id = ?').bind(profileId),
  ]);
  const fresh = batchRes[1].results && batchRes[1].results[0];
  if (!fresh) return json(env, request, { ok: false, error: 'profile_not_found' }, 404);
  return json(env, request, { ok: true, profile: rowToFullProfile(fresh), revision: fresh.revision, opId, ignored: san.ignored });
}

// ---------- Админ-эндпоинты ----------

async function handleAdminProfilesList(env, request) {
  const url = new URL(request.url);
  const limit = Math.min(2000, Math.max(1, Number(url.searchParams.get('limit')) || 1000));
  try {
    const r = await env.DB.prepare(
      'SELECT * FROM mlp_profiles ORDER BY last_seen DESC, id ASC LIMIT ?',
    ).bind(limit).all();
    const users = (r.results || []).map((row) => {
      const d = rowToFullProfile(row);
      return {
        ...d,
        id: row.id,
        device: row.id, // admin UI использует device: rt.id
        name: d.name || row.name,
        deviceToken: row.id,
        firstSeen: row.created_at,
        createdAt: row.created_at,
        lastSeen: row.last_seen,
        blocked: !!row.blocked,
        claimed: !!row.claimed_at,
        revision: row.revision,
        premium: d.premium,
        premiumUntil: row.premium_until || undefined,
        mock: d.mock,
        mockUntil: row.mock_until || undefined,
        tests: d.tests,
        questions: d.questions,
        accuracy: d.accuracy,
        results: d.tests,
        xp: d.xp,
      };
    });
    return json(env, request, { ok: true, users, count: users.length, serverTime: new Date().toISOString() });
  } catch {
    // Даже админу при ошибке D1 сообщаем ok:false (не «0 пользователей»).
    return json(env, request, { ok: false, error: 'd1_unavailable' }, 503);
  }
}

async function handleAdminPatchProfile(env, request, profileId) {
  const b = await readJsonBody(request, 20000);
  if (b.error) return json(env, request, { ok: false, error: b.error }, b.status);
  const row = await loadRow(env, profileId);
  if (!row) return json(env, request, { ok: false, error: 'profile_not_found' }, 404);
  const nowIso = new Date().toISOString();
  const blocked = b.data.blocked !== undefined ? (b.data.blocked ? 1 : 0) : row.blocked;
  const normEpochSec = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };
  let pUntil = b.data.premiumUntil !== undefined ? normEpochSec(b.data.premiumUntil) : normEpochSec(row.premium_until);
  let mUntil = b.data.mockUntil !== undefined ? normEpochSec(b.data.mockUntil) : normEpochSec(row.mock_until);
  const pLife = b.data.premiumLifetime !== undefined ? (b.data.premiumLifetime ? 1 : 0) : row.premium_lifetime;
  const name = typeof b.data.name === 'string' && b.data.name.trim() ? b.data.name.trim().slice(0, 80) : row.name;
  let cur = {};
  try { cur = JSON.parse(row.data_json || '{}'); } catch { cur = {}; }
  // При явной передаче сроков/бессрочного Premium синхронизируем legacy data_json.premium / mock с колонками D1,
  // иначе старый data_json.premium===true (от бессрочного доступа) не даст отозвать Premium (эвристика mLifetime/pLifetime).
  const nowSecPatch = Math.floor(Date.now() / 1000);
  if (b.data.premiumUntil !== undefined || b.data.premiumLifetime !== undefined) {
    cur.premium = !!(pLife === 1 || pUntil > nowSecPatch);
    if (pUntil > 0) cur.premiumUntil = pUntil; else delete cur.premiumUntil;
  }
  if (b.data.mockLifetime === true || b.data.mockLifetime === 'true') {
    mUntil = 0;
    cur.mock = true;
    delete cur.mockUntil;
  } else if (b.data.mockUntil !== undefined || b.data.mockLifetime === false) {
    if (b.data.mockUntil === undefined) mUntil = 0;
    cur.mock = mUntil > nowSecPatch;
    if (mUntil > 0) cur.mockUntil = mUntil; else delete cur.mockUntil;
  }
  const next = profileDataWithServerFields(cur, { ...row, premium_until: pUntil, mock_until: mUntil, premium_lifetime: pLife, name });
  await env.DB.prepare(
    `UPDATE mlp_profiles SET name = ?, data_json = ?, blocked = ?, premium_until = ?, mock_until = ?, premium_lifetime = ?,
      revision = revision + 1, updated_at = ? WHERE id = ?`,
  ).bind(name, JSON.stringify(next), blocked, pUntil, mUntil, pLife, nowIso, profileId).run();
  const fresh = await loadRow(env, profileId);
  return json(env, request, { ok: true, profile: rowToFullProfile(fresh), blocked: !!fresh.blocked });
}

async function handleAdminCreateCodes(env, request) {
  const b = await readJsonBody(request, 50000);
  if (b.error) return json(env, request, { ok: false, error: b.error }, b.status);
  const profileIds = Array.isArray(b.data.profileIds) ? b.data.profileIds.slice(0, 200) : [];
  const purpose = b.data.purpose === 'recover' ? 'recover' : 'claim';
  if (!profileIds.length) return json(env, request, { ok: false, error: 'profileIds_required' }, 400);
  const ttlSec = Math.min(90 * 86400, Math.max(60, Number(b.data.ttlSec) || (purpose === 'claim' ? 7 * 86400 : 30 * 86400)));
  const nowSec = Math.floor(Date.now() / 1000);
  const nowIso = new Date().toISOString();

  const codesOut = [];
  const skipped = [];
  const stmts = [];
  for (const pid of profileIds) {
    if (typeof pid !== 'string' || !/^[A-Za-z0-9-]{3,64}$/.test(pid)) { skipped.push({ profileId: String(pid).slice(0, 30), reason: 'bad_id' }); continue; }
    const row = await loadRow(env, pid);
    if (!row) { skipped.push({ profileId: pid, reason: 'not_found' }); continue; }
    if (purpose === 'claim' && row.claimed_at) { skipped.push({ profileId: pid, reason: 'already_claimed' }); continue; }
    const code = randomBindCode();
    const codeHash = await sha256Hex(normalizeBindCode(code));
    const expSec = nowSec + ttlSec;
    stmts.push(env.DB.prepare(
      'INSERT INTO mlp_codes (code_hash, profile_id, purpose, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)',
    ).bind(codeHash, pid, purpose, expSec, nowIso));
    codesOut.push({ profileId: pid, name: row.name, purpose, code, expiresAt: new Date(expSec * 1000).toISOString() });
  }
  // 1 statement на код, не более 25 за batch.
  for (let i = 0; i < stmts.length; i += 25) await env.DB.batch(stmts.slice(i, i + 25));
  return json(env, request, { ok: true, purpose, codes: codesOut, skipped });
}

async function handleAdminImportSnapshot(env, request) {
  const b = await readJsonBody(request, 5 * 1024 * 1024);
  if (b.error) return json(env, request, { ok: false, error: b.error }, b.status);
  const s = b.data.snapshot;
  if (!s || typeof s.rawText !== 'string') return json(env, request, { ok: false, error: 'snapshot.rawText_required' }, 400);
  const sha = await sha256Hex(s.rawText);
  if (s.sha256 && s.sha256 !== sha) return json(env, request, { ok: false, error: 'snapshot_sha256_mismatch' }, 400);
  let parsed;
  try { parsed = JSON.parse(s.rawText); } catch { return json(env, request, { ok: false, error: 'snapshot_not_json' }, 400); }
  const snap = {
    snapshotId: String(s.snapshotId || `imp-${Date.now()}`).slice(0, 120),
    sourceUrl: String(s.sourceUrl || DEFAULT_TEXTDB_URL),
    fetchedAt: String(s.fetchedAt || new Date().toISOString()),
    rawText: s.rawText,
    sha256: sha,
    byteSize: utf8(s.rawText).length,
    profileCount: parsed && typeof parsed === 'object' ? Object.keys(parsed).length : 0,
    data: parsed,
  };

  const execOne = async ({ sql, params }) => env.DB.prepare(sql).bind(...(params || [])).all();
  const runStatements = async (stmts) => {
    for (let i = 0; i < stmts.length; i += 25) {
      await env.DB.batch(stmts.slice(i, i + 25).map((s2) => env.DB.prepare(s2.sql).bind(...s2.params)));
    }
  };
  const execQuery = async ({ sql, params }) => env.DB.prepare(sql).bind(...(params || [])).all();

  if (b.data.dryRun) {
    return json(env, request, { ok: true, dryRun: true, wouldImport: Object.keys(parsed || {}).length, sha256: sha });
  }
  const imp = await importFreshSnapshot({ execOne, runStatements, snapshot: snap, saveArchive: true });
  const verify = await verifyImportedSnapshot({ execQuery, snapshot: snap });
  if (b.data.promote && verify.ok) {
    await env.DB.prepare("INSERT INTO mlp_config (key, value) VALUES ('cutover_state', 'live') ON CONFLICT(key) DO UPDATE SET value = 'live'").run();
    await env.DB.prepare("INSERT INTO mlp_config (key, value) VALUES ('migration_snapshot_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(snap.snapshotId).run();
  }
  return json(env, request, {
    ok: imp.attempted === verify.expectedFromSnapshot && verify.ok,
    importedAttempted: imp.attempted,
    verification: verify,
    promote: !!(b.data.promote && verify.ok),
  }, verify.ok ? 200 : 409);
}

async function handleAdminRestore(env, request) {
  // Восстановление профилей из ранее сохранённого снимка mlp_snapshots по snapshot_id (или из свежего файла backupRaw).
  const b = await readJsonBody(request, 5 * 1024 * 1024);
  if (b.error) return json(env, request, { ok: false, error: b.error }, b.status);
  let rawText = b.data.rawText;
  let snapshotCreatedAt = b.data.snapshotCreatedAt || b.data.xpEpoch || null;
  if (!rawText && b.data.snapshotId) {
    const s = await env.DB.prepare('SELECT registry_json, created_at FROM mlp_snapshots WHERE snapshot_id = ?').bind(b.data.snapshotId).first();
    if (!s) return json(env, request, { ok: false, error: 'snapshot_not_found' }, 404);
    rawText = s.registry_json;
    snapshotCreatedAt = s.created_at || snapshotCreatedAt;
  }
  if (!rawText) return json(env, request, { ok: false, error: 'rawText_or_snapshotId_required' }, 400);
  const runStatements = async (stmts) => {
    for (let i = 0; i < stmts.length; i += 25) {
      await env.DB.batch(stmts.slice(i, i + 25).map((s) => env.DB.prepare(s.sql).bind(...s.params)));
    }
  };
  const r = await restoreFromSnapshot({
    runStatements, rawSnapshotJson: rawText,
    xpEpoch: snapshotCreatedAt || new Date().toISOString(),
  });
  return json(env, request, { ok: true, restored: r.restored, note: 'Восстановлены поля профилей из снимка. Токены входа сохранены, сторонние профили не удалялись.' });
}

async function handleAdminReconcile(env, request) {
  const report = await reconcileLegacy({
    db: env.DB,
    legacyUrl: env.LEGACY_REGISTRY_URL || DEFAULT_TEXTDB_URL,
    fetchImpl: legacyFetch(env),
  });
  return json(env, request, report, report.ok ? 200 : 502);
}

export const WEEKLY_BACKUP_CRON = '0 3 * * 1'; // каждый понедельник 03:00 UTC
export const NOTIFY_CRON = '* * * * *'; // каждую минуту: облачный поллер уведомлений (notify.mjs)

// Неизменяемый снимок текущего состояния D1 (mlp_profiles) в таблицу mlp_snapshots.
// Формат registry_json — словарь { [id]: rowToFullProfile(row) }, 100% совместимый с restoreFromSnapshot и --restore!
// Токены (mlp_tokens), коды (mlp_codes), архивы ml_registry_archive_v1/ml_legacy_profiles_archive_v1 НЕ затрагиваются.
export async function createD1BackupSnapshot(env, { note = 'weekly-cron D1 snapshot', prefix = 'd1-weekly' } = {}) {
  const createdAt = new Date().toISOString();
  const registry = {};
  let lastId = '';
  for (;;) {
    const r = await env.DB.prepare('SELECT * FROM mlp_profiles WHERE id > ? ORDER BY id ASC LIMIT 500').bind(lastId).all();
    const rows = r.results || [];
    for (const row of rows) {
      registry[row.id] = { ...rowToFullProfile(row), premiumLifetime: Number(row.premium_lifetime) === 1 };
      lastId = row.id;
    }
    if (rows.length < 500) break;
  }
  const rawText = stableStringify(registry);
  const sha = await sha256Hex(rawText);
  const byteSize = new TextEncoder().encode(rawText).length;
  const profileCount = Object.keys(registry).length;
  const snapshotId = `${prefix}-${createdAt.replace(/[:.]/g, '-')}-${sha.slice(0, 12)}`;
  await env.DB.prepare(
    `INSERT INTO mlp_snapshots (snapshot_id, source_url, sha256, byte_size, profile_count, registry_json, created_at, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(snapshot_id) DO NOTHING`,
  ).bind(snapshotId, 'd1://mlp_profiles', sha, byteSize, profileCount, rawText, createdAt, note).run();
  return { snapshotId, sha256: sha, byteSize, profileCount, createdAt, note, rawText, snapshot: registry };
}

async function handleAdminBackupD1(env, request) {
  const adm = await requireAdmin(env, request);
  if (!adm.ok) return json(env, request, { ok: false, error: adm.error }, adm.status);
  const snap = await createD1BackupSnapshot(env, { note: 'manual admin D1 backup', prefix: 'd1-manual' });
  return json(env, request, {
    ok: true, snapshotId: snap.snapshotId, sha256: snap.sha256, byteSize: snap.byteSize, profileCount: snap.profileCount,
    createdAt: snap.createdAt, registryJson: snap.rawText,
  });
}

async function handleAdminSnapshotsList(env, request) {
  const adm = await requireAdmin(env, request);
  if (!adm.ok) return json(env, request, { ok: false, error: adm.error }, adm.status);
  try {
    const r = await env.DB.prepare(
      'SELECT snapshot_id, source_url, sha256, byte_size, profile_count, created_at, note FROM mlp_snapshots ORDER BY created_at DESC LIMIT 50',
    ).all();
    return json(env, request, { ok: true, snapshots: r.results || [] });
  } catch (e) {
    return json(env, request, { ok: false, error: 'snapshots_unavailable' }, 503);
  }
}

async function handleAdminConfig(env, request) {
  const adm = await requireAdmin(env, request);
  if (!adm.ok) return json(env, request, { ok: false, error: adm.error }, adm.status);
  const b = await readJsonBody(request, 5000);
  if (b.error) return json(env, request, { ok: false, error: b.error }, b.status);
  // Разрешаем переключать ТОЛЬКО флаг legacy-моста (например при cutover/rollback grace), ничего другого.
  if (b.data.key !== 'legacy_bridge_enabled') {
    return json(env, request, { ok: false, error: 'only_legacy_bridge_enabled_allowed' }, 400);
  }
  const val = b.data.value === true || b.data.value === '1' ? '1' : '0';
  await env.DB.prepare(
    "INSERT INTO mlp_config (key, value) VALUES ('legacy_bridge_enabled', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).bind(val).run();
  return json(env, request, { ok: true, key: 'legacy_bridge_enabled', value: val });
}

async function handleLeaderboard(env, request) {
  const url = new URL(request.url);
  const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 500));
  try {
    const r = await env.DB.prepare(
      `SELECT id, name, data_json, xp, level, title, tier, questions, correct, tests, accuracy, german_cards, fsp_tests, tasks_done, premium_until, mock_until, premium_lifetime, intro_seen, created_at, last_seen, blocked FROM mlp_profiles ORDER BY xp DESC, accuracy DESC, id ASC LIMIT ?`,
    ).bind(limit).all();
    const users = (r.results || []).map(rowToPublicUser);
    leaderboardCache.set(limit, { users, at: new Date().toISOString() });
    if (leaderboardCache.size > 8) leaderboardCache.delete(leaderboardCache.keys().next().value);
    return json(env, request, { ok: true, users, count: users.length, stale: false, serverTime: new Date().toISOString() });
  } catch {
    // D1 временно недоступна/перегружена -> НИКОГДА не отдаём пустой массив как «пустую базу».
    const cached = leaderboardCache.get(limit);
    if (cached && cached.users && cached.users.length > 0) {
      return json(env, request, {
        ok: true, users: cached.users, count: cached.users.length, stale: true,
        warning: 'd1_temporarily_unavailable_showing_cached_leaderboard', cachedAt: cached.at,
      }, 200);
    }
    return json(env, request, { ok: false, error: 'd1_temporarily_unavailable' }, 503);
  }
}

async function route(env, request) {
  const url = new URL(request.url);
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const method = request.method.toUpperCase();

  if (method === 'GET' && p === '/v1/health') {
    try {
      const r = await env.DB.prepare('SELECT COUNT(*) AS c FROM mlp_profiles').first();
      const cs = await env.DB.prepare("SELECT value FROM mlp_config WHERE key = 'cutover_state'").first();
      return json(env, request, { ok: true, version: VERSION, time: new Date().toISOString(), profiles: r.c, cutoverState: cs ? cs.value : 'pre' });
    } catch (e) {
      return json(env, request, { ok: false, error: 'd1_unavailable', version: VERSION }, 503);
    }
  }

  if (method === 'GET' && p === '/v1/leaderboard') return handleLeaderboard(env, request);

  if (method === 'POST' && p === '/v1/profiles') return handleCreateProfile(env, request);

  if (method === 'GET' && p === '/v1/me') {
    const tok = getBearer(request);
    const ownerId = tok ? await findProfileByToken(env, tok) : null;
    if (!ownerId) return json(env, request, { ok: false, error: 'invalid_token' }, 401);
    let row = await loadRow(env, ownerId);
    if (!row) return json(env, request, { ok: false, error: 'profile_not_found' }, 404);
    if (url.searchParams.get('syncGrants') === '1') {
      try { row = (await applySignedGrantsForProfile(env, row)).row; } catch { /* при сбое сети грантов не трогаем D1 */ }
    }
    const full = rowToFullProfile(row);
    return json(env, request, {
      ok: true, profileId: row.id, profile: full, premiumUntil: row.premium_until, mockUntil: row.mock_until,
      blocked: !!row.blocked, introSeen: !!row.intro_seen, premiumLifetime: Number(row.premium_lifetime) === 1,
      localStorageUpdates: { 'ml-premium-until': String(row.premium_until || 0), 'ml-mock-until': String(row.mock_until || 0) },
    });
  }

  const profMatch = /^\/v1\/profiles\/([^/]+)(?:\/(.*))?$/.exec(p);
  if (profMatch) {
    const id = decodeURIComponent(profMatch[1]);
    const sub = profMatch[2] || '';
    if (!/^[A-Za-z0-9-]{3,64}$/.test(id)) return json(env, request, { ok: false, error: 'invalid_profile_id' }, 400);

    if (method === 'POST' && sub === 'claim') return handleClaim(env, request, id);
    if (method === 'POST' && sub === 'recover') return handleRecover(env, request, id);

    if (method === 'POST' && sub === 'intro-seen') {
      // Точечный флаг просмотра вводного видео (бывший SM(e)). Устанавливает ТОЛЬКО introSeen=true, ничего больше.
      // Для уже привязанного к владельцу профиля менять его можно только по его Bearer-токену или админом.
      const row = await loadRow(env, id);
      if (!row) return json(env, request, { ok: false, error: 'profile_not_found' }, 404);
      if (row.claimed_at) {
        const tok = getBearer(request);
        const ownerId = tok ? await findProfileByToken(env, tok) : null;
        const isAdmin = ownerId === id ? false : await isValidAdminToken(request, env);
        if (ownerId !== id && !isAdmin) return json(env, request, { ok: false, error: 'auth_required_for_claimed_profile' }, 403);
      }
      await env.DB.prepare(`UPDATE mlp_profiles SET intro_seen = 1, data_json = json_set(COALESCE(data_json, '{}'), '$.introSeen', 1), last_seen = ? WHERE id = ?`)
        .bind(new Date().toISOString(), id).run();
      return json(env, request, { ok: true, introSeen: true });
    }

    if (method === 'GET' && sub === '') {
      const row = await loadRow(env, id);
      if (!row) return json(env, request, { ok: false, error: 'profile_not_found' }, 404);
      // Полный профиль с кастомными полями отдаём ТОЛЬКО владельцу по токену или админу.
      const tok = getBearer(request);
      const ownerId = tok ? await findProfileByToken(env, tok) : null;
      const isOwner = ownerId === id;
      const isAdmin = isOwner ? false : await isValidAdminToken(request, env);
      if (isOwner || isAdmin) {
        return json(env, request, { ok: true, profileId: id, profile: rowToFullProfile(row), auth: true, blocked: !!row.blocked, introSeen: !!row.intro_seen, claimed: !!row.claimed_at });
      }
      return json(env, request, { ok: true, profileId: id, profile: publicSummary(row), auth: false, blocked: !!row.blocked, introSeen: !!row.intro_seen, claimed: !!row.claimed_at });
    }

    if (method === 'PATCH' && sub === '') return handlePatchProfile(env, request, id);

    if (method === 'POST' && sub === 'progress') {
      const auth = await authorizeProfile(env, request, id);
      if (!auth.ok) return json(env, request, { ok: false, error: auth.error }, auth.status);
      const b = await readJsonBody(request, 120000);
      if (b.error) return json(env, request, { ok: false, error: b.error }, b.status);
      const row = await loadRow(env, id);
      if (!row) return json(env, request, { ok: false, error: 'profile_not_found' }, 404);
      if (row.blocked) return json(env, request, { ok: false, error: 'profile_blocked' }, 403);
      const maxDailyXp = Number(env.MAX_DAILY_XP) > 0 ? Number(env.MAX_DAILY_XP) : 3000;
      const v = validateProgressEvents(b.data.events, row, Date.now(), maxDailyXp);
      if (v.error) return json(env, request, { ok: false, error: v.error }, 400);
      let after = row;
      if (v.valid.length) after = await applyProgressBatch(env, row, v.valid, maxDailyXp);
      return json(env, request, {
        ok: true, profile: rowToFullProfile(after), revision: after.revision,
        xp: after.xp, xpAdded: after.xp - row.xp,
        acceptedCandidates: v.valid.length, invalidCount: v.errors.length, errors: v.errors.slice(0, 10),
        ignoredBeforeEpoch: v.ignoredBeforeEpoch,
      });
    }

    if (method === 'POST' && sub === 'redeem') return handleRedeem(env, request, id);

    if (method === 'POST' && sub === 'pair-code') {
      // Авторизованный пользователь на своём устройстве получает одноразовый код, чтобы войти в СВОЙ профиль на другом устройстве.
      const auth = await authorizeProfile(env, request, id);
      if (!auth.ok) return json(env, request, { ok: false, error: auth.error }, auth.status);
      const row = await loadRow(env, id);
      if (!row) return json(env, request, { ok: false, error: 'profile_not_found' }, 404);
      const code = randomBindCode();
      const codeHash = await sha256Hex(normalizeBindCode(code));
      const nowSec = Math.floor(Date.now() / 1000);
      const expSec = nowSec + 15 * 60;
      await env.DB.prepare('INSERT INTO mlp_codes (code_hash, profile_id, purpose, expires_at, used_at, created_at) VALUES (?, ?, \'recover\', ?, NULL, ?)')
        .bind(codeHash, id, expSec, new Date().toISOString()).run();
      return json(env, request, { ok: true, code, purpose: 'recover', expiresAt: new Date(expSec * 1000).toISOString() });
    }
  }

  // Второстепенные легаси-ключи (заявки/реквизиты/объявления/гранты/визиты/фидбеки) — D1 mlp_kv.
  const kvMatch = /^\/v1\/kv\/(.+)$/.exec(p);
  if (kvMatch && (method === 'GET' || method === 'POST' || method === 'PUT')) {
    return handleKvStorage(env, request, decodeURIComponent(kvMatch[1]), method);
  }

  if (p.startsWith('/v1/admin/')) {
    const adm = await requireAdmin(env, request);
    if (!adm.ok) return json(env, request, { ok: false, error: adm.error }, adm.status);

    if (method === 'GET' && p === '/v1/admin/profiles') return handleAdminProfilesList(env, request);
    if (method === 'POST' && p === '/v1/admin/codes') return handleAdminCreateCodes(env, request);
    if (method === 'POST' && p === '/v1/admin/import-snapshot') return handleAdminImportSnapshot(env, request);
    if (method === 'POST' && p === '/v1/admin/restore-snapshot') return handleAdminRestore(env, request);
    if (method === 'POST' && p === '/v1/admin/reconcile') return handleAdminReconcile(env, request);
    if (method === 'POST' && p === '/v1/admin/backup-d1') return handleAdminBackupD1(env, request);
    if (method === 'GET' && p === '/v1/admin/snapshots') return handleAdminSnapshotsList(env, request);
    if (method === 'POST' && p === '/v1/admin/config') return handleAdminConfig(env, request);

    const admProf = /^\/v1\/admin\/profiles\/([^/]+)$/.exec(p);
    if (admProf && method === 'PATCH') return handleAdminPatchProfile(env, request, decodeURIComponent(admProf[1]));
  }

  return json(env, request, { ok: false, error: 'route_not_found', path: p, method }, 404);
}

export default {
  async fetch(request, env, ctx) {
    try {
      if (request.method === 'OPTIONS') {
        return new Response(null, { status: 204, headers: makeCorsHeaders(env, request) });
      }
      return await route(env, request);
    } catch (e) {
      console.error('api_error', request.method, new URL(request.url).pathname, String(e && e.message || e));
      return json(env, request, { ok: false, error: 'internal_or_db_error', ...(env.DEBUG_ERRORS === '1' ? { debugDetail: String(e && e.stack || e) } : {}) }, 503);
    }
  },

  async scheduled(event, env, ctx) {
    const cronExpr = String((event && event.cron) || '');
    ctx.waitUntil((async () => {
      // Отдельный cron каждую минуту — только поллер уведомлений:
      // reconcile/weekly-снимок на нём НЕ запускаем (иначе reconcile разросся бы с
      // 144 до 1440 срабатываний в сутки).
      if (cronExpr === NOTIFY_CRON) {
        try {
          const report = await runNotifyTick(env);
          if (!report.ok || report.sent || report.marked) console.log('notify_tick', JSON.stringify(report));
        } catch (e) {
          console.error('notify_cron_error', String(e && e.message || e));
        }
        return;
      }
      if (cronExpr === WEEKLY_BACKUP_CRON) {
        try {
          await createD1BackupSnapshot(env, { note: 'weekly-cron D1 snapshot', prefix: 'd1-weekly' });
          // Храним последние 12 еженедельных снимков D1; снимки миграции fresh-* и reconcile-* НЕ удаляем.
          await env.DB.prepare(
            "DELETE FROM mlp_snapshots WHERE snapshot_id LIKE 'd1-weekly-%' AND snapshot_id NOT IN (SELECT snapshot_id FROM mlp_snapshots WHERE snapshot_id LIKE 'd1-weekly-%' ORDER BY created_at DESC, snapshot_id DESC LIMIT 12)",
          ).run();
        } catch (e) {
          console.error('weekly_backup_cron_error', String(e && e.message || e));
        }
      }
      try {
        const flag = await env.DB.prepare("SELECT value FROM mlp_config WHERE key = 'legacy_bridge_enabled'").first();
        if (flag && flag.value === '1') {
          await reconcileLegacy({ db: env.DB, legacyUrl: env.LEGACY_REGISTRY_URL || DEFAULT_TEXTDB_URL, fetchImpl: legacyFetch(env) });
        }
      } catch (e) {
        console.error('reconcile_cron_error', String(e && e.message || e));
      }
    })());
  },
};


