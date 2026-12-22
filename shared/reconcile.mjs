// Согласование со старыми версиями сайта, которые ещё пишут весь реестр TextDB (п. 6).
// Принципы:
//  1) Никогда НЕ удаляем профили из D1, даже если их нет в TextDB (legacy q0() режет реестр до 400 последних!).
//  2) Сравниваем каждую запись TextDB с её прошлым видом (mlp_legacy_sync.last_json) — трёхстороннее слияние:
//     в D1 переносятся ТОЛЬКО поля, которые реально изменились в TextDB со времени прошлого согласования.
//  3) Поля, которые уже ведёт новый API (прогресс / XP / Premium / привязанные профили), старые вкладки не затирают.
//  4) Повторный снимок с тем же SHA-256 вообще не пишет в D1 (0 rows_written на холостом опросе).

import {
  isPlainObject, stableStringify, sha256Hex, deepMerge, levelForXp,
} from './core.mjs';
import { buildRowObject, recIsUsable } from './import-lib.mjs';

const LEGACY_PATCH_BLOCKLIST = new Set([
  'id', 'introSeen', 'premium', 'premiumUntil', 'premiumLifetime', 'mock', 'mockUntil',
]);
const LEGACY_STATS_KEYS = new Set(['xp', 'level', 'title', 'tier', 'questions', 'correct', 'tests', 'accuracy']);

async function runBatches(db, stmts, chunkSize = 25) {
  // Ограничение chunkSize <= 25 держит нас ниже лимита 50 запросов на вызов Worker на Free-тарифе.
  let done = 0;
  for (let i = 0; i < stmts.length; i += chunkSize) {
    const slice = stmts.slice(i, i + chunkSize);
    await db.batch(slice.map((s) => db.prepare(s.sql).bind(...s.params)));
    done += slice.length;
  }
  return done;
}

function nonNegInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}
function normSec(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n >= 1e12 ? n / 1000 : n);
}

export function planLegacyRecordUpdate(row, prevLegacy, curLegacy) {
  const prev = isPlainObject(prevLegacy) ? prevLegacy : {};
  const changed = [];
  const removed = [];
  for (const k of Object.keys(curLegacy)) {
    if (JSON.stringify(curLegacy[k]) !== JSON.stringify(prev[k])) changed.push(k);
  }
  for (const k of Object.keys(prev)) {
    if (!Object.prototype.hasOwnProperty.call(curLegacy, k)) removed.push(k);
  }

  const curData = (() => { try { return JSON.parse(row.data_json || '{}'); } catch { return {}; } })();
  const subset = {};
  for (const k of changed) {
    if (LEGACY_PATCH_BLOCKLIST.has(k) || LEGACY_STATS_KEYS.has(k)) continue;
    subset[k] = curLegacy[k];
  }
  let nextData = deepMerge(curData, subset);
  // Ключевые необязательные поля, которые legacy иногда удаляет (например avatar=null/удаление): учитываем явно
  if (removed.includes('avatar') && Object.prototype.hasOwnProperty.call(curLegacy, 'avatar') === false) {
    delete nextData.avatar;
  }

  const claimedOrApi = !!row.claimed_at || row.last_sync_source === 'api' || Number(row.progress_xp) > 0;
  let xpBase = Number(row.xp_base) || 0;
  let xp = Number(row.xp) || 0;
  let questions = Number(row.questions) || 0;
  let correct = Number(row.correct) || 0;
  let tests = Number(row.tests) || 0;
  let accuracy = Number(row.accuracy) || 0;
  let level = Number(row.level) || 1;
  let title = row.title || 'Стажёр';
  let tier = row.tier || 'bronze';
  let germanCards = nonNegInt(row.german_cards ?? curData.germanCards);
  let fspTests = nonNegInt(row.fsp_tests ?? curData.fspTests);
  let tasksDone = nonNegInt(row.tasks_done ?? curData.tasks);

  // Статистику/XP из legacy берём ТОЛЬКО для ещё не перешедших на D1 профилей (иначе старая вкладка перезапишет новый XP).
  if (!claimedOrApi && LEGACY_STATS_KEYS.size > 0) {
    const hasStatsChange = changed.some((k) => LEGACY_STATS_KEYS.has(k));
    if (hasStatsChange) {
      xp = nonNegInt(curLegacy.xp);
      xpBase = xp;
      questions = nonNegInt(curLegacy.questions);
      correct = nonNegInt(curLegacy.correct);
      tests = nonNegInt(curLegacy.tests);
      accuracy = curLegacy.accuracy != null && Number.isFinite(Number(curLegacy.accuracy))
        ? nonNegInt(curLegacy.accuracy)
        : (questions ? Math.round((correct / questions) * 100) : 0);
      const lvl = levelForXp(xp);
      level = Number.isInteger(curLegacy.level) ? curLegacy.level : lvl.level;
      title = typeof curLegacy.title === 'string' ? curLegacy.title : lvl.title;
      tier = typeof curLegacy.tier === 'string' ? curLegacy.tier : lvl.tier;
    }
    if (changed.includes('germanCards')) germanCards = nonNegInt(curLegacy.germanCards);
    if (changed.includes('fspTests')) fspTests = nonNegInt(curLegacy.fspTests);
    if (changed.includes('tasks')) tasksDone = nonNegInt(curLegacy.tasks);
  }
  nextData.germanCards = germanCards;
  nextData.fspTests = fspTests;
  nextData.tasks = tasksDone;

  const nowSec = Math.floor(Date.now() / 1000);
  let premiumUntil = Number(row.premium_until) || 0;
  let mockUntil = Number(row.mock_until) || 0;
  // Premium/Mock из старого клиента только повышаем (никогда не обнуляем свежую выдачу устаревшей вкладкой).
  const pIn = normSec(curLegacy.premiumUntil);
  const mIn = normSec(curLegacy.mockUntil);
  if (pIn > nowSec && pIn > premiumUntil) premiumUntil = pIn;
  if (mIn > nowSec && mIn > mockUntil) mockUntil = mIn;
  nextData.premium = premiumUntil > nowSec || nextData.premium === true;
  if (premiumUntil > 0) nextData.premiumUntil = premiumUntil; else delete nextData.premiumUntil;
  nextData.mock = mockUntil > nowSec || nextData.mock === true;
  if (mockUntil > 0) nextData.mockUntil = mockUntil; else delete nextData.mockUntil;

  const nextName = typeof subset.name === 'string' && subset.name.trim() ? subset.name.trim().slice(0, 80) : row.name;
  nextData.name = nextName;
  nextData.lastSeen = (typeof curLegacy.lastSeen === 'string' && curLegacy.lastSeen) ? curLegacy.lastSeen : row.last_seen;
  nextData.questions = questions;
  nextData.correct = correct;
  nextData.tests = tests;
  nextData.xp = xp;

  return {
    changedCount: changed.length + removed.length,
    nextData,
    stats: { xpBase, xp, questions, correct, tests, accuracy, level, title, tier, germanCards, fspTests, tasksDone },
    premiumUntil,
    mockUntil,
    name: nextName,
    introAdd: curLegacy.introSeen ? 1 : 0,
    lastSeen: typeof curLegacy.lastSeen === 'string' && curLegacy.lastSeen ? curLegacy.lastSeen : row.last_seen,
    changedKeys: changed,
  };
}

export async function reconcileLegacy({
  db,
  legacyUrl = 'https://textdb.dev/api/data/ml777-students-k4x9q2',
  fetchImpl = fetch,
  timeoutMs = 15000,
} = {}) {
  const startedIso = new Date().toISOString();
  const fetchJsonRaw = async (url) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      const r = await fetchImpl(url, { cache: 'no-store', signal: ctrl.signal });
      if (!r.ok) return { ok: false, status: r.status, raw: '', data: null };
      const raw = await r.text();
      if (!raw || raw === 'Not Found' || raw.startsWith('<')) return { ok: true, empty: true, raw: '', data: null };
      return { ok: true, raw, data: JSON.parse(raw) };
    } finally {
      clearTimeout(t);
    }
  };

  const [regRes, blockRes] = await Promise.all([
    fetchJsonRaw(legacyUrl),
    fetchJsonRaw(`${legacyUrl}-blocked`).catch(() => ({ ok: false, data: null, raw: '' })),
  ]);
  if (!regRes.ok) return { ok: false, reason: 'legacy_fetch_failed', status: regRes.status };
  const legacyData = regRes.empty || regRes.data == null ? {} : regRes.data;
  if (!isPlainObject(legacyData)) return { ok: false, reason: 'legacy_not_object' };
  const blockedMap = blockRes.ok && isPlainObject(blockRes.data) ? blockRes.data : null;
  const blockedRaw = blockedMap ? stableStringify(blockedMap) : '';

  const combinedSha = await sha256Hex(regRes.raw + '\n' + blockedRaw);
  const lastShaRow = await db.prepare("SELECT value FROM mlp_config WHERE key = 'last_reconcile_sha'").first();
  if (lastShaRow && lastShaRow.value === combinedSha) {
    return { ok: true, skipped: 'unchanged', changed: 0, checkedAt: startedIso };
  }

  const existingRes = await db.prepare(
    'SELECT id, name, data_json, revision, claimed_at, xp_base, progress_xp, xp, questions, correct, tests, german_cards, fsp_tests, tasks_done, accuracy, level, title, tier, premium_until, mock_until, last_sync_source, last_seen FROM mlp_profiles',
  ).all();
  const existing = new Map((existingRes.results || []).map((r) => [r.id, r]));

  const syncRows = await db.prepare('SELECT profile_id, last_json FROM mlp_legacy_sync').all();
  const prevSync = new Map((syncRows.results || []).map((r) => [r.profile_id, JSON.parse(r.last_json)]));

  const nowIso = new Date().toISOString();
  const inserts = [];
  const updates = [];
  const syncUpserts = [];
  const blockedUpdates = [];
  let added = 0;
  let mergedLegacyChanges = 0;

  for (const [id, rec] of Object.entries(legacyData)) {
    if (!recIsUsable(id, rec)) continue;
    const row = existing.get(id);
    if (!row) {
      // Новый профиль, созданный уже ПОСЛЕ перехода пользователем старой версии сайта -> переносим в D1 (но не доверяем его чужую правку без привязки).
      const built = buildRowObject(id, rec, { xpEpoch: startedIso, source: 'legacy-post' });
      const cols = [
        'id', 'name', 'data_json', 'xp_epoch', 'xp_base', 'progress_xp', 'xp', 'questions', 'correct',
        'tests', 'german_cards', 'fsp_tests', 'tasks_done',
        'accuracy', 'level', 'title', 'tier', 'premium_until', 'mock_until', 'intro_seen',
        'source', 'last_sync_source', 'last_seen', 'created_at',
      ];
      const obj = { ...built, last_sync_source: 'legacy-textdb', last_seen: built.last_seen || startedIso, updated_at: nowIso };
      cols.push('updated_at');
      inserts.push({
        sql: `INSERT INTO mlp_profiles (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')}) ON CONFLICT(id) DO NOTHING`,
        params: cols.map((c) => obj[c]),
      });
      added++;
    } else {
      const plan = planLegacyRecordUpdate(row, prevSync.get(id), rec);
      if (plan.changedCount > 0 || (plan.introAdd && !Number(row.intro_seen))) {
        const s = plan.stats;
        updates.push({
          sql: `UPDATE mlp_profiles SET
            name = ?, data_json = ?, xp_base = ?, xp = ?, questions = ?, correct = ?, tests = ?,
            german_cards = ?, fsp_tests = ?, tasks_done = ?, accuracy = ?,
            level = ?, title = ?, tier = ?, premium_until = ?, mock_until = ?,
            intro_seen = MAX(intro_seen, ?), last_seen = ?, revision = revision + 1, updated_at = ?
          WHERE id = ?`,
          params: [
            plan.name, stableStringify(plan.nextData), s.xpBase, s.xp, s.questions, s.correct, s.tests,
            s.germanCards, s.fspTests, s.tasksDone,
            s.accuracy, s.level, s.title, s.tier, plan.premiumUntil, plan.mockUntil, plan.introAdd,
            plan.lastSeen, nowIso, id,
          ],
        });
        mergedLegacyChanges++;
      }
    }
    syncUpserts.push({
      sql: `INSERT INTO mlp_legacy_sync (profile_id, last_json, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(profile_id) DO UPDATE SET last_json = excluded.last_json, updated_at = excluded.updated_at`,
      params: [id, stableStringify(rec), nowIso],
    });
  }

  if (blockedMap) {
    for (const [id, val] of Object.entries(blockedMap)) {
      if (existing.has(id) || legacyData[id]) {
        blockedUpdates.push({
          sql: 'UPDATE mlp_profiles SET blocked = ? WHERE id = ?',
          params: [val === true ? 1 : 0, id],
        });
      }
    }
  }

  await runBatches(db, inserts);
  await runBatches(db, updates);
  await runBatches(db, syncUpserts);
  await runBatches(db, blockedUpdates);

  // Сохраняем бэкап только когда содержимое изменилось (раз в 10 мин на холостом ходу бесплатно и без записей).
  if (!regRes.empty && regRes.raw) {
    const rawSha = await sha256Hex(regRes.raw);
    const snapId = `reconcile-${startedIso.replace(/[:.]/g, '-')}-${rawSha.slice(0, 8)}`;
    await db.prepare(
      `INSERT INTO mlp_snapshots (snapshot_id, source_url, sha256, byte_size, profile_count, registry_json, created_at, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'auto-reconcile snapshot (changed)') ON CONFLICT(snapshot_id) DO NOTHING`,
    ).bind(snapId, legacyUrl, rawSha, new TextEncoder().encode(regRes.raw).length, Object.keys(legacyData).length, regRes.raw, nowIso).run();
  }

  await db.prepare(
    "INSERT INTO mlp_config (key, value) VALUES ('last_reconcile_sha', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).bind(combinedSha).run();

  return {
    ok: true,
    checkedAt: startedIso,
    legacyCount: Object.keys(legacyData).length,
    addedFromLegacy: added,
    mergedFromLegacy: mergedLegacyChanges,
    skipped: 'no',
  };
}
