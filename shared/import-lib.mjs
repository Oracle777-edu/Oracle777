// Логика свежей миграции, проверки и восстановления (п. 5).
// Работает ТОЛЬКО с таблицами mlp_*. Существующие архивы ml_registry_archive_v1 / ml_legacy_profiles_archive_v1 и TextDB не меняются.

import {
  canonicalize, stableStringify, sha256Hex, levelForXp, isPlainObject,
} from './core.mjs';

export const DEFAULT_TEXTDB_KEY = 'ml777-students-k4x9q2';
export const DEFAULT_TEXTDB_URL = `https://textdb.dev/api/data/${DEFAULT_TEXTDB_KEY}`;

export function normSec(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.floor(n >= 1e12 ? n / 1000 : n);
}

export function nonNegInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function recIsUsable(key, rec) {
  return typeof key === 'string' && /^[A-Za-z0-9-]{3,64}$/.test(key) && isPlainObject(rec);
}

export function validateRegistryObject(obj) {
  if (!isPlainObject(obj)) return { ok: false, reason: 'not_object' };
  const keys = Object.keys(obj);
  if (keys.length > 50000) return { ok: false, reason: 'too_many_profiles' };
  let nonObject = 0;
  for (const k of keys) {
    if (!recIsUsable(k, obj[k])) nonObject++;
  }
  return { ok: nonObject === 0, nonObject, count: keys.length };
}

// Свежий снимок прямо из TextDB. Хранит точный rawText (байт-в-байт тело ответа) + его sha256.
export async function fetchFreshTextDbSnapshot({
  url = DEFAULT_TEXTDB_URL,
  fetchImpl = fetch,
  timeoutMs = 25000,
  snapshotId = null,
} = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  const fetchedAt = new Date().toISOString();
  try {
    const res = await fetchImpl(url, { cache: 'no-store', signal: ctrl.signal });
    if (!res.ok) throw new Error(`TextDB HTTP ${res.status}`);
    const rawText = await res.text();
    const data = JSON.parse(rawText);
    const check = validateRegistryObject(data);
    if (!check.ok) throw new Error(`Invalid TextDB registry: ${check.reason || ('nonObject=' + check.nonObject)}`);
    const sha256 = await sha256Hex(rawText);
    const id = snapshotId || `fresh-${fetchedAt.replace(/[:.]/g, '-')}-${sha256.slice(0, 12)}`;
    return {
      snapshotId: id,
      sourceUrl: url,
      fetchedAt,
      sha256,
      byteSize: new TextEncoder().encode(rawText).length,
      profileCount: Object.keys(data).length,
      rawText,
      data,
    };
  } finally {
    clearTimeout(timer);
  }
}

// Строка mlp_profiles из исходной записи rec. original_json — точная canonical-строка самой записи rec без каких-либо правок.
export function buildRowObject(id, rec, { xpEpoch, source = 'legacy' }) {
  const dataObj = { ...rec, id };
  const xpBase = nonNegInt(rec.xp);
  const lvl = levelForXp(xpBase);
  const q = nonNegInt(rec.questions);
  const c = Math.min(q, nonNegInt(rec.correct));
  const tests = nonNegInt(rec.tests);
  const pUntil = normSec(rec.premiumUntil);
  const mUntil = normSec(rec.mockUntil);
  const createdAt = (typeof rec.createdAt === 'string' && rec.createdAt) || xpEpoch;
  const lastSeen = (typeof rec.lastSeen === 'string' && rec.lastSeen) || createdAt;
  return {
    id,
    name: typeof rec.name === 'string' && rec.name.trim() ? rec.name.slice(0, 80) : 'Студент',
    data_json: stableStringify(dataObj),
    original_json: stableStringify(rec),
    xp_epoch: xpEpoch,
    xp_base: xpBase,
    progress_xp: 0,
    xp: xpBase,
    questions: q,
    correct: c,
    tests,
    german_cards: nonNegInt(rec.germanCards),
    fsp_tests: nonNegInt(rec.fspTests),
    tasks_done: nonNegInt(rec.tasks),
    accuracy: (rec.accuracy !== null && rec.accuracy !== undefined && rec.accuracy !== '' && Number.isFinite(Number(rec.accuracy)) && Number(rec.accuracy) >= 0)
      ? nonNegInt(rec.accuracy)
      : (q ? Math.round((c / q) * 100) : 0),
    level: Number.isInteger(rec.level) && rec.level >= 1 ? rec.level : lvl.level,
    title: typeof rec.title === 'string' && rec.title ? rec.title : lvl.title,
    tier: typeof rec.tier === 'string' && rec.tier ? rec.tier : lvl.tier,
    premium_until: pUntil,
    mock_until: mUntil,
    premium_lifetime: (rec.premiumLifetime === true || (rec.premium === true && pUntil === 0)) ? 1 : 0,
    intro_seen: rec.introSeen ? 1 : 0,
    source,
    last_sync_source: 'import',
    last_seen: lastSeen,
    created_at: createdAt,
  };
}

// Колонки, которые передаём при вставке одной строки (original_sha256 дописывается отдельно).
const BASE_COLS = [
  'id', 'name', 'data_json', 'original_json', 'xp_epoch', 'xp_base', 'progress_xp', 'xp',
  'questions', 'correct', 'tests', 'accuracy', 'level', 'title', 'tier',
  'premium_until', 'mock_until', 'premium_lifetime', 'intro_seen', 'source', 'last_sync_source',
  'last_seen', 'created_at',
];



export async function buildInsertStmtAsync(rowObj, nowIso, { updateOnConflict = false } = {}) {
  const sha = await sha256Hex(rowObj.original_json);
  const full = {
    ...rowObj,
    original_sha256: sha,
    claimed_at: null,
    revision: 1,
    updated_at: nowIso,
  };
  const cols = [
    'id', 'name', 'data_json', 'original_json', 'original_sha256', 'revision', 'claimed_at', 'xp_epoch',
    'xp_base', 'progress_xp', 'xp', 'questions', 'correct', 'tests', 'german_cards', 'fsp_tests', 'tasks_done',
    'accuracy', 'level', 'title', 'tier',
    'premium_until', 'mock_until', 'premium_lifetime', 'intro_seen', 'source', 'last_sync_source',
    'last_seen', 'created_at', 'updated_at',
  ];
  const sqlHead = `INSERT INTO mlp_profiles (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
  const params = cols.map((c) => full[c]);
  if (!updateOnConflict) return { sql: `${sqlHead} ON CONFLICT(id) DO NOTHING`, params };

  // Восстановление: возвращаем поля снимка, но сохраняем уже привязанный claimed_at, пароли/токены и служебную историю входа.
  // xp_epoch у существующей строки НЕ сдвигаем вперёд (иначе офлайн-события прогресса, сделанные между снимком и restore,
  // будут отвергнуты как «до epoch»!). Повторное начисление уже учтённых событий всё равно исключено PK (profile_id, event_id).
  const setCols = [
    'name', 'data_json', 'original_json', 'original_sha256', 'xp_base', 'progress_xp', 'xp',
    'questions', 'correct', 'tests', 'german_cards', 'fsp_tests', 'tasks_done',
    'accuracy', 'level', 'title', 'tier', 'premium_until', 'mock_until',
    'premium_lifetime', 'intro_seen', 'last_seen', 'updated_at',
  ];
  const upd = setCols.map((c) => `${c} = excluded.${c}`).join(', ');
  return { sql: `${sqlHead} ON CONFLICT(id) DO UPDATE SET ${upd}`, params };
}

export async function saveSnapshotArchive(execOne, snapshot) {
  await execOne({
    sql: `INSERT INTO mlp_snapshots (snapshot_id, source_url, sha256, byte_size, profile_count, registry_json, created_at, note)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(snapshot_id) DO NOTHING`,
    params: [
      snapshot.snapshotId,
      snapshot.sourceUrl || DEFAULT_TEXTDB_URL,
      snapshot.sha256,
      snapshot.byteSize ?? new TextEncoder().encode(snapshot.rawText).length,
      snapshot.profileCount ?? Object.keys(snapshot.data).length,
      snapshot.rawText,
      snapshot.fetchedAt || new Date().toISOString(),
      snapshot.note || 'pre-cutover fresh TextDB snapshot',
    ],
  });
}

// Импортирует каждую запись отдельной строкой и отдельным INSERT'ом (ON CONFLICT DO NOTHING -> существующее в D1 не затирается).
// runStatements: async (stmtsArray) => void — исполнитель групп (в D1 Worker батчами по <=25 команд, в скриптах через D1 REST).
export async function importFreshSnapshot({
  execOne,
  runStatements,
  snapshot,
  saveArchive = true,
}) {
  if (saveArchive) await saveSnapshotArchive(execOne, snapshot);
  const nowIso = new Date().toISOString();
  const ids = Object.keys(snapshot.data).sort();
  const insertStmts = [];
  const syncStmts = [];
  for (const id of ids) {
    const rec = snapshot.data[id];
    if (!recIsUsable(id, rec)) throw new Error(`Invalid profile record for key ${id}`);
    const row = buildRowObject(id, rec, { xpEpoch: snapshot.fetchedAt, source: 'legacy' });
    insertStmts.push(await buildInsertStmtAsync(row, nowIso, { updateOnConflict: false }));
    syncStmts.push({
      sql: `INSERT INTO mlp_legacy_sync (profile_id, last_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(profile_id) DO NOTHING`,
      params: [id, stableStringify(rec), nowIso],
    });
  }
  await runStatements(insertStmts);
  await runStatements(syncStmts);
  return { attempted: insertStmts.length, snapshotId: snapshot.snapshotId };
}

// Полная проверка количества и содержимого: каждая запись из снимка есть в D1, её original_json побайтово соответствует rec и sha256 верен.
export async function verifyImportedSnapshot({ execQuery, snapshot }) {
  const data = snapshot.data;
  const ids = Object.keys(data).sort();
  const res = await execQuery({ sql: 'SELECT id, original_json, original_sha256 FROM mlp_profiles' });
  const rows = (res && res.results) ? res.results : (Array.isArray(res) ? res : []);
  const byId = new Map(rows.map((r) => [r.id, r]));
  const missing = [];
  const mismatches = [];
  let verified = 0;
  for (const id of ids) {
    const row = byId.get(id);
    if (!row || row.original_json == null) { missing.push(id); continue; }
    const expectedStr = stableStringify(canonicalize(data[id]));
    if (stableStringify(JSON.parse(row.original_json)) !== expectedStr) {
      mismatches.push({ id, reason: 'content_differs_from_snapshot' });
      continue;
    }
    const sha = await sha256Hex(row.original_json);
    if (sha !== row.original_sha256) { mismatches.push({ id, reason: 'sha256_mismatch' }); continue; }
    verified++;
  }
  return {
    ok: missing.length === 0 && mismatches.length === 0,
    expectedFromSnapshot: ids.length,
    totalRowsInMlpProfiles: rows.length,
    presentVerifiedCount: verified,
    missingCount: missing.length,
    mismatchCount: mismatches.length,
    missingSample: missing.slice(0, 10),
    mismatchSample: mismatches.slice(0, 10),
  };
}

// Восстановление из бэкапа (rawText из mlp_snapshots.registry_json или локального файла snapshot.json).
// Восстанавливает содержимое профилей на момент снимка. Токены входа/привязки сохраняются, чужие новые профили НЕ удаляются.
export async function restoreFromSnapshot({ runStatements, rawSnapshotJson, importedAt = null, xpEpoch = null }) {
  const data = typeof rawSnapshotJson === 'string' ? JSON.parse(rawSnapshotJson) : rawSnapshotJson;
  if (!isPlainObject(data)) throw new Error('Snapshot JSON must be an object');
  const nowIso = new Date().toISOString();
  // Для восстанавливаемых (в т.ч. ранее удалённых, где события удалились по FK CASCADE) строк xp_epoch = момент снимка,
  // чтобы не принять повторно историю до снимка и НЕ отсеять свежие события между снимком и восстановлением.
  const epochToUse = xpEpoch || importedAt || nowIso;
  const stmts = [];
  for (const id of Object.keys(data)) {
    if (!recIsUsable(id, data[id])) continue;
    const row = buildRowObject(id, data[id], { xpEpoch: epochToUse, source: 'legacy' });
    stmts.push(await buildInsertStmtAsync(row, nowIso, { updateOnConflict: true }));
  }
  await runStatements(stmts);
  return { restored: stmts.length };
}
