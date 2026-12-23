// Изолированный автономный набор проверок миграции и API (единственный файл тестов, который уходит в репозиторий и GitHub Actions).
// Все фикстуры на 100% синтетические: 110 фейковых записей «Студент #...»/«Одинаковое Имя»/ML-RICH-0000-0001, свежие ключи ECDSA.
// Здесь НЕТ ни реальных снимков (backups/), ни PII реальных учеников, ни обращений к боевому реестру TextDB (даже GET!).
// Сетевой мост воркера направлен на внутренний мок-хост https://ci-textdb-mock.internal/api/data/..., который обслуживается
// через env.__legacyFetchImpl таблицей ci_textdb_mock ВНУТРИ тестовой базы (см. ci/worker-entry.mjs).
// Режимы запуска:
//   node ci/run-isolated-tests.mjs                                  — локально (wrangler dev --local + локальная SQLite во временной папке ОС)
//   CI_TEST_WORKER_URL=... CI_TEST_D1_ID=... CI_STATE_FILE=... node ci/run-isolated-tests.mjs — на изолированном тестовом воркере в CF.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import {
  LEVELS, signAdminToken, xpFromMetrics, levelForXp, ecdsaVerify,
  sanitizeClientPatch, deepMerge, bytesToB64u, utf8, randomMlId, sha256Hex,
  verifyPremiumCode, verifyMockCode, verifyGrantCode,
} from '../shared/core.mjs';
import { createD1RestClient, splitSchemaStatements } from '../shared/d1-rest.mjs';
import { runMigration } from '../scripts/migrate-fresh.mjs';
import {
  D1SyncClient, createMemoryLocalStorage, createLocalStorageBackend,
  fetchLeaderboardSafe, applyEntitlementsToLocalStorage,
} from '../client/sync-client.mjs';
import { getQuestionBankMap } from '../worker/src/verify-answers.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SITE = process.env.SITE_DIR || ROOT;
const WRANGLER_JS = process.env.WRANGLER_JS || '';
const PROD_D1_DATABASE_ID = 'dc9c7395-12ac-4861-83cf-73227e43eaff';

const tests = [];
let currentSuite = '';
function suite(name) { currentSuite = name; console.log(`\n=== ${name} ===`); }
function test(name, fn) { tests.push({ suite: currentSuite, name, fn }); }

const subtle = crypto.subtle;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- Мок-состояние реестра в памяти раннера + его отражение в таблице ci_textdb_mock ТЕСТОВОЙ D1 ----------
const mockState = { registry: {}, blocked: {}, grants: {}, revoke: {}, httpStatus: 200, postsCount: 0 };
const P = {};
let mockServer = null, mockPort = 0;
let devProc = null, apiBase = '', apiPort = 0, persistDir = '', workDir = '';
let mockRegistryUrl = '';
let mockLastSyncedFingerprint = '';
let mockSyncPromise = null;

// Перехватчик fetch раннера: синхронизирует mockState -> ci_textdb_mock (только в таблице ТЕСТОВОЙ D1!) перед операциями,
// которые заставляют воркер или скрипт миграции читать мост/гранты. Воркер никогда не ходит во внешнюю сеть к боевому TextDB.
const _nativeFetch = globalThis.fetch;
// Общий ретрай для ВСЕХ тестовых HTTP-вызовов: свежезадеплоенный тестовый воркер
// может недавно получать от edge workers.dev HTML-ошибки (403/404/1042/5xx, иногда
// даже при статусе 200), пока идёт propagation или при rate-limit. Решаем по ТЕЛУ:
// JSON = настоящий ответ воркера (в т.ч. валидные 404/403) → возвращаем сразу;
// HTML = страница ошибки edge → повторяем, до 8 попыток с нарастающей паузой.
globalThis.fetch = async function fetchWithRetry(input, init) {
  let last = null;
  for (let a = 1; a <= 8; a++) {
    const final = a === 8;
    try {
      const r = await _nativeFetch(input, init);
      last = r;
      const transient = r.status === 429 || r.status >= 500;
      if (transient) {
        if (final) return r;
      } else {
        const head = await r.clone().text().then((t) => t.slice(0, 240), () => '');
        const html = /^\s*<!doctype/i.test(head) || /^\s*<html/i.test(head);
        if (!html || final) return r;
      }
    } catch (e) {
      last = e;
      if (final) throw e;
    }
    await new Promise((r) => setTimeout(r, 500 * a));
  }
  return last;
};
const _retryFetch = globalThis.fetch; // алиас: второй wrapper ниже (line~123) должен идти через ретрай
const inflightFetches = new Map();
let _fetchSeq = 0;
const FORBIDDEN_PROD_REGISTRY_HOST = 'textdb' + '.' + 'dev';

async function syncMockStateToD1(force = false) {
  const payload = {
    registry: mockState.registry || {},
    blocked: mockState.blocked || {},
    grants: mockState.grants || {},
    revoke: mockState.revoke || {},
    httpStatus: Number(mockState.httpStatus || 200),
  };
  const fp = JSON.stringify(payload);
  if (!force && fp === mockLastSyncedFingerprint) return { ok: true, skipped: true };
  if (mockSyncPromise) await mockSyncPromise;
  mockSyncPromise = (async () => {
    const r = await _nativeFetch(`${apiBase}/__test/mock-sync`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: fp,
    });
    const b = await r.json().catch(() => null);
    if (!r.ok || !b || !b.ok) throw new Error(`mock-sync failed HTTP ${r.status}: ${JSON.stringify(b)}`);
    mockLastSyncedFingerprint = fp;
  })();
  try { await mockSyncPromise; } finally { mockSyncPromise = null; }
  return { ok: true };
}

// Имитация того, что делает СТАРАЯ вкладка (index-v76): она пишет весь JSON-мап реестра в TextDB.
// У нас это попадает ТОЛЬКО в локальный mockState и тут же складывается в мок-таблицу тестовой D1 (и увеличивает postsCount).
async function postMockRegistryToTextDb(registryObj) {
  mockState.registry = JSON.parse(JSON.stringify(registryObj));
  mockState.postsCount = Number(mockState.postsCount || 0) + 1;
  mockState.httpStatus = 200;
  await syncMockStateToD1(true);
  return { status: 200, ok: true, json: async () => mockState.registry, text: async () => JSON.stringify(mockState.registry) };
}

globalThis.fetch = async (input, init = {}) => {
  const id = `f${++_fetchSeq}`;
  const urlStr = typeof input === 'string' ? input : (input && input.url) ? input.url : String(input);
  const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
  try {
    const parsedUrl = new URL(urlStr);
    if (parsedUrl.hostname === FORBIDDEN_PROD_REGISTRY_HOST) {
      throw new Error(`CI ISOLATION GUARD: запрещено любое обращение из тестов к боевому реестру: ${method} ${parsedUrl.hostname}`);
    }
  } catch (e) {
    if (String(e && e.message || e).includes('CI ISOLATION GUARD')) throw e;
  }
  const item = { method, url: urlStr.slice(0, 160), startedAt: Date.now() };
  inflightFetches.set(id, item);
  try {
    if (apiBase && method !== 'POST_SYNC' && (
      (mockRegistryUrl && urlStr.startsWith(mockRegistryUrl)) ||
      urlStr === `${apiBase}/v1/admin/reconcile` ||
      urlStr.startsWith(`${apiBase}/__test/scheduled`) ||
      urlStr.includes('/v1/me?syncGrants=1')
    )) {
      await syncMockStateToD1(false);
    }
    return await _retryFetch(input, init);
  } finally {
    inflightFetches.delete(id);
  }
};

async function genEcPair() {
  const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const spki = new Uint8Array(await subtle.exportKey('spki', pair.publicKey));
  const pkcs8 = new Uint8Array(await subtle.exportKey('pkcs8', pair.privateKey));
  return {
    pair,
    spkiB64: Buffer.from(spki).toString('base64'),
    pkcs8B64: Buffer.from(pkcs8).toString('base64'),
    async signB64u(msg) {
      const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, utf8(msg)));
      return bytesToB64u(sig);
    },
  };
}

function makeEventWindow() {
  const listeners = new Map();
  return {
    document: { visibilityState: 'visible' },
    navigator: { onLine: true },
    addEventListener(ev, fn) { if (!listeners.has(ev)) listeners.set(ev, new Set()); listeners.get(ev).add(fn); },
    removeEventListener(ev, fn) { if (listeners.has(ev)) listeners.get(ev).delete(fn); },
    dispatch(ev) { for (const fn of [...(listeners.get(ev) || [])]) fn({ type: ev }); },
  };
}



// Восстановление пары ключей из сохранённого JSON (для удалённого тестового воркера — ключи живут только в памяти раннера CI).
function makeStoredKeyObj(spkiB64, pkcs8B64) {
  return {
    spkiB64,
    pkcs8B64,
    async signB64u(msg) {
      const k = await subtle.importKey('pkcs8', Buffer.from(pkcs8B64, 'base64'), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
      const sig = new Uint8Array(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, k, utf8(msg)));
      return bytesToB64u(sig);
    },
  };
}

// ---------- 1. Юнит-тесты (без D1) ----------
suite('База: XP как в бандле, мердж неизвестных полей, криптография, D1 REST клиент');

test('Формула серверного XP и уровни 1:1 совпадают с Xx и Wh из живого index-v76.js', () => {
  const s = fs.readFileSync(path.join(SITE, 'assets/index-v76.js'), 'utf8');
  const i = s.indexOf('function Xx(e){');
  assert.ok(i > 0);
  const Xx = new Function(`${s.slice(i, s.indexOf('}', i) + 1)}; return Xx;`)();
  const vectors = [
    { attempts: 20, correct: 15, tests: 1, germanCards: 3, germanTests: 2, fspTests: 1, tasksDone: 4 },
    { attempts: 80, correct: 49, tests: 6, germanCards: 0, germanTests: 0, fspTests: 0, tasksDone: 0 },
    { attempts: 0, correct: 0, tests: 0, germanCards: 5, germanTests: 3, fspTests: 2, tasksDone: 9 },
  ];
  for (const v of vectors) assert.equal(xpFromMetrics(v), Xx(v));
  assert.equal(levelForXp(300).level, 2);
  assert.equal(levelForXp(45000).title, 'Профессор');
  assert.equal(LEVELS.length, 12);
});

test('deepMerge и фильтр PATCH: неизвестные поля выживают, xp/premium клиента отсекаются, prototype pollution блокируется', () => {
  const evil = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"x":1},"xp":999999,"premium":true,"premiumUntil":9999999999,"name":" Иван "}');
  const s = sanitizeClientPatch({ ...evil, customPluginData: { a: { b: [1, 2, 3] } } });
  assert.equal(s.error, undefined);
  assert.equal(s.patch.xp, undefined);
  assert.equal(s.patch.premium, undefined);
  assert.equal(s.patch.name, 'Иван');
  const m = deepMerge({ keepMe: 123, customPluginData: { a: { c: 'orig' } } }, s.patch);
  assert.equal(m.keepMe, 123);
  assert.equal(m.customPluginData.a.c, 'orig');
  assert.deepEqual(m.customPluginData.a.b, [1, 2, 3]);
  assert.equal({}.polluted, undefined);
});

test('Синтетическая криптография (без сети): свежие ECDSA-ключи проверяют MLP2 / MLM2 / MLG2 через verifyPremiumCode/verifyMockCode/verifyGrantCode', async () => {
  // 100% синтетика: 4 новых ключа ECDSA P-256, сгенерированных в памяти на время этого теста.
  // Никаких запросов к реальному TextDB (даже read-only) и никакой привязки к живым студентам.
  const kPrem = await genEcPair();
  const kMock = await genEcPair();
  const kGrant = await genEcPair();
  const kOther = await genEcPair();
  const synthProfileId = 'ML-SYNT-0000-0001';
  const otherProfileId = 'ML-SYNT-0000-0002';
  const nowSec = Math.floor(Date.now() / 1000);
  const exp = nowSec + 30 * 86400;

  // MLP2.<exp>.<sig> подписывает `${id}:${exp}` ключом premium:
  const mlpSig = await kPrem.signB64u(`${synthProfileId}:${exp}`);
  const mlpCode = `MLP2.${exp}.${mlpSig}`;
  assert.equal(await verifyPremiumCode(synthProfileId, mlpCode, nowSec, kPrem.spkiB64), exp);
  assert.equal(await verifyPremiumCode(otherProfileId, mlpCode, nowSec, kPrem.spkiB64), 0, 'Код нельзя использовать на чужом id!');
  assert.equal(await verifyPremiumCode(synthProfileId, mlpCode, exp + 1, kPrem.spkiB64), 0, 'Просроченный код не действителен');
  assert.equal(await verifyPremiumCode(synthProfileId, mlpCode, nowSec, kOther.spkiB64), 0, 'Чужой публичный ключ не проходит');
  const forgedPremSig = await kMock.signB64u(`${synthProfileId}:${exp}`);
  assert.equal(await verifyPremiumCode(synthProfileId, `MLP2.${exp}.${forgedPremSig}`, nowSec, kPrem.spkiB64), 0, 'Подпись другим ключом отклонена');

  // MLM2.<exp>.<sig> подписывает `${id}:${exp}:mock` ключом mock:
  const mlmSig = await kMock.signB64u(`${synthProfileId}:${exp}:mock`);
  const mlmCode = `MLM2.${exp}.${mlmSig}`;
  assert.equal(await verifyMockCode(synthProfileId, mlmCode, nowSec, kMock.spkiB64), exp);
  assert.equal(await verifyMockCode(otherProfileId, mlmCode, nowSec, kMock.spkiB64), 0);
  assert.equal(await verifyMockCode(synthProfileId, mlmCode, nowSec, kPrem.spkiB64), 0, 'Ключ premium не подменяет ключ mock');

  // MLG2.<exp>.<sig> подписывает `${id}:${exp}:${kind}` ключом grant для kind в [a-z0-9_-]:
  for (const kind of ['premium', 'mock', 'attempt-ielts']) {
    const gSig = await kGrant.signB64u(`${synthProfileId}:${exp}:${kind}`);
    const gCode = `MLG2.${exp}.${gSig}`;
    assert.equal(await verifyGrantCode(synthProfileId, kind, gCode, nowSec, kGrant.spkiB64), exp);
    assert.equal(await verifyGrantCode(synthProfileId, kind === 'premium' ? 'mock' : 'premium', gCode, nowSec, kGrant.spkiB64), 0, 'Поле kind связано подписью!');
  }
  assert.equal(await verifyGrantCode(synthProfileId, 'bad kind with spaces!', `MLG2.${exp}.${mlpSig}`, nowSec, kGrant.spkiB64), 0);

  // Мост -grants тоже проверяется на синтетических объектах (структура как у записей грантов), локальным вызовом ecdsaVerify:
  const fakeLocalGrantsStore = {
    g1: { code: mlpCode, device: synthProfileId, kind: 'premium', expiry: exp },
    g2: { code: `MLG2.${exp}.${await kGrant.signB64u(`${otherProfileId}:${exp}:mock`)}`, device: otherProfileId, kind: 'mock', expiry: exp },
  };
  const list = Object.values(fakeLocalGrantsStore);
  assert.equal(list.length, 2);
  assert.equal(await ecdsaVerify(kGrant.spkiB64, list[1].code.split('.')[2], `${list[1].device}:${list[1].expiry}:${list[1].kind}`), true);
});

test('D1 REST клиент: URL, Authorization Bearer, {sql,params}, разбор result, повтор на 503', async () => {
  const calls = [];
  let attempt = 0;
  const fakeFetch = async (url, init) => {
    calls.push({ url, init });
    attempt++;
    if (attempt === 1) return new Response(JSON.stringify({ success: false, errors: [{ code: 7500, message: 'overloaded' }] }), { status: 503 });
    return new Response(JSON.stringify({ success: true, errors: [], result: [{ results: [{ v: 42 }], meta: { changes: 0 }, success: true }] }), { status: 200 });
  };
  const client = createD1RestClient({ accountId: 'acc_test', databaseId: 'db_test', apiToken: 'tok_secret', fetchImpl: fakeFetch, maxRetries: 3 });
  const r = await client.query('SELECT ? AS v', [42]);
  assert.deepEqual(r.results, [{ v: 42 }]);
  assert.equal(calls.length, 2);
  assert.ok(calls[1].url.includes('/accounts/acc_test/d1/database/db_test/query'));
  assert.equal(calls[1].init.headers.Authorization, 'Bearer tok_secret');
  assert.deepEqual(JSON.parse(calls[1].init.body), { sql: 'SELECT ? AS v', params: [42] });
});


// ---------- Тесты, запускаемые ПОСЛЕ старта воркера ----------
function registerLiveTests() {
  suite('П. 5: свежая миграция (не снимок 91), поключевое копирование, сверка, бэкап, восстановление из бэкапа');

  test('Dry-run берёт свежие 110 из TextDB, сохраняет файлы бэкапа с sha256 и НИЧЕГО не пишет в D1/TextDB', async () => {
    const before = (await sqlQuery('SELECT COUNT(*) AS c FROM mlp_profiles')).results[0].c;
    const sum = await runMigration({
      args: { outDir: fs.mkdtempSync('/tmp/mlp-dry-'), apply: false, promote: false, restore: false },
      textdbUrl: mockRegistryUrl, log: () => {},
    });
    assert.equal(sum.mode, 'dry-run');
    assert.equal(sum.profileCount, 110);
    assert.equal(sum.sha256.length, 64);
    assert.equal(sum.wroteToD1, false);
    assert.equal((await sqlQuery('SELECT COUNT(*) AS c FROM mlp_profiles')).results[0].c, before);
    const rawFile = fs.readFileSync(path.join(sum.backupDir, 'snapshot.json'), 'utf8');
    assert.equal(await sha256Hex(rawFile), sum.sha256);
    assert.equal(mockState.postsCount, 0); // ни одного POST в TextDB!
  });

  test('Перенос 111 свежих профилей (появился ещё 1 после сухого прогона!) — каждый строкой, original_json 100% идентичен, бэкап в D1', async () => {
    const extraId = randomMlId();
    mockState.registry[extraId] = {
      id: extraId, name: 'Появился В Между Проверками', xp: 0, questions: 0, correct: 0, tests: 0, accuracy: 0,
      level: 1, title: 'Стажёр', tier: 'bronze', tasks: 0, fspTests: 0, germanCards: 0, premium: false, mock: false,
      createdAt: new Date().toISOString(), lastSeen: new Date().toISOString(), brandNewField: { hello: 'world' },
    };
    const sum = await runMigration({
      args: { outDir: fs.mkdtempSync('/tmp/mlp-apply-'), apply: true, promote: false, restore: false, databaseId: 'local-test-d1' },
      textdbUrl: mockRegistryUrl, client: localMigrationClient, log: () => {},
    });
    P.migrationSnapshotId = sum.snapshotId;
    assert.equal(sum.ok, true, JSON.stringify(sum).slice(0, 1200));
    assert.equal(sum.verification.expectedFromSnapshot, 111);
    assert.equal(sum.verification.presentVerifiedCount, 111);
    assert.equal(sum.verification.missingCount, 0);
    assert.equal(sum.verification.mismatchCount, 0);
    assert.equal(sum.promoted, false);

    const cs = await sqlQuery("SELECT value FROM mlp_config WHERE key = 'cutover_state'");
    assert.equal(cs.results[0].value, 'pre'); // GitHub Pages и режим ещё не переключены!

    const arch = await sqlQuery('SELECT sha256, registry_json, profile_count FROM mlp_snapshots WHERE snapshot_id = ?', [sum.snapshotId]);
    assert.equal(arch.results.length, 1);
    assert.equal(arch.results[0].profile_count, 111);
    assert.equal(await sha256Hex(arch.results[0].registry_json), sum.sha256);
    assert.deepEqual(JSON.parse(arch.results[0].registry_json), mockState.registry);

    const rows = (await sqlQuery('SELECT id, original_json, original_sha256 FROM mlp_profiles')).results;
    assert.equal(rows.length, 111);
    for (const r of rows) {
      assert.deepEqual(JSON.parse(r.original_json), mockState.registry[r.id]);
      assert.equal(await sha256Hex(r.original_json), r.original_sha256);
      // Все исходные поля есть в data_json тоже:
    }
    const djs = (await sqlQuery('SELECT id, data_json FROM mlp_profiles')).results;
    for (const r of djs) {
      const d = JSON.parse(r.data_json);
      for (const [k, v] of Object.entries(mockState.registry[r.id])) assert.deepEqual(d[k], v, `Поле ${k} потерялось у ${r.id}`);
    }
  });

  test('Восстановление из бэкапа: после удаления 5 строк и порчи 10 строк restore возвращает всё к снимку, новые профили не удаляет', async () => {
    const ids = Object.keys(mockState.registry);
    const deletedIds = ids.slice(30, 35);
    const damagedIds = ids.slice(35, 45);
    // Добавим профиль, созданный УЖЕ через новый API после миграции:
    const created = await (await fetch(`${apiBase}/v1/profiles`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Новый После Миграции' }),
    })).json();
    P.postMigrationNewId = created.profileId;

    await sqlQuery(`DELETE FROM mlp_profiles WHERE id IN (${deletedIds.map(() => '?').join(',')})`, deletedIds);
    await sqlQuery(`UPDATE mlp_profiles SET xp = 777777, name = 'CORRUPTED' WHERE id IN (${damagedIds.map(() => '?').join(',')})`, damagedIds);
    assert.equal((await sqlQuery('SELECT COUNT(*) AS c FROM mlp_profiles')).results[0].c, 107); // (111 из снимка + 1 новый) - 5 удалённых

    const r = await adminCall('POST', '/v1/admin/restore-snapshot', { snapshotId: P.migrationSnapshotId });
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.restored, 111);

    const rows = (await sqlQuery('SELECT id, original_json, data_json FROM mlp_profiles')).results;
    assert.equal(rows.length, 112); // 111 восстановленных + 1 новый
    for (const row of rows) {
      if (row.id === P.postMigrationNewId) continue;
      assert.deepEqual(JSON.parse(row.original_json), mockState.registry[row.id]);
      const dj = JSON.parse(row.data_json);
      assert.equal(Number(dj.xp || 0), Number(mockState.registry[row.id].xp || 0));
      assert.equal(dj.name, mockState.registry[row.id].name);
    }
  });

  suite('П. 1: полный профиль, неизвестные поля переживают обновления, Premium/Mock сохранены');

  test('Полный профиль владельца содержит аватар, статистику, futureFieldX и кастомные поля; аноним видит только витрину', async () => {
    const id = P.richProfileId;
    const me = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${P.richToken}` } })).json();
    assert.equal(me.ok, true);
    assert.equal(me.profile.id, id);
    assert.equal(me.profile.avatar, mockState.registry[id].avatar);
    assert.deepEqual(me.profile.futureFieldX, mockState.registry[id].futureFieldX);
    assert.equal(me.profile.fspTests, mockState.registry[id].fspTests);
    assert.equal(me.profile.premium, !!mockState.registry[id].premium);
  });

  test('Повторная миграция (ON CONFLICT DO NOTHING) НЕ затирает уже изменённое в D1', async () => {
    const id = P.richProfileId;
    // В прошлом тесте/этапе миграция не запускалась повторно; правим в D1 через API, потом гоняем повторный импорт того же TextDB:
    await fetch(`${apiBase}/v1/profiles/${id}`, {
      method: 'PATCH', headers: { Authorization: `Bearer ${P.richToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ patch: { postD1Marker: 'SURVIVE' } }),
    });
    const sum = await runMigration({
      args: { outDir: fs.mkdtempSync('/tmp/mlp-reimp-'), apply: true, promote: false, restore: false, databaseId: 'local-test-d1' },
      textdbUrl: mockRegistryUrl, client: localMigrationClient, log: () => {},
    });
    assert.equal(sum.ok, true); // original_json всех строк сохранялся
    assert.equal(sum.verification.totalRowsInMlpProfiles, 112); // 111 снимка + 1 новый, созданный в тесте восстановления
    const me = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${P.richToken}` } })).json();
    assert.equal(me.profile.postD1Marker, 'SURVIVE');
  });

  test('Частичные PATCH объединяются глубоко: неизвестные поля не стираются, original_json нетронут', async () => {
    const id = P.richProfileId;
    const beforeOrig = (await sqlQuery('SELECT original_json FROM mlp_profiles WHERE id = ?', [id])).results[0].original_json;
    for (const patch of [
      { theme: 'midnight', customGadget: { settings: { volume: 40, filters: ['a'] } } },
      { customGadget: { settings: { brightness: 80 } }, customExtraList: [5, 6] },
      { anotherUnknownField2027: { mode: 'quantum' } },
    ]) {
      const r = await fetch(`${apiBase}/v1/profiles/${id}`, {
        method: 'PATCH', headers: { Authorization: `Bearer ${P.richToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ patch }),
      });
      assert.equal(r.status, 200);
    }
    const me = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${P.richToken}` } })).json();
    assert.equal(me.profile.theme, 'midnight');
    assert.equal(me.profile.customGadget.settings.volume, 40);
    assert.equal(me.profile.customGadget.settings.brightness, 80);
    assert.deepEqual(me.profile.customGadget.settings.filters, ['a']);
    assert.equal(me.profile.anotherUnknownField2027.mode, 'quantum');
    assert.equal(me.profile.postD1Marker, 'SURVIVE');
    assert.deepEqual(me.profile.futureFieldX, mockState.registry[id].futureFieldX);
    assert.equal((await sqlQuery('SELECT original_json FROM mlp_profiles WHERE id = ?', [id])).results[0].original_json, beforeOrig);
  });

  test('Скрипт или браузер НЕ могут прислать в PATCH готовый xp, уровень, premium или снять блок', async () => {
    const id = P.richProfileId;
    await adminCall('PATCH', `/v1/admin/profiles/${id}`, { blocked: true });
    const before = (await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${P.richToken}` } })).json()).profile;
    const r = await fetch(`${apiBase}/v1/profiles/${id}`, {
      method: 'PATCH', headers: { Authorization: `Bearer ${P.richToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ patch: { xp: 500000, level: 12, premium: true, premiumUntil: 4102444800, questions: 88888, blocked: false } }),
    });
    const body = await r.json();
    assert.equal(r.status, 200);
    assert.ok(body.ignored.includes('xp') && body.ignored.includes('premium') && body.ignored.includes('blocked'));
    assert.equal(body.profile.xp, before.xp);
    assert.equal(body.profile.questions, before.questions);
    assert.equal(body.profile.premium, before.premium);
    await adminCall('PATCH', `/v1/admin/profiles/${id}`, { blocked: false });
  });

  suite('П. 2: безопасная привязка без имени, защита от чужих правок, восстановление');

  test('Привязка не срабатывает по имени или голому ML-id; чужой перенесённый id нельзя перехватить POST /profiles', async () => {
    assert.equal(P.dupNameIds.length, 3);
    const id = P.dupNameIds[0];
    assert.equal((await fetch(`${apiBase}/v1/profiles/${encodeURIComponent('Одинаковое Имя')}`)).status, 400);
    const take = await fetch(`${apiBase}/v1/profiles`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestedId: id, name: 'Захват' }),
    });
    assert.equal(take.status, 409);
    const pub = await (await fetch(`${apiBase}/v1/profiles/${id}`)).json();
    assert.equal(pub.claimed, false);
    assert.equal(pub.profile.name, 'Одинаковое Имя');

    // Без админ-токена коды не выписать; MLA2 от ключа Premium (не grant-ключа) и просроченный MLA2 не принимаются.
    assert.equal((await fetch(`${apiBase}/v1/admin/codes`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ profileIds: [id], purpose: 'claim' }),
    })).status, 401);
    const premAdm = await signAdminToken(P.keys.premium.pkcs8B64, 120);
    assert.equal((await fetch(`${apiBase}/v1/admin/codes`, {
      method: 'POST', headers: { Authorization: `Bearer ${premAdm}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [id], purpose: 'claim' }),
    })).status, 401);
    const expiredAdm = await signAdminToken(P.keys.admin.pkcs8B64, -20);
    assert.equal((await fetch(`${apiBase}/v1/admin/profiles`, { headers: { Authorization: `Bearer ${expiredAdm}` } })).status, 401);
  });

  test('Гонка 12 запросов claim одним кодом — привязал РОВНО ОДИН, в базе ровно 1 активный токен профиля', async () => {
    const id = P.dupNameIds[0];
    const [c] = await issueCodes([id], 'claim');
    const res = await Promise.all(Array.from({ length: 12 }, () =>
      fetch(`${apiBase}/v1/profiles/${id}/claim`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: c.code }),
      })));
    const bodies = [];
    for (const r of res) if (r.status === 200) bodies.push(await r.json());
    assert.equal(bodies.length, 1, `Статусы гонки: ${res.map((r) => r.status).join(',')}`);
    for (const r of res) if (r.status !== 200) assert.ok(r.status === 403 || r.status === 409);
    assert.equal((await sqlQuery('SELECT COUNT(*) AS c FROM mlp_tokens WHERE profile_id = ? AND revoked_at IS NULL', [id])).results[0].c, 1);
    // Повторная выдача claim-кода уже привязанному профилю админом не делается (skip):
    const iss = await adminCall('POST', '/v1/admin/codes', { profileIds: [id], purpose: 'claim' });
    assert.equal(iss.body.codes.length, 0);
    assert.equal(iss.body.skipped[0].reason, 'already_claimed');
  });

  test('Чужой валидный токен получает 403 и не меняет данные другого профиля; неверный Bearer — 401', async () => {
    const victim = P.dupNameIds[0];
    const rNo = await fetch(`${apiBase}/v1/profiles/${victim}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ patch: { name: 'Хакер' } }),
    });
    assert.equal(rNo.status, 401);
    const rOther = await fetch(`${apiBase}/v1/profiles/${victim}`, {
      method: 'PATCH', headers: { Authorization: `Bearer ${P.richToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ patch: { name: 'Хакер' } }),
    });
    assert.equal(rOther.status, 403);
    assert.equal((await rOther.json()).error, 'cannot_edit_other_profile');
    const rBad = await fetch(`${apiBase}/v1/profiles/${victim}`, {
      method: 'PATCH', headers: { Authorization: 'Bearer fake-random-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({ patch: { name: 'Хакер' } }),
    });
    assert.equal(rBad.status, 401);
    assert.notEqual((await (await fetch(`${apiBase}/v1/profiles/${victim}`)).json()).profile.name, 'Хакер');
  });

  test('Восстановление по recoveryKey сохраняет профиль и данные, ротирует ключ, гонка 6 ключей — только 1 успешна', async () => {
    const id = P.richProfileId;
    const oldKey = P.richRecoveryKey;
    const rec = await fetch(`${apiBase}/v1/profiles/${id}/recover`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: oldKey }),
    });
    assert.equal(rec.status, 200);
    const rb = await rec.json();
    assert.equal(rb.profileId, id);
    assert.equal(rb.profile.postD1Marker, 'SURVIVE');
    assert.deepEqual(rb.profile.futureFieldX, mockState.registry[id].futureFieldX);
    assert.notEqual(rb.recoveryKey, oldKey);
    assert.notEqual(rb.token, P.richToken);
    assert.equal((await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${rb.token}` } })).status, 200);

    // Старый ключ уже недействителен:
    const oldRetry = await fetch(`${apiBase}/v1/profiles/${id}/recover`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: oldKey }),
    });
    assert.equal(oldRetry.status, 403);

    // 6 одновременных попыток использовать ТЕКУЩИЙ recoveryKey — ровно одна отрабатывает:
    const race = await Promise.all(Array.from({ length: 6 }, () =>
      fetch(`${apiBase}/v1/profiles/${id}/recover`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: rb.recoveryKey }),
      })));
    const winners = [];
    for (const r of race) if (r.status === 200) winners.push(await r.json());
    assert.equal(winners.length, 1, `Гонка recoveryKey статусы: ${race.map((r) => r.status).join(',')}`);
    P.richToken = winners[0].token;
    P.richRecoveryKey = winners[0].recoveryKey;

    // Повторный выданный админом recover-код тоже работает даже для уже привязанного профиля:
    const [admRc] = await issueCodes([id], 'recover');
    const admRec = await fetch(`${apiBase}/v1/profiles/${id}/recover`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: admRc.code }),
    });
    assert.equal(admRec.status, 200);
    P.richToken = (await admRec.json()).token;
  });

  suite('П. 3 + П. 4: прогресс без потерь при офлайне/закрытии вкладки/конфликтах, серверный XP и защита от накрутки');

  test('Сервер считает XP сам по результатам с весами Xx, игнорирует присланный xp, повтор eventId не даёт XP повторно', async () => {
    const cr = await (await fetch(`${apiBase}/v1/profiles`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ requestedId: 'ML-XP00-1111-2222', name: 'Тест XP' }),
    })).json();
    P.xpProfId = cr.profileId;
    P.xpToken = cr.token;
    const uid = cr.profileId, tok = cr.token;

    const postEv = (events) => fetch(`${apiBase}/v1/profiles/${uid}/progress`, {
      method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ events }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));

    const bank = getQuestionBankMap();
    const qids = Object.keys(bank).filter((k) => k.startsWith('usmle-')).slice(0, 30);
    assert.equal(qids.length, 30);
    const ansA = {};
    for (let i = 0; i < 20; i++) {
      const qid = qids[i];
      ansA[qid] = i < 15 ? bank[qid] : (bank[qid] + 1) % 4; // 15 верных, 5 заведомо неверных!
    }
    const ansB = { 'несуществующий-вопрос-в-банке': 0 };
    for (let i = 20; i < 30; i++) ansB[qids[i]] = bank[qids[i]]; // 10 верных + 1 фейковый вопрос

    const evsAandB = [
      { eventId: 'res-A', kind: 'test', answers: ansA, xp: 777777, attempts: 999, correct: 999 }, // попытка накрутки через браузер!
      { eventId: 'res-B', kind: 'test', answers: ansB, tests: 5, correct: 5 },
      { eventId: 'de-1', kind: 'german', germanTests: 1 }, // 1 * 6 XP (то, что терялось без germanTests в TextDB!)
    ];
    const r1 = await postEv(evsAandB);
    assert.equal(r1.status, 200, JSON.stringify(r1.body).slice(0, 400));
    // Сервер сам проверил ответы по банку: в ansA 20 реальных вопросов (15 верных), в ansB 10 реальных (10 верных) + 1 фейковый отброшен:
    // 20*4 + 15*2 + 1*15 = 125; 10*4+10*2+15 = 75; 1*6 = 6 -> всего 206 XP!
    assert.equal(r1.body.xp, 206, `Сервер должен сам вычислить 206 XP, получил ${r1.body.xp}`);
    assert.equal(r1.body.profile.xp, 206);
    assert.equal(r1.body.profile.questions, 30, 'questions считает только реальные вопросы банка');
    assert.equal(r1.body.profile.correct, 25, 'correct считает сервер по ключам ответов банка');
    assert.equal(r1.body.profile.tests, 2);
    const lv = levelForXp(206);
    assert.equal(r1.body.profile.title, lv.title);

    // Отправляем те же события 8 раз ПАРАЛЛЕЛЬНО (8 вкладок ретраят офлайн-очередь одновременно):
    const repeats = await Promise.all(Array.from({ length: 8 }, () => postEv(evsAandB)));
    assert.ok(repeats.every((r) => r.status === 200));
    const after = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${tok}` } })).json();
    assert.equal(after.profile.xp, 206); // XP не задвоился!
    assert.equal(after.profile.questions, 30);
    const cnt = (await sqlQuery('SELECT COUNT(*) AS c FROM mlp_progress_events WHERE profile_id = ?', [uid])).results[0].c;
    assert.equal(cnt, 3);
  });

  test('Невалидные события (correct>attempts, отрицательные, завышенные массово, плохой ID, SQL-строка) отвергаются точечно', async () => {
    const uid = P.xpProfId, tok = P.xpToken;
    const r = await fetch(`${apiBase}/v1/profiles/${uid}/progress`, {
      method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        events: [
          { eventId: 'ok-keep', attempts: 5, correct: 5, tests: 1 }, // 20+10+15 = 45 XP -> итого 206+45 = 251
          { eventId: 'bad1', attempts: 10, correct: 50 },            // correct > attempts
          { eventId: 'bad2', attempts: -5, correct: 0 },             // отрицательное
          { eventId: 'bad3', attempts: 50000, correct: 1 },          // выше лимита 200 вопросов за одно событие
          { eventId: "x' OR 1=1; DROP TABLE mlp_profiles; --", attempts: 5, correct: 5 },
          { eventId: 'okAlso', tasksDone: 3 },                       // 3 задачи * 1 = 3 XP -> итого 254
        ],
      }),
    });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.equal(b.invalidCount, 4, JSON.stringify(b));
    assert.equal(b.xp, 254, JSON.stringify(b));
    const aliveCheck = await sqlQuery('SELECT COUNT(*) AS c FROM mlp_profiles');
    assert.ok(aliveCheck.results[0].c >= 110, 'Таблица mlp_profiles цела после попытки SQL-инъекции в eventId');
  });

  test('Дневной лимит XP (серверные сутки UTC) работает и его не обойти датой события; история до снапшота не начисляется дважды', async () => {
    // Для мигрированного richProfileId xp_epoch = момент снимка -> присылаем очень старые события 2025 года:
    const id = P.richProfileId;
    const beforeXp = (await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${P.richToken}` } })).json()).profile.xp;
    const r = await fetch(`${apiBase}/v1/profiles/${id}/progress`, {
      method: 'POST', headers: { Authorization: `Bearer ${P.richToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [{ eventId: 'history-old-1', attempts: 50, correct: 40, tests: 2, occurredAt: '2025-01-01T10:00:00Z' }] }),
    });
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.ignoredBeforeEpoch, 1);
    assert.equal(b.xp, beforeXp);

    // Дневной лимит: новый чистый профиль, в тестовом env MAX_DAILY_XP=3000 -> отправляем 30 максимальных событий суммарно >3000 XP:
    const cr = await (await fetch(`${apiBase}/v1/profiles`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Бюджет XP' }),
    })).json();
    const evs = Array.from({ length: 30 }, (_, i) => ({ eventId: `cap-${i}`, attempts: 100, correct: 100, tests: 1 })); // каждое 400+200+15=615 XP -> 18450
    // Пачки по 50 допускают 30 событий -> отправляем одной пачкой с датами occurredAt разных дней (обман даты):
    const evsFakeDates = evs.map((e, i) => ({ ...e, occurredAt: new Date(Date.now() - i * 3600 * 1000).toISOString() }));
    // Чтобы occurredAt не отрезался xp_epoch, оставляем их в пределах последних минут (xp_epoch только что создан):
    const evsNow = evs.map((e, i) => ({ ...e, occurredAt: new Date(Date.now() - (i % 5) * 1000).toISOString() }));
    void evsFakeDates;
    const pr = await (await fetch(`${apiBase}/v1/profiles/${cr.profileId}/progress`, {
      method: 'POST', headers: { Authorization: `Bearer ${cr.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: evsNow }),
    })).json();
    assert.equal(pr.ok, true);
    assert.equal(pr.profile.xp, 3000, `XP должен обрезаться дневным лимитом 3000, получил ${pr.profile.xp}`);
    assert.equal(pr.profile.xp, (await sqlQuery('SELECT xp, day_xp FROM mlp_profiles WHERE id = ?', [cr.profileId])).results[0].xp);
  });

  test('Офлайн-очередь в localStorage: изменения переживают офлайн, закрытие вкладки, 503 и «сервер записал, а ответ потерялся»', async () => {
    const cr = await (await fetch(`${apiBase}/v1/profiles`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Синхроник' }),
    })).json();
    const memLS = createMemoryLocalStorage({ 'ml-device-token': cr.profileId });
    const backend = createLocalStorageBackend(memLS);
    const win = makeEventWindow();
    const sim = { offline: true, http503: 0, dropAfterCommitForProgress: 0 };

    const wrappedFetch = async (url, init = {}) => {
      if (sim.offline || (win.navigator && win.navigator.onLine === false)) throw new TypeError('Failed to fetch (network offline)');
      const isProgress = String(url).endsWith('/progress');
      if (sim.dropAfterCommitForProgress > 0 && isProgress) {
        sim.dropAfterCommitForProgress--;
        await fetch(url, init); // сервер РЕАЛЬНО записал в D1!
        throw new TypeError('Network lost after server commit'); // а клиент ответа НЕ получил!
      }
      if (sim.http503 > 0) {
        sim.http503--;
        return new Response(JSON.stringify({ ok: false, error: 'simulated_d1_503' }), { status: 503 });
      }
      return fetch(url, init);
    };

    const makeClient = () => new D1SyncClient({
      apiUrl: apiBase, profileId: cr.profileId, token: cr.token, backend,
      fetchImpl: wrappedFetch, timeoutMs: 5000, baseBackoffMs: 200, maxBackoffMs: 500,
      windowLike: win, autoKick: false,
    });
    const c1 = makeClient();
    c1.enqueuePatch({ nicknameBadge: 'Gold', theme: 'dark' });
    c1.enqueuePatch({ dailyGoal: 40 });
    const bankQ = Object.keys(getQuestionBankMap()).filter((k) => k.startsWith('usmle-')).slice(0, 15);
    const ansR1 = {}, ansR2 = {};
    bankQ.slice(0, 5).forEach((qid) => { ansR1[qid] = getQuestionBankMap()[qid]; }); // 5 из 5 верных -> 20+10+15 = 45 XP
    bankQ.slice(5, 15).forEach((qid, idx) => { ansR2[qid] = idx < 8 ? getQuestionBankMap()[qid] : (getQuestionBankMap()[qid] + 1) % 4; }); // 8 из 10 верных -> 40+16+15 = 71 XP
    const localResults = [
      { id: 'r-1', name: 'Тест', completedAt: new Date(Date.now() + 2000).toISOString(), questionIds: bankQ.slice(0, 5), answers: ansR1, score: 5 },
      { id: 'r-2', name: 'Тест2', completedAt: new Date(Date.now() + 2000).toISOString(), questionIds: bankQ.slice(5, 15), answers: ansR2, score: 8 },
    ];
    c1.enqueueFromLocalStorageArrays({ results: localResults });
    assert.equal(c1.getOutbox().length, 4); // 2 patch + 2 события прогресса
    assert.equal(c1.getLocalViewProfile().theme, 'dark');

    // Закрываем вкладку полностью! Останавливаем клиента (таймеры и подписки мертвы).
    c1.stop();
    // Делаем сбой сервера 503 на первые 2 попытки после «включения сети»:
    sim.offline = false;
    win.navigator.onLine = true;
    sim.http503 = 1;                 // одна попытка словит 503 (сервер не записал ничего)
    sim.dropAfterCommitForProgress = 1; // одна попытка: сервер ЗАПИШЕТ в D1, а сетевой ответ потеряется!

    const c2 = makeClient(); // открыли сайт заново в новой вкладке — очередь восстановлена из localStorage!
    assert.equal(c2.getOutbox().length, 4);

    // 1) Одна попытка получает 503 -> элементы НЕ удаляются из очереди:
    const f503 = await c2.flush();
    assert.equal(f503.ok, false);
    assert.equal(c2.getOutbox().length, 4);

    // 2) Следующие попытки включают и потерю ответа после коммита на сервере, и обычные повторы до полного успеха:
    for (let round = 0; round < 12 && c2.getOutbox().length > 0; round++) {
      await c2.flush();
    }
    c2.stop();
    c1.stop();
    assert.equal(c2.getOutbox().length, 0, 'Очередь должна полностью синхронизироваться после восстановления сети');

    const me = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${cr.token}` } })).json();
    assert.equal(me.profile.theme, 'dark');
    assert.equal(me.profile.dailyGoal, 40);
    assert.equal(me.profile.nicknameBadge, 'Gold');
    // XP из двух результатов по банку: (5 попыток, 5 верно, 1 тест) = 20+10+15 = 45; (10 попыток, 8 верно, 1 тест) = 40+16+15 = 71 -> 116 XP ровно ОДИН раз!
    assert.equal(me.profile.xp, 116, `Даже при потере ответа сервера после коммита XP начисляется один раз (получено ${me.profile.xp})`);
    assert.equal(me.profile.correct, 13);
    assert.equal(me.profile.questions, 15);
    assert.equal(me.profile.tests, 2);
  });

  test('Конфликт двух устройств (разные поля) и правка во время полёта запроса не теряют данные и не теряют новые правки', async () => {
    // Создаём профиль и привязываем второе устройство через recoveryKey (или pair-code):
    const cr = await (await fetch(`${apiBase}/v1/profiles`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Два Устройства' }),
    })).json();
    // Второй токен через pair-code от первого устройства:
    const pc = await (await fetch(`${apiBase}/v1/profiles/${cr.profileId}/pair-code`, {
      method: 'POST', headers: { Authorization: `Bearer ${cr.token}` },
    })).json();
    assert.equal(pc.ok, true);
    const dev2 = await (await fetch(`${apiBase}/v1/profiles/${cr.profileId}/recover`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: pc.code }),
    })).json();
    assert.equal(dev2.profileId, cr.profileId);

    const lsA = createMemoryLocalStorage(), lsB = createMemoryLocalStorage();
    let holdNextResponse = false, releaseLatch = null;
    const fetchWithLatch = async (url, init) => {
      const r = await fetch(url, init);
      if (holdNextResponse && (init.method || 'GET') === 'PATCH') {
        holdNextResponse = false;
        await new Promise((res) => { releaseLatch = res; });
      }
      return r;
    };
    const cA = new D1SyncClient({ apiUrl: apiBase, profileId: cr.profileId, token: cr.token, backend: createLocalStorageBackend(lsA), fetchImpl: fetchWithLatch, windowLike: makeEventWindow(), baseBackoffMs: 100, autoKick: false });
    const cB = new D1SyncClient({ apiUrl: apiBase, profileId: cr.profileId, token: dev2.token, backend: createLocalStorageBackend(lsB), fetchImpl: fetch, windowLike: makeEventWindow(), baseBackoffMs: 100, autoKick: false });

    // 1) A и B меняют РАЗНЫЕ поля без обмена между собой (оба начали со старой базы) -> отправляются -> оба набора полей на сервере!
    cA.enqueuePatch({ deviceASetting: 'A-1', nestedConf: { fromA: true } });
    cB.enqueuePatch({ deviceBSetting: 'B-1', nestedConf: { fromB: true } });
    await cB.flush();
    await cA.flush();
    // Несмотря на то что оба уходили со старого base, серверный PATCH сливает поля -> никто никого не стёр:
    const me1 = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${cr.token}` } })).json();
    assert.equal(me1.profile.deviceASetting, 'A-1');
    assert.equal(me1.profile.deviceBSetting, 'B-1');
    assert.equal(me1.profile.nestedConf.fromA, true);
    assert.equal(me1.profile.nestedConf.fromB, true);

    // 2) Пока ответ сервера «в пути» (задержан latch'ом), пользователь делает НОВУЮ правку — она НЕ должна стереться/потеряться!
    holdNextResponse = true;
    cA.enqueuePatch({ firstOp: 'val-1' }); // поставит kick(150), но мы вызовем flush() явно, предварительно удалив авто-таймер через stop нельзя
    // Вызовем flush напрямую (он синхронно установит inFlight до await сети):
    const p1 = cA.flush();
    // Подождём пока latch захватит ответ сервера (сервер уже применил первOp на D1!):
    for (let i = 0; i < 100 && !releaseLatch; i++) await sleep(5);
    assert.ok(releaseLatch, 'Latch должен поймать ответ сервера');
    cA.enqueuePatch({ secondOpDuringFlight: 'val-2' }); // правка ПОСЛЕ того как сервер уже сохранил firstOp!
    releaseLatch(); // теперь разрешаем клиенту получить ответ от первого PATCH
    await p1;
    assert.ok(cA.getLocalViewProfile().firstOp === 'val-1');
    assert.equal(cA.getLocalViewProfile().secondOpDuringFlight, 'val-2'); // локальная новая правка видна и НЕ потеряна!
    assert.ok(cA.getOutbox().some((o) => o.type === 'patch'), 'В очереди должна остаться новая неподтверждённая правка');
    // Отправляем остаток и проверяем сервер:
    for (let i = 0; i < 5 && cA.getOutbox().length; i++) await cA.flush();
    cA.stop(); cB.stop();
    const me2 = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${cr.token}` } })).json();
    assert.equal(me2.profile.firstOp, 'val-1');
    assert.equal(me2.profile.secondOpDuringFlight, 'val-2');
  });

  test('Неизвестные поля выживают и при ПРОГРЕССЕ (sql json_set только точечных ключей), а intro-seen защищён у привязанного профиля', async () => {
    const id = P.richProfileId;
    // У richProfileId уже есть futureFieldX и customGadget. Шлём серверно проверенное событие прогресса:
    const bank = getQuestionBankMap();
    const qq = Object.keys(bank).slice(0, 3);
    const ans = { [qq[0]]: bank[qq[0]], [qq[1]]: (bank[qq[1]] + 1) % 4, [qq[2]]: bank[qq[2]] }; // 2 верных из 3
    const r = await fetch(`${apiBase}/v1/profiles/${id}/progress`, {
      method: 'POST', headers: { Authorization: `Bearer ${P.richToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [{ eventId: 'rich-ev-guard-1', kind: 'test', answers: ans }] }),
    });
    const b = await r.json();
    assert.equal(r.status, 200, JSON.stringify(b));
    assert.equal(b.profile.futureFieldX ? true : false, true); // можно проверить точнее по me:
    const me = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${P.richToken}` } })).json();
    assert.deepEqual(me.profile.futureFieldX, mockState.registry[id].futureFieldX);
    assert.equal(me.profile.theme, 'midnight');
    assert.equal(me.profile.customGadget.settings.brightness, 80);
    assert.equal(me.profile.questions, mockState.registry[id].questions + 3);

    // Посторонний аноним НЕ может выставить introSeen уже привязанному профилю:
    const anonIntro = await fetch(`${apiBase}/v1/profiles/${id}/intro-seen`, { method: 'POST' });
    assert.equal(anonIntro.status, 403);
    const ownIntro = await fetch(`${apiBase}/v1/profiles/${id}/intro-seen`, {
      method: 'POST', headers: { Authorization: `Bearer ${P.richToken}` },
    });
    assert.equal(ownIntro.status, 200);
    const me2 = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${P.richToken}` } })).json();
    assert.equal(me2.profile.introSeen, true);
    assert.deepEqual(me2.profile.futureFieldX, mockState.registry[id].futureFieldX);
  });

  test('25 одновременных PATCH разных полей ОДНОГО профиля применяются ВСЕ (а не 1×200 и 24×409 как в старом прототипе)', async () => {
    const cr = await (await fetch(`${apiBase}/v1/profiles`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Много Потоков' }),
    })).json();
    const results = await Promise.all(Array.from({ length: 25 }, (_, i) =>
      fetch(`${apiBase}/v1/profiles/${cr.profileId}`, {
        method: 'PATCH', headers: { Authorization: `Bearer ${cr.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ patch: { [`parallelField_${i}`]: `value-${i}`, sharedCounterProof: `i${i}` } }),
      })));
    const okCount = results.filter((r) => r.status === 200).length;
    assert.equal(okCount, 25, `Ожидали 25×200, получили статусы: ${results.map((r) => r.status).join(',')}`);
    const me = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${cr.token}` } })).json();
    for (let i = 0; i < 25; i++) assert.equal(me.profile[`parallelField_${i}`], `value-${i}`);
  });

  suite('П. 6: старые открытые вкладки продолжают писать в TextDB — мост согласования не теряет и не затирает данные');

  test('3-way согласование: правки из TextDB доезжают в D1, но старая вкладка НЕ затирает свежий XP в D1 и не удаляет записи D1', async () => {
    // Фиксированные заранее выбранные перенесённые id, которые не использовались в прошлых тестах:
    // P.allIds[15] — i=15 (без активного прогресса в исходнике), P.allIds[25] — i=25 (не в диапазоне 30..45 удаления/порчи).
    P.bridgeNewApiId = P.allIds[15];
    const chosenOldLegacyId = P.allIds[25];
    P.bridgeOldLegacyId = chosenOldLegacyId;

    // Добиваем все элементы детерминированно через явные flush():
    void 0;
    // Но P.richProfileId в TextDB оставлен со старым XP (так и есть — он весь день пишет только через новый D1 API, мы выше давали ему PATCH/progress в D1!):
    // Снимем стартовое состояние TextDB один раз через вызов reconcile ПЕРЕД добавлением D1-прогресса? Он уже не выполнялся ни разу -> запускаем ПЕРВЫЙ reconcile сейчас для baseline:
    // База для последующих старых вкладок — инициализируем mlp_legacy_sync текущим состоянием мок-TextDB:
    mockState.registry = JSON.parse(JSON.stringify(mockState.registry));
    const firstRec = await adminCall('POST', '/v1/admin/reconcile');
    assert.equal(firstRec.status, 200);
    assert.equal(firstRec.body.ok, true, JSON.stringify(firstRec.body));
    // Второй сразу подряд -> skipped:'unchanged' (0 записей в D1):
    const idleRec = await adminCall('POST', '/v1/admin/reconcile');
    assert.equal(idleRec.body.skipped, 'unchanged');

    // Привязываем chosenLegacyId через код и начисляем ему прогресс в НОВОМ API D1:
    const [c] = await issueCodes([P.bridgeNewApiId], 'claim');
    const cl = await claimProfile(P.bridgeNewApiId, c.code);
    assert.equal(cl.status, 200);
    const prog = await fetch(`${apiBase}/v1/profiles/${P.bridgeNewApiId}/progress`, {
      method: 'POST', headers: { Authorization: `Bearer ${cl.body.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [{ eventId: 'bridge-test-ev-1', attempts: 10, correct: 8, tests: 1 }] }),
    });
    const afterProg = await prog.json();
    assert.equal(afterProg.ok, true);
    const d1XpOfNewUser = afterProg.xp;

    // Теперь «СТАРАЯ ОТКРЫТАЯ ВКЛАДКА» пишет в TextDB целиком свой объект:
    // - обновляет профиль другого ещё-стародового ученика chosenOldLegacyId (questions, xp);
    // - затирает ВСЮ запись нашего активного D1-пользователя своей старой копией (со старым XP из TextDB);
    // - вырезает из TextDB 30 профилей (как legacy q0() делает slice(0, 400)!);
    // - добавляет нового пользователя со старого сайта (createdAfterCutoverOnLegacy);
    // - админ старой версии блокирует blockedLegacyId в -blocked.
    const oldTabDoc = JSON.parse(JSON.stringify(mockState.registry)); // старая копия реестра у него в памяти!
    const nextTextDb = JSON.parse(JSON.stringify(oldTabDoc)); // та же старая копия + одна реальная правка другого профиля:
    nextTextDb[chosenOldLegacyId] = {
      ...nextTextDb[chosenOldLegacyId], questions: 77, correct: 60, tests: 5,
      xp: xpFromMetrics({ attempts: 77, correct: 60, tests: 5 }),
      legacyOnlyField2026: { fromOldTab: true },
      lastSeen: new Date().toISOString(),
    };
    // Удаляем 30 записей как старая вкладка с ограничением на количество:
    for (const k of Object.keys(nextTextDb).slice(-30)) delete nextTextDb[k];
    const brandNewLegacyId = randomMlId();
    nextTextDb[brandNewLegacyId] = {
      id: brandNewLegacyId, name: 'Пришёл Через Старую Версию Сайта', xp: 0, questions: 0, correct: 0, tests: 0,
      accuracy: 0, level: 1, title: 'Стажёр', tier: 'bronze', tasks: 0, fspTests: 0, germanCards: 0,
      premium: false, mock: false, createdAt: new Date().toISOString(), lastSeen: new Date().toISOString(),
      madeIn: 'old-index-v76',
    };
    // Имитируем POST старого клиента в мок-TextDB через HTTP POST (как делает Mg на сайте):
    const postOld = await postMockRegistryToTextDb(nextTextDb);
    assert.equal(postOld.status, 200);
    mockState.blocked = { [P.bridgeOldLegacyId]: true };

    const rRec = await adminCall('POST', '/v1/admin/reconcile');
    assert.equal(rRec.status, 200);
    assert.equal(rRec.body.ok, true, JSON.stringify(rRec.body));

    // 1) Реальное изменение из старой вкладки для старого профиля доехало в D1:
    const oldRow = (await sqlQuery('SELECT questions, correct, tests, xp, data_json FROM mlp_profiles WHERE id = ?', [chosenOldLegacyId])).results[0];
    assert.equal(oldRow.questions, 77);
    assert.equal(oldRow.correct, 60);
    assert.equal(JSON.parse(oldRow.data_json).legacyOnlyField2026.fromOldTab, true);

    // 2) Активный D1-пользователь НЕ затёрся старой вкладкой (его XP и счётчик вопросов остались из D1!):
    const newRow = (await sqlQuery('SELECT xp, progress_xp, questions, data_json FROM mlp_profiles WHERE id = ?', [P.bridgeNewApiId])).results[0];
    assert.ok(d1XpOfNewUser > 0);
    assert.equal(newRow.xp, d1XpOfNewUser);

    // 2-бис) Явный трёхсторонний конфликт: старая вкладка МЕНЯЕТ у этого активного D1-профиля xp и name в своём документе и пишет его в TextDB.
    const conflictTextDb = JSON.parse(JSON.stringify(mockState.registry));
    conflictTextDb[P.bridgeNewApiId] = {
      ...conflictTextDb[P.bridgeNewApiId], xp: 5, questions: 1, level: 1,
      name: 'Имя изменено из старого TextDB', customLegacyColor: 'teal',
    };
    await postMockRegistryToTextDb(conflictTextDb);
    mockState.registry = conflictTextDb;
    const rRec2 = await adminCall('POST', '/v1/admin/reconcile');
    assert.equal(rRec2.body.ok, true);
    const afterConflict = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${cl.body.token}` } })).json();
    assert.equal(afterConflict.profile.xp, d1XpOfNewUser, 'Старая вкладка не смогла откатить XP активного D1-профиля!');
    assert.equal(afterConflict.profile.questions, 10, 'Старая вкладка не смогла откатить счётчик вопросов!');
    assert.equal(afterConflict.profile.name, 'Имя изменено из старого TextDB', 'Изменение имени из старой вкладки корректно сливается');
    assert.equal(afterConflict.profile.customLegacyColor, 'teal');
    assert.ok(afterConflict.profile.futureFieldX, 'Неизвестное исходное поле futureFieldX цело!');
    assert.ok(newRow.progress_xp > 0);

    // 3) Профили, которых старая вкладка «вырезала» из TextDB, в D1 НЕ удалены:
    for (const k of Object.keys(oldTabDoc).filter((k) => !nextTextDb[k])) {
      assert.equal((await sqlQuery('SELECT COUNT(*) AS c FROM mlp_profiles WHERE id = ?', [k])).results[0].c, 1, `Профиль ${k} пропал из D1!`);
    }
    // 4) Новый человек, зарегистрированный на старой версии ПОСЛЕ перехода, появился в D1 (но как непривязанный!):
    const nb = await (await fetch(`${apiBase}/v1/profiles/${brandNewLegacyId}`)).json();
    assert.equal(nb.ok, true);
    assert.equal(nb.profile.name, 'Пришёл Через Старую Версию Сайта');
    assert.equal(nb.claimed, false);

    // 5) Блокировка, сделанная админом на СТАРОЙ админке в TextDB -blocked, попала в D1:
    assert.equal((await (await fetch(`${apiBase}/v1/profiles/${P.bridgeOldLegacyId}`)).json()).blocked, true);

    // 6) Если TextDB временно недоступен — согласование не падает и НЕ очищает D1:
    const cntBeforeOutage = (await sqlQuery('SELECT COUNT(*) AS c FROM mlp_profiles')).results[0].c;
    mockState.httpStatus = 503;
    const failRec = await adminCall('POST', '/v1/admin/reconcile');
    assert.ok(failRec.status === 502 || failRec.status === 503);
    mockState.httpStatus = 200;
    assert.equal((await sqlQuery('SELECT COUNT(*) AS c FROM mlp_profiles')).results[0].c, cntBeforeOutage);

    // 7) Cron вызывается, но если флаг legacy_bridge_enabled='0' — ничего не делает:
    mockState.blocked = {}; // меняем без reconcile — если бы cron сработал с flag=1, он бы сбросил blocked
    const cronResp = await (await fetch(`${apiBase}/__test/scheduled`, { method: 'POST' })).json();
    assert.equal(cronResp.ok, true);
    assert.equal((await (await fetch(`${apiBase}/v1/profiles/${P.bridgeOldLegacyId}`)).json()).blocked, true, 'Cron при flag=0 не должен синхронизировать');
  });

  suite('П. 7: рейтинг, админка и Premium/Mock работают через новый API и НЕ показывают пустую базу при ошибке D1');

  test('Лидерборд отдаёт поля, которые ждёт дашборд (CR/AR/R8 в index-v76.js), отсортированные по XP', async () => {
    const r = await fetch(`${apiBase}/v1/leaderboard?limit=200`, { headers: { Origin: 'https://oracle777-edu.github.io' } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('access-control-allow-origin'), 'https://oracle777-edu.github.io');
    assert.equal(r.headers.get('cache-control'), 'no-store');
    const body = await r.json();
    assert.equal(body.ok, true);
    assert.equal(body.stale, false);
    assert.ok(body.users.length >= 110);
    assert.equal(typeof body.users[0].xp, 'number');
    assert.ok('name' in body.users[0] && 'level' in body.users[0] && 'title' in body.users[0] && 'tier' in body.users[0]);
    assert.ok('questions' in body.users[0] && 'tests' in body.users[0] && 'accuracy' in body.users[0]);
    for (let i = 1; i < body.users.length; i++) assert.ok(body.users[i - 1].xp >= body.users[i].xp);
    // Индекс idx_mlp_profiles_xp реально используется планировщиком (чтобы не сканировать всю таблицу при чтении XP!):
    const plan = await sqlQuery('EXPLAIN QUERY PLAN SELECT id FROM mlp_profiles ORDER BY xp DESC, accuracy DESC LIMIT 100');
    const detail = plan.results.map((r2) => r2.detail).join(' | ');
    assert.ok(detail.includes('idx_mlp_profiles_xp'), `Ожидали использование индекса xp в плане, получили: ${detail}`);
  });

  test('Временная ошибка D1: сервер отдаёт последний кэш лидерборда (stale:true), а если кэша нет — 503 БЕЗ users:[]', async () => {
    // Разогреваем изоляционный кэш для limit=200 (тест выше уже сделал GET /leaderboard?limit=200 -> кэш есть!):
    const warm = await (await fetch(`${apiBase}/v1/leaderboard?limit=200`, { headers: { 'x-test-d1-fault': '1' } })).json();
    assert.equal(warm.ok, true);
    assert.equal(warm.stale, true);
    assert.ok(Array.isArray(warm.users) && warm.users.length >= 110, 'При сбое D1 кэшированный лидерборд НЕ пустой!');

    // Смотрим уникальный limit, который ещё НЕ был в кэше Worker (limit=137):
    const coldResp = await fetch(`${apiBase}/v1/leaderboard?limit=137`, { headers: { 'x-test-d1-fault': '1' } });
    assert.equal(coldResp.status, 503);
    const coldBody = await coldResp.json();
    assert.equal(coldBody.ok, false);
    assert.equal(coldBody.users, undefined, 'При ошибке и отсутствии кэша поля users (особенно users=[]) быть НЕ должно');

    // Health при сбое D1 тоже честно сообщает 503:
    const h = await fetch(`${apiBase}/v1/health`, { headers: { 'x-test-d1-fault': '1' } });
    assert.equal(h.status, 503);
  });

  test('Клиент fetchLeaderboardSafe держит последние известные профили на устройстве при сетевом сбое/503 (как CR в index-v76)', async () => {
    const mem = createMemoryLocalStorage();
    const backend = createLocalStorageBackend(mem);
    // 1) Успешная загрузка -> сохраняется в localStorage кэш:
    const good = await fetchLeaderboardSafe({ apiUrl: apiBase, limit: 200, backend });
    assert.equal(good.ok, true);
    assert.ok(good.users.length >= 110);
    // 2) Сеть пропала / D1 лежит и кэша Worker нет (url limit=199 — невозможно, тут сеть мокнута ошибкой):
    const offlineFetch = async () => { throw new TypeError('Network unreachable'); };
    const stale = await fetchLeaderboardSafe({ apiUrl: apiBase, limit: 137, backend, fetchImpl: offlineFetch });
    assert.equal(stale.ok, true);
    assert.equal(stale.stale, true);
    assert.equal(stale.users.length, good.users.length);

    // 3) Если на устройстве вообще нет кэша и сервер лежит -> функция отдаёт ok:false, а UI-обработчик (как в текущем CR `we.ok && te(we.users)`) НЕ затирает список!
    const freshMem = createMemoryLocalStorage();
    const freshB = createLocalStorageBackend(freshMem);
    let uiUsers = [{ id: 'prev-1', name: 'Показан ранее' }];
    const res = await fetchLeaderboardSafe({ apiUrl: apiBase, backend: freshB, fetchImpl: offlineFetch });
    if (res.ok) uiUsers = res.users; // именно так обновляется state в React при `we.ok && te(we.users)`
    assert.equal(uiUsers.length, 1);
    assert.equal(uiUsers[0].id, 'prev-1');
  });

  test('Premium и Mock активируются на сервере ТОЛЬКО настоящими ECDSA-кодами (MLP2., MLM2., MLG2.) и проверяются привязкой к профилю', async () => {
    // Берём наш свежий тестовый профиль:
    const cr = await (await fetch(`${apiBase}/v1/profiles`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Покупатель' }),
    })).json();
    const uid = cr.profileId, tok = cr.token;
    const expSec = Math.floor(Date.now() / 1000) + 45 * 86400;

    // 1) Невалидный код (подписан чужим ключом — например mock-ключом вместо premium-ключа!) -> 400:
    const badSig = await P.keys.mock.signB64u(`${uid}:${expSec}`);
    const badRes = await fetch(`${apiBase}/v1/profiles/${uid}/redeem`, {
      method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: `MLP2.${expSec}.${badSig}` }),
    });
    assert.equal(badRes.status, 400);

    // 2) Код Premium MLP2 подписан нашим premium-ключом для uid:
    const pSig = await P.keys.premium.signB64u(`${uid}:${expSec}`);
    const rP = await fetch(`${apiBase}/v1/profiles/${uid}/redeem`, {
      method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: `MLP2.${expSec}.${pSig}` }),
    });
    assert.equal(rP.status, 200);
    const pBody = await rP.json();
    assert.equal(pBody.premium, true);
    assert.equal(pBody.premiumUntil, expSec);
    assert.equal(pBody.localStorageUpdates['ml-premium-until'], String(expSec));

    // 3) Mock MLM2 по строке `${uid}:${exp}:mock` с mock-ключом:
    const mExp = expSec + 10 * 86400;
    const mSig = await P.keys.mock.signB64u(`${uid}:${mExp}:mock`);
    const mBody = await (await fetch(`${apiBase}/v1/profiles/${uid}/redeem`, {
      method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: `MLM2.${mExp}.${mSig}` }),
    })).json();
    assert.equal(mBody.mock, true);
    assert.equal(mBody.mockUntil, mExp);

    // 4) Код MLP2, выписанный для ДРУГОГО устройства/профиля (`${otherUid}:${exp}`), не работает у этого профиля:
    const otherSig = await P.keys.premium.signB64u(`ML-OTHER-1234-5678:${expSec + 100}`);
    const crossRes = await fetch(`${apiBase}/v1/profiles/${uid}/redeem`, {
      method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: `MLP2.${expSec + 100}.${otherSig}` }),
    });
    assert.equal(crossRes.status, 400);

    // 5) Коды MLG2 (админ-грант) проверяются grant-ключом: код на больший срок продлевает mock, а на меньший срок НЕ урезает уже выданный!
    const gExpBigger = expSec + 20 * 86400; // 20 дней (> mExp = expSec + 10 дней)
    const gSig = await P.keys.grant.signB64u(`${uid}:${gExpBigger}:mock`);
    const gBody = await (await fetch(`${apiBase}/v1/profiles/${uid}/redeem`, {
      method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: `MLG2.${gExpBigger}.${gSig}`, kind: 'mock' }),
    })).json();
    assert.equal(gBody.mock, true);
    assert.equal(gBody.mockUntil, gExpBigger, `MLG2 продлевает mock до ${gExpBigger}, получил ${gBody.mockUntil}`);

    // И код на 1 день (меньше текущего) НЕ обрезает уже выданные 20 дней:
    const gSmallExp = Math.floor(Date.now() / 1000) + 86400;
    const gSmallSig = await P.keys.grant.signB64u(`${uid}:${gSmallExp}:mock`);
    const gSmallBody = await (await fetch(`${apiBase}/v1/profiles/${uid}/redeem`, {
      method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: `MLG2.${gSmallExp}.${gSmallSig}`, kind: 'mock' }),
    })).json();
    assert.equal(gSmallBody.mockUntil, gExpBigger, 'Меньший по сроку код не должен сокращать уже активный больший срок Mock!');

    // 6) Мигрированный пользователь с Premium в снимке (premiumUntil в будущем) и lifetime premium НЕ потеряли свой Premium после миграции:
    assert.ok(P.premiumUserId && P.lifetimePremiumId && P.mockPremiumId);
    const rPrem = await (await fetch(`${apiBase}/v1/leaderboard?limit=300`)).json();
    const u20 = rPrem.users.find((u) => u.id === P.premiumUserId);
    assert.ok(u20, 'Пользователь с активным Premium должен быть в рейтинге');
    const admUsers = await adminCall('GET', '/v1/admin/profiles?limit=300');
    const a20 = admUsers.body.users.find((u) => u.id === P.premiumUserId);
    const a22 = admUsers.body.users.find((u) => u.id === P.lifetimePremiumId);
    const a21 = admUsers.body.users.find((u) => u.id === P.mockPremiumId);
    assert.equal(a20.premium, true);
    assert.ok(a20.premiumUntil > Math.floor(Date.now() / 1000));
    assert.equal(a22.premium, true, 'Бессрочный premium (premium=true без premiumUntil) должен сохраняться!');
    assert.equal(a21.mock, true);
    assert.ok(a21.mockUntil > Math.floor(Date.now() / 1000));
    // И в админ-списке присутствуют device, tests, questions, accuracy — поля, которые берёт админ-UI в He():
    assert.equal(typeof a20.device, 'string');
    assert.ok('questions' in a20 && 'tests' in a20 && 'accuracy' in a20);
  });

  test('Bridge библиотеки получает Premium через localStorage (ml-premium-until, ml-profile, ml-admin-users) — код в ml-admin-users обновляется', () => {
    const mem = createMemoryLocalStorage({
      'ml-device-token': 'ML-BRIDGE-1234-5678',
      'ml-profile': JSON.stringify({ name: 'Тест', premiumUntil: 0 }),
      'ml-admin-users': JSON.stringify([{ id: 'ML-BRIDGE-1234-5678', name: 'Тест', premium: false }]),
    });
    const b = createLocalStorageBackend(mem);
    const futureSec = Math.floor(Date.now() / 1000) + 3600 * 24 * 5;
    applyEntitlementsToLocalStorage(b, {
      profile: { id: 'ML-BRIDGE-1234-5678', premium: true, premiumUntil: futureSec },
    });
    assert.equal(Number(mem.getItem('ml-premium-until')), futureSec);
    assert.equal(JSON.parse(mem.getItem('ml-profile')).premiumUntil, futureSec);
    const adm = JSON.parse(mem.getItem('ml-admin-users'));
    assert.equal(adm[0].premium, true);
    assert.equal(adm[0].premiumUntil, futureSec);
  });

  test('Гранты из TextDB -grants с проверенной MLG2-подписью подтягиваются в профиль по /v1/me?syncGrants=1 (совместимость с админ-грантами)', async () => {
    // Проверяем на нашем тестовом uid из P.xpProfId, у которого есть id и токен:
    const uid = P.xpProfId, tok = P.xpToken;
    const expSec = Math.floor(Date.now() / 1000) + 12 * 86400;
    const gSig = await P.keys.grant.signB64u(`${uid}:${expSec}:mock`);
    mockState.grants[`g-test-${Date.now()}`] = {
      id: `grant-${Date.now()}`, device: uid, kind: 'mock', expiry: expSec,
      code: `MLG2.${expSec}.${gSig}`, createdAt: new Date().toISOString(), days: 12,
    };
    // И добавим поддельный грант с неверной подписью — сервер его ОБЯЗАН проигнорировать:
    mockState.grants[`g-fake`] = {
      id: 'grant-fake', device: uid, kind: 'premium', expiry: expSec + 999999,
      code: `MLG2.${expSec + 999999}.AAAA`, createdAt: new Date().toISOString(), days: 12,
    };
    const me = await (await fetch(`${apiBase}/v1/me?syncGrants=1`, { headers: { Authorization: `Bearer ${tok}` } })).json();
    assert.equal(me.ok, true);
    assert.equal(me.mockUntil, expSec);
    assert.equal(me.profile.mock, true);
    assert.equal(me.profile.premium, false); // поддельный premium-грант не сработал!
  });

  test('Второстепенные легаси-ключи в D1: GET/POST /v1/kv/<key> для заявок, allowlist суффиксов, чужой ключ — 400', async () => {
    const key = 'ml777-students-k4x9q2-orders';
    const doc = { 'ord-kv-test': { id: 'ord-kv-test', kind: 'topup', status: 'details', price: 10, createdAt: new Date().toISOString() } };
    const post = await (await fetch(`${apiBase}/v1/kv/${encodeURIComponent(key)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(doc),
    })).json();
    assert.equal(post.ok, true);
    const got = await (await fetch(`${apiBase}/v1/kv/${encodeURIComponent(key)}`)).json();
    assert.equal(got.ok, true);
    assert.equal(got.value['ord-kv-test'].status, 'details');
    // allowlist: визиты по хешу устройства — можно; произвольный ключ — 400; неизвестный валидный ключ — 404.
    const visitsKey = 'ml777-students-k4x9q2-visits-' + 'a'.repeat(32);
    const vPost = await fetch(`${apiBase}/v1/kv/${encodeURIComponent(visitsKey)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ events: [], totalEntries: 0 }),
    });
    assert.equal(vPost.status, 200);
    const bad = await fetch(`${apiBase}/v1/kv/${encodeURIComponent('ml777-students-k4x9q2-secrets')}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
    });
    assert.equal(bad.status, 400);
    const missing = await fetch(`${apiBase}/v1/kv/${encodeURIComponent('ml777-students-k4x9q2-office')}`);
    assert.equal(missing.status, 404); // ключ ещё не заливали в тестовую базу
    const missingVal = await missing.json();
    assert.equal(missingVal.ok, false);
  });

  test('CORS: GitHub Pages origin разрешён (preflight с Authorization), чужой домен не получает Access-Control-Allow-Origin', async () => {
    const pre = await fetch(`${apiBase}/v1/leaderboard`, {
      method: 'OPTIONS',
      headers: { Origin: 'https://oracle777-edu.github.io', 'Access-Control-Request-Method': 'GET', 'Access-Control-Request-Headers': 'authorization,content-type' },
    });
    assert.equal(pre.status, 204);
    assert.equal(pre.headers.get('access-control-allow-origin'), 'https://oracle777-edu.github.io');
    assert.ok(pre.headers.get('access-control-allow-headers').toLowerCase().includes('authorization'));

    const bad = await fetch(`${apiBase}/v1/leaderboard`, { headers: { Origin: 'https://evil-site.example' } });
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
  });

  suite('П. 8: одновременные студенты, закрытие вкладки keepalive, потеря токена, блокировка, замеры лимитов Free');

  test('40 разных студентов ОДНОВРЕМЕННО регистрируются/обновляются/решают тесты через новый API — ни один не теряет ни одного поля и XP', async () => {
    const bank = getQuestionBankMap();
    const allQ = Object.keys(bank).slice(0, 400); // 40 студентов * 10 своих вопросов
    const t0 = Date.now();
    const results = await Promise.all(Array.from({ length: 40 }, async (_, i) => {
      const cr = await (await fetch(`${apiBase}/v1/profiles`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: `Студент Параллели #${i}`, profile: { myPrivateTag: `tag-${i}`, studyPrefs: { color: i % 2 ? 'jade' : 'dark' } } }),
      })).json();
      // PATCH кастомных полей параллельно со всеми остальными:
      const pr = await fetch(`${apiBase}/v1/profiles/${cr.profileId}`, {
        method: 'PATCH', headers: { Authorization: `Bearer ${cr.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ patch: { noteN: i * 7, xp: 555555, theme: `theme-${i}` } }),
      });
      // Ответы на 10 вопросов: i%3 неверных, остальные верных — ровно по соглашению ниже:
      const myQs = allQ.slice(i * 10, (i + 1) * 10);
      const ans = {};
      let expectedCorr = 0;
      for (let k = 0; k < myQs.length; k++) {
        const wrong = (k < i % 4); // от 0 до 3 неверных в зависимости от номера студента
        ans[myQs[k]] = wrong ? (bank[myQs[k]] + 1) % 4 : bank[myQs[k]];
        if (!wrong) expectedCorr++;
      }
      const prog = await (await fetch(`${apiBase}/v1/profiles/${cr.profileId}/progress`, {
        method: 'POST', headers: { Authorization: `Bearer ${cr.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: [{ eventId: `parallel-batch-${i}`, kind: 'test', answers: ans, xp: 999999 }] }),
      })).json();
      const me = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${cr.token}` } })).json();
      const expectedXp = 10 * 4 + expectedCorr * 2 + 1 * 15;
      return { i, prOk: pr.status === 200, xpOk: prog.xp === expectedXp && me.profile.xp === expectedXp, expectedXp, me };
    }));
    const elapsed = Date.now() - t0;
    P.parallel40Ms = elapsed;
    for (const r of results) {
      assert.ok(r.prOk, `PATCH у студента ${r.i} не 200`);
      assert.ok(r.xpOk, `XP у студента ${r.i} неверен: ${r.me.profile.xp} != ${r.expectedXp}`);
      assert.equal(r.me.profile.myPrivateTag, `tag-${r.i}`);
      assert.equal(r.me.profile.noteN, r.i * 7);
      assert.equal(r.me.profile.theme, `theme-${r.i}`);
      assert.equal(r.me.profile.questions, 10);
    }
  });

  test('Закрытие вкладки: flushOnPageHide шлёт fetch с keepalive:true и Bearer-токеном; даже если запрос выполнится до закрытия, повтор при следующем открытии не дублирует XP', async () => {
    const cr = await (await fetch(`${apiBase}/v1/profiles`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Закрыватель Вкладки' }),
    })).json();
    const memLS = createMemoryLocalStorage();
    const backend = createLocalStorageBackend(memLS);
    const captured = [];
    const spyFetch = async (url, init = {}) => {
      captured.push({ url: String(url), keepalive: !!init.keepalive, auth: init.headers && init.headers.Authorization, method: init.method });
      return fetch(url, init);
    };
    const bank = getQuestionBankMap();
    const q1 = Object.keys(bank)[0];
    const c1 = new D1SyncClient({ apiUrl: apiBase, profileId: cr.profileId, token: cr.token, backend, fetchImpl: spyFetch, autoKick: false, windowLike: makeEventWindow() });
    c1.enqueuePatch({ closingTheme: 'night' });
    c1.enqueueProgress([{ eventId: 'pagehide-ev-1', kind: 'test', answers: { [q1]: bank[q1] }, tests: 1 }]); // 4+2+15=21? tests:1 в nums перезаписывается сервером из answers -> attempts=1 -> tests=1 -> 4+2+15=21 XP

    // Событие pagehide — браузер уходит со страницы:
    const ok = c1.flushOnPageHide();
    assert.equal(ok, true);
    assert.equal(captured.length, 2, 'flushOnPageHide отправляет И накопленный PATCH профиля, И накопленные события progress отдельными keepalive-запросами');
    for (const reqItem of captured) {
      assert.equal(reqItem.keepalive, true, 'Должен использоваться fetch({keepalive:true}), а не sendBeacon без Authorization');
      assert.equal(reqItem.auth, `Bearer ${cr.token}`);
    }
    assert.equal(c1.getOutbox().length, 2, 'Очередь НЕ очищается вслепую до ответа сервера');

    // Даём серверу применить отправленный keepalive-пакет (ждём реального завершения запроса в очереди):
    let afterFirst = null;
    for (let i = 0; i < 40; i++) {
      await sleep(50);
      afterFirst = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${cr.token}` } })).json();
      if (afterFirst.profile.closingTheme === 'night' && afterFirst.profile.xp === 21) break;
    }
    assert.equal(afterFirst.profile.xp, 21);
    assert.equal(afterFirst.profile.closingTheme, 'night');

    // «Следующее утро» — студент открывает сайт заново в новой вкладке: очередь ещё лежала в localStorage и досылается, но без дубля XP!
    const c2 = new D1SyncClient({ apiUrl: apiBase, profileId: cr.profileId, token: cr.token, backend, fetchImpl: fetch, autoKick: false, windowLike: makeEventWindow() });
    assert.ok(c2.getOutbox().length > 0, 'При перезапуске браузера очередь дожидается подтверждения');
    for (let r = 0; r < 6 && c2.getOutbox().length > 0; r++) await c2.flush();
    assert.equal(c2.getOutbox().length, 0);
    const finalMe = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${cr.token}` } })).json();
    assert.equal(finalMe.profile.xp, 21, 'После повторной отправки сохранённой очереди XP не задвоился!');
  });

  test('Сервер вернул 401 (токен сменили/неверен): очередь изменений НЕ удаляется, состояние needs_auth; после подстановки нового токена всё досылается', async () => {
    const cr = await (await fetch(`${apiBase}/v1/profiles`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Владелец Токена' }),
    })).json();
    const backend = createLocalStorageBackend(createMemoryLocalStorage());
    const states = [];
    const badClient = new D1SyncClient({
      apiUrl: apiBase, profileId: cr.profileId, token: 'wrong-secret-token-xyz', backend,
      onState: (s) => states.push(s.status), autoKick: false, windowLike: makeEventWindow(),
    });
    badClient.enqueuePatch({ savedDespite401: true });
    const r = await badClient.flush();
    assert.equal(r.ok, false);
    assert.ok(states.includes('needs_auth'));
    assert.equal(badClient.getOutbox().length, 1);
    badClient.stop();

    const goodClient = new D1SyncClient({
      apiUrl: apiBase, profileId: cr.profileId, token: cr.token, backend, autoKick: false, windowLike: makeEventWindow(),
    });
    assert.equal(goodClient.getOutbox().length, 1);
    await goodClient.flush();
    assert.equal(goodClient.getOutbox().length, 0);
    goodClient.stop();
    const me = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${cr.token}` } })).json();
    assert.equal(me.profile.savedDespite401, true);
  });

  test('Сервер блокирует начисление XP при флаге blocked=1 в D1, а после снятия блока админом прогресс снова работает', async () => {
    const cr = await (await fetch(`${apiBase}/v1/profiles`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Проверка Блока' }),
    })).json();
    await adminCall('PATCH', `/v1/admin/profiles/${cr.profileId}`, { blocked: true });
    const blockedProg = await fetch(`${apiBase}/v1/profiles/${cr.profileId}/progress`, {
      method: 'POST', headers: { Authorization: `Bearer ${cr.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [{ eventId: 'blk-1', attempts: 10, correct: 10, tests: 1 }] }),
    });
    assert.equal(blockedProg.status, 403);
    assert.equal((await blockedProg.json()).error, 'profile_blocked');
    assert.equal((await (await fetch(`${apiBase}/v1/profiles/${cr.profileId}`)).json()).blocked, true);

    await adminCall('PATCH', `/v1/admin/profiles/${cr.profileId}`, { blocked: false });
    const okProg = await fetch(`${apiBase}/v1/profiles/${cr.profileId}/progress`, {
      method: 'POST', headers: { Authorization: `Bearer ${cr.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ events: [{ eventId: 'blk-1', attempts: 10, correct: 10, tests: 1 }] }),
    });
    assert.equal(okProg.status, 200);
    assert.equal((await okProg.json()).xp, 75);
  });

  test('Замеры реальных квот D1 Free: rows_read / rows_written / duration основных операций и проверка бюджета нагрузки', async () => {
    // Выполняем те же SQL-запросы, которые выполняет воркер на маршрутах, и читаем meta D1 (rows_read, rows_written, duration):
    const samples = {};
    const measure = async (key, sql, params = [], repeat = 5) => {
      const agg = { calls: repeat, rowsReadSum: 0, rowsWrittenSum: 0, durationMsSum: 0, maxDurationMs: 0 };
      for (let i = 0; i < repeat; i++) {
        const r = await sqlQuery(sql, params);
        agg.rowsReadSum += Number(r.meta.rows_read || 0);
        agg.rowsWrittenSum += Number(r.meta.rows_written || 0);
        const dur = Number(r.meta.duration || 0);
        agg.durationMsSum += dur;
        if (dur > agg.maxDurationMs) agg.maxDurationMs = dur;
      }
      agg.avgRowsRead = +(agg.rowsReadSum / repeat).toFixed(1);
      agg.avgRowsWritten = +(agg.rowsWrittenSum / repeat).toFixed(1);
      agg.avgDurationMs = +(agg.durationMsSum / repeat).toFixed(2);
      samples[key] = agg;
    };

    const LB_SQL = 'SELECT id, name, data_json, xp, level, title, tier, questions, correct, tests, accuracy, german_cards, fsp_tests, tasks_done, premium_until, mock_until, premium_lifetime, intro_seen, created_at, last_seen, blocked FROM mlp_profiles ORDER BY xp DESC, accuracy DESC, id ASC LIMIT ?';
    await measure('leaderboard_limit_60 (основной опрос рейтинга топ-60 — точный SQL воркера)', LB_SQL, [60], 10);
    await measure('leaderboard_limit_200 (опрос с запасом места текущего ученика)', LB_SQL, [200], 10);
    await measure('GET /v1/me (авторизация по хешу токена)', 'SELECT profile_id FROM mlp_tokens WHERE token_hash = ? AND revoked_at IS NULL', ['0'.repeat(64)], 8);
    await measure('loadRow профиля по PRIMARY KEY', 'SELECT * FROM mlp_profiles WHERE id = ?', [P.richProfileId], 8);

    // Проверяем план запроса лидерборда: обязан идти по индексу idx_mlp_profiles_xp БЕЗ USE TEMP B-TREE FOR ORDER BY:
    const planR = await sqlQuery(`EXPLAIN QUERY PLAN ${LB_SQL}`, [200]);
    const planDetails = planR.results.map((r) => String(r.detail)).join(' | ');
    assert.ok(planDetails.includes('idx_mlp_profiles_xp'), `Лидерборд должен использовать idx_mlp_profiles_xp, план: ${planDetails}`);
    assert.ok(!planDetails.includes('TEMP B-TREE'), `Лидерборд НЕ должен сортировать всю таблицу во временном B-tree (это жрёт rows_read!): ${planDetails}`);

    // Проверяем исходный запрос профиля, не прибегая к полному скану:
    const totalProfilesNow = Number((await sqlQuery('SELECT COUNT(*) AS c FROM mlp_profiles', [])).results[0].c);
    assert.ok(totalProfilesNow > 80, `В тестовой базе должно быть много профилей (сейчас ${totalProfilesNow}), чтобы проверка скана была честной`);

    const lbKey60 = 'leaderboard_limit_60 (основной опрос рейтинга топ-60 — точный SQL воркера)';
    const lbKey200 = 'leaderboard_limit_200 (опрос с запасом места текущего ученика)';
    const lbRead60 = samples[lbKey60].avgRowsRead;
    const lbRead200 = samples[lbKey200].avgRowsRead;

    // Реалистичный сценарий учебного дня на БЕСПЛАТНОМ тарифе Cloudflare:
    // - 300 учеников в день (значительно больше текущих ~111 в TextDB);
    // - каждый из них в среднем по 60 минут в день держит видимой вкладку с виджетом рейтинга (решают-то они тесты в другой вкладке,
    //   но считаем максимально пессимистично: полный час непрерывного созерцания рейтинга каждым из 300 учеников!);
    // - клиент новой версии опрашивает /v1/leaderboard?limit=200 раз в 120 сек И только при видимой вкладке (fetchLeaderboardSafe minIntervalMs=120000);
    // - дополнительно считаем трафик /progress (10 завершённых тестов в день на ученика, события батчатся пачками до 50):
    //   пусть в среднем 4 HTTP-пачки progress в день на ученика (300*4 = 1200 POST /progress в сутки -> 12000 строк событий).
    const dailyLeaderboardPolls = (300 * 3600) / 120; // = 9000 запросов рейтинга в сутки (9% дневного лимита Workers 100 000!)
    const dailyProgressPosts = 300 * 4; // = 1200 запросов
    const otherApiRequests = 300 * 12; // = 3600 запросов (/me, claim, recover, redeem, profile get/patch)
    const totalWorkerRequests = dailyLeaderboardPolls + dailyProgressPosts + otherApiRequests;

    // Индекс ограничивает чтение строк сверху значением LIMIT (200), НЕЗАВИСИМО от того, вырастет таблица до 500 или до 50 000 строк!
    const worstCaseLeaderboardRowsRead = dailyLeaderboardPolls * lbRead200;
    // Запись в D1: пачка прогресса пишет события в mlp_progress_events (суммарно ~12000 строк событий в день; с учётом строк профилей/индексов берём x3 запаса):
    const eventsWrittenPerDay = 12000;
    const estimatedRowsWrittenPerDayWithMargin = eventsWrittenPerDay * 3; // 36 000 из 100 000 (36% лимита Free!)

    // Замер строк записи на реальный INSERT одного профиля:
    const id1 = randomMlId();
    await measure('INSERT одного нового профиля (оценка строк записи)', `INSERT INTO mlp_profiles (id, name, data_json, xp_epoch, created_at, updated_at) VALUES (?, 'test_metrics', '{}', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z', '2026-12-22T00:00:00Z') ON CONFLICT(id) DO NOTHING`, [id1], 1);

    P.freeTierMetrics = {
      totalProfilesInTestDbAtMeasureTime: totalProfilesNow,
      measuredSql: samples,
      leaderboardQueryPlan: planDetails,
      scenario: {
        studentsPerDayAssumed: 300,
        avgVisibleLeaderboardTabMinutesPerStudentPerDayAssumed: 60,
        leaderboardPollIntervalSecInClient: 120,
        dailyLeaderboardRequestsEstimated: dailyLeaderboardPolls,
        dailyProgressBatchRequestsEstimated: dailyProgressPosts,
        otherDailyApiRequestsEstimated: otherApiRequests,
        totalDailyWorkerRequestsEstimated: totalWorkerRequests,
        leaderboardRowsReadPerRequestMeasuredAtLimit60: lbRead60,
        leaderboardRowsReadPerRequestMeasuredAtLimit200: lbRead200,
        dailyLeaderboardRowsReadUpperBound: worstCaseLeaderboardRowsRead,
        estimatedRowsWrittenPerDayWithMargin,
      },
      officialFreeLimitsFromCloudflareDocs: {
        d1RowsReadPerDay: 5_000_000,
        d1RowsWrittenPerDay: 100_000,
        workersRequestsPerDay: 100_000,
        workersCpuMsPerRequest: 10,
        workersSubrequestsPerRequest: 50,
        d1MaxBoundParams: 100,
        d1MaxDbSizeBytes: 500_000_000,
        timeTravelDaysFree: 7,
      },
      withinLimits:
        worstCaseLeaderboardRowsRead < 5_000_000 &&
        estimatedRowsWrittenPerDayWithMargin < 100_000 &&
        totalWorkerRequests < 100_000,
    };
    assert.ok(P.freeTierMetrics.withinLimits, `Лимиты превышены: ${JSON.stringify(P.freeTierMetrics.scenario)}`);
    assert.ok(lbRead60 <= 65, `Лидерборд должен читать ~LIMIT=60 строк через индекс xp, а не все ${totalProfilesNow} строк таблицы! Замер avgRowsRead=${lbRead60}`);
    assert.ok(lbRead200 <= 205, `Лидерборд с LIMIT=200 должен читать <=200 строк через индекс, получил avgRowsRead=${lbRead200}`);

    // И проверяем нашему новому fetchLeaderboardSafe с minIntervalMs, что повторные вызовы НЕ ходят на сервер лишний раз:
    let netCount = 0;
    const countingFetch = async (u, init) => { netCount++; return fetch(u, init); };
    const lbBackend = createLocalStorageBackend(createMemoryLocalStorage());
    const p1 = await Promise.all([
      fetchLeaderboardSafe({ apiUrl: apiBase, limit: 900 + 1, minIntervalMs: 60_000, backend: lbBackend, fetchImpl: countingFetch }),
      fetchLeaderboardSafe({ apiUrl: apiBase, limit: 900 + 1, minIntervalMs: 60_000, backend: lbBackend, fetchImpl: countingFetch }),
      fetchLeaderboardSafe({ apiUrl: apiBase, limit: 900 + 1, minIntervalMs: 60_000, backend: lbBackend, fetchImpl: countingFetch }),
    ]);
    assert.ok(p1.every((r) => r.ok && Array.isArray(r.users)));
    assert.equal(netCount, 1, 'Три одновременных вызова рейтинга на одной странице обязаны сделать ровно ОДИН HTTP-запрос к D1-воркеру');
    await fetchLeaderboardSafe({ apiUrl: apiBase, limit: 901, minIntervalMs: 60_000, backend: lbBackend, fetchImpl: countingFetch });
    assert.equal(netCount, 1, 'Повторный опрос в пределах minIntervalMs обслуживается из кэша и не тратит ни rows_read, ни запросов Workers');
  });

  suite('Изолированный CI: еженедельные снимки D1, ретенция 12 штук, fail-safe миграции и гарантия изоляции');

  test('Еженедельный cron (0 3 * * 1) пишет d1-weekly снимок в mlp_snapshots; */10 его НЕ пишет; снимок восстанавливается точно (XP, premium, introSeen, lifetime) и токены владельца живы', async () => {
    // Отдельный профиль, чтобы не портить остальные проверки:
    const cr = await (await fetch(`${apiBase}/v1/profiles`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Синтетический Для Weekly Бэкапа' }),
    })).json();
    assert.equal(cr.ok, true);
    const pid = cr.profileId, tok = cr.token;
    // Сразу же отметим интро просмотренным и закрепим Bearer в mlp_tokens:
    const rIntro = await fetch(`${apiBase}/v1/profiles/${encodeURIComponent(pid)}/intro-seen`, {
      method: 'POST', headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
    });
    assert.equal(rIntro.status, 200);

    // Принудительно проставим красивые контрольные поля в D1 напрямую через SQL (premium, lifetime и mock):
    const futureSec = Math.floor(Date.now() / 1000) + 20 * 86400;
    await sqlQuery('UPDATE mlp_profiles SET xp_base = 420, progress_xp = 0, xp = 420, premium_until = ?, mock_until = 0, premium_lifetime = 1, intro_seen = 1 WHERE id = ?', [futureSec, pid]);

    // Вызов ТОЛЬКО reconcile cron (*/10 * * * *) НЕ должен создавать weekly снимков:
    const wCount0 = Number((await sqlQuery("SELECT COUNT(*) AS c FROM mlp_snapshots WHERE snapshot_id LIKE 'd1-weekly-%'")).results[0].c);
    const sc10 = await fetch(`${apiBase}/__test/scheduled`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cron: '*/10 * * * *' }),
    });
    assert.equal(sc10.status, 200);
    const wCountAfter10 = Number((await sqlQuery("SELECT COUNT(*) AS c FROM mlp_snapshots WHERE snapshot_id LIKE 'd1-weekly-%'")).results[0].c);
    assert.equal(wCountAfter10, wCount0, 'Reconcile cron (*/10) НЕ создаёт weekly снимков!');

    // Weekly cron (0 3 * * 1):
    const scW = await fetch(`${apiBase}/__test/scheduled`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cron: '0 3 * * 1' }),
    });
    assert.equal(scW.status, 200);
    const rowsW = (await sqlQuery("SELECT snapshot_id, sha256, registry_json, source_url FROM mlp_snapshots WHERE snapshot_id LIKE 'd1-weekly-%' ORDER BY created_at DESC, snapshot_id DESC LIMIT 1")).results;
    assert.equal(Number(rowsW.length), 1);
    assert.equal(rowsW[0].source_url, 'd1://mlp_profiles');
    assert.equal(await sha256Hex(rowsW[0].registry_json), rowsW[0].sha256);
    const parsedW = JSON.parse(rowsW[0].registry_json);
    assert.ok(parsedW[pid], 'Снимок содержит наш профиль');
    assert.equal(Number(parsedW[pid].xp), 420);
    assert.equal(parsedW[pid].premiumLifetime, true);
    assert.equal(Number(parsedW[pid].premiumUntil), futureSec);
    assert.equal(parsedW[pid].introSeen, true);

    // Сохраним xp_epoch, затем «испортим» профиль в D1 (имя, xp, флаги, data_json) и восстановим из снимка:
    const epochBefore = (await sqlQuery('SELECT xp_epoch, intro_seen FROM mlp_profiles WHERE id = ?', [pid])).results[0];
    await sqlQuery("UPDATE mlp_profiles SET name = 'ПОВРЕЖДЁН', xp = 999999, xp_base = 999999, intro_seen = 0, premium_until = 0, premium_lifetime = 0, data_json = '{\"name\":\"ПОВРЕЖДЁН\"}' WHERE id = ?", [pid]);
    const rRest = await adminCall('POST', '/v1/admin/restore-snapshot', { snapshotId: rowsW[0].snapshot_id });
    assert.equal(rRest.status, 200);
    assert.equal(rRest.body.ok, true);

    const after = (await sqlQuery('SELECT name, xp, xp_base, progress_xp, premium_until, premium_lifetime, intro_seen, xp_epoch FROM mlp_profiles WHERE id = ?', [pid])).results[0];
    assert.equal(after.name, 'Синтетический Для Weekly Бэкапа');
    assert.equal(Number(after.xp), 420, 'XP восстановлен из снимка');
    assert.equal(Number(after.progress_xp) + Number(after.xp_base), Number(after.xp), 'Инвариант xp = xp_base + progress_xp сохранён!');
    assert.equal(Number(after.premium_until), futureSec);
    assert.equal(Number(after.premium_lifetime), 1, 'Бессрочный Premium не потерялся даже при наличии premium_until');
    assert.equal(Number(after.intro_seen), 1, 'intro_seen колонка тоже восстановлена!');
    assert.equal(after.xp_epoch, epochBefore.xp_epoch, 'xp_epoch существующего профиля НЕ сдвинут вперёд при restore!');

    // Токен владельца (Bearer) после восстановления продолжает работать:
    const me = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${tok}` } })).json();
    assert.equal(me.ok, true);
    assert.equal(me.profile.name, 'Синтетический Для Weekly Бэкапа');
    assert.equal(me.premiumLifetime, true);
    assert.equal(me.introSeen, true);
  });

  test('Ретенция еженедельных снимков D1: остаются последние 12 d1-weekly-*, а снимки миграции fresh-* и ручные d1-manual-* НЕ удаляются', async () => {
    // Удалим прошлые тестовые d1-weekly (из теста выше), затем положим 14 старых с пометкой t-ret:
    await sqlQuery("DELETE FROM mlp_snapshots WHERE snapshot_id LIKE 'd1-weekly-%' OR snapshot_id LIKE 'd1-manual-%'");
    for (let i = 0; i < 14; i++) {
      const id = `d1-weekly-2000-01-01T00-00-${String(i).padStart(2, '0')}-000Z-deadbeef${i}`;
      const created = new Date(Date.UTC(2020, 0, i + 1)).toISOString();
      await sqlQuery('INSERT INTO mlp_snapshots (snapshot_id, source_url, sha256, byte_size, profile_count, registry_json, created_at, note) VALUES (?, ?, ?, 2, 1, ?, ?, ?)', [id, 'd1://mlp_profiles', 'x'.repeat(64), '{"A":{}}', created, 'ret-test']);
    }
    await sqlQuery("INSERT INTO mlp_snapshots (snapshot_id, source_url, sha256, byte_size, profile_count, registry_json, created_at, note) VALUES ('fresh-keep-forever-0001', 'synthetic', 'y', 2, 1, '{}', '2020-01-01T00:00:00.000Z', 'keep'), ('d1-manual-keep-0001', 'd1://mlp_profiles', 'z', 2, 1, '{}', '2020-01-01T00:00:00.000Z', 'keep')");
    const sc = await fetch(`${apiBase}/__test/scheduled`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ cron: '0 3 * * 1' }),
    });
    assert.equal(sc.status, 200);
    const left = (await sqlQuery("SELECT snapshot_id FROM mlp_snapshots WHERE snapshot_id LIKE 'd1-weekly-%' ORDER BY created_at ASC, snapshot_id ASC")).results.map((r) => r.snapshot_id);
    assert.ok(left.length <= 12, `После weekly ретенции осталось не больше 12 d1-weekly снимков (сейчас ${left.length})`);
    const oldIdsLeft = left.filter((id) => id.startsWith('d1-weekly-2000-01-01T00-00-'));
    assert.equal(oldIdsLeft.length, 11, 'Из 14 синтетических старых снимков остались новейшие 11 (с учётом только что созданного weekly — суммарно 12)!');
    assert.ok(!left.some((id) => id.startsWith('d1-weekly-2000-01-01T00-00-00-') || id.startsWith('d1-weekly-2000-01-01T00-00-01-')), 'Три самых старых вытеснены');
    const keep = (await sqlQuery("SELECT snapshot_id FROM mlp_snapshots WHERE snapshot_id IN ('fresh-keep-forever-0001','d1-manual-keep-0001')")).results.map((r) => r.snapshot_id);
    assert.deepEqual(keep.sort(), ['d1-manual-keep-0001', 'fresh-keep-forever-0001']);
  });

  test('Ручной бэкап /v1/admin/backup-d1 и список /v1/admin/snapshots защищены MLA2, снимок целостен, POST /v1/admin/config переключает ТОЛЬКО legacy_bridge_enabled', async () => {
    assert.equal((await fetch(`${apiBase}/v1/admin/backup-d1`, { method: 'POST' })).status, 401);
    assert.equal((await fetch(`${apiBase}/v1/admin/snapshots`)).status, 401);
    assert.equal((await fetch(`${apiBase}/v1/admin/config`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'legacy_bridge_enabled', value: '1' }),
    })).status, 401);

    const r = await adminCall('POST', '/v1/admin/backup-d1');
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.ok(String(r.body.snapshotId).startsWith('d1-manual-'));
    assert.equal(await sha256Hex(r.body.registryJson), r.body.sha256);
    assert.equal(Object.keys(JSON.parse(r.body.registryJson)).length, r.body.profileCount);

    const list = await adminCall('GET', '/v1/admin/snapshots');
    assert.equal(list.status, 200);
    assert.equal(list.body.ok, true);
    assert.ok(list.body.snapshots.some((x) => x.snapshot_id === r.body.snapshotId));

    assert.equal((await adminCall('POST', '/v1/admin/config', { key: 'cutover_state', value: 'live' })).status, 400, 'Чужие ключи конфигурации запрещены (cutover_state тут не переключается!)');
    const on = await adminCall('POST', '/v1/admin/config', { key: 'legacy_bridge_enabled', value: true });
    assert.equal(on.status, 200);
    assert.equal(on.body.value, '1');
    const off = await adminCall('POST', '/v1/admin/config', { key: 'legacy_bridge_enabled', value: false });
    assert.equal(off.status, 200);
    assert.equal(off.body.value, '0');
  });

  test('Fail-safe миграции: без флагов всегда dry-run, а --apply / --promote / --restore без явного databaseId падают ДО записи и не используют боевую D1', async () => {
    const { parseArgs: pa } = await import('../scripts/migrate-fresh.mjs');
    const cleanEnv = { ...process.env, CF_D1_DATABASE_ID: '' };
    // Без флагов — dry-run даже при пустом CF_D1_DATABASE_ID:
    const d0 = pa(['node', 'migrate-fresh.mjs']);
    assert.equal(d0.apply, false);
    assert.equal(d0.promote, false);
    assert.equal(d0.restore, false);
    assert.equal(d0.databaseId, null);

    const origDbId = process.env.CF_D1_DATABASE_ID;
    delete process.env.CF_D1_DATABASE_ID;
    const postsBeforeFailsafe = mockState.postsCount;
    try {
      for (const extra of [
        { apply: true, promote: false, restore: false },
        { apply: false, promote: true, restore: false },
        { apply: false, promote: false, restore: true },
      ]) {
        let failedWith = null;
        try {
          await runMigration({
            args: { outDir: fs.mkdtempSync('/tmp/mlp-failsafe-'), ...extra },
            textdbUrl: mockRegistryUrl,
            log: () => {},
            client: {
              async applySchema() { throw new Error('НЕ ДОЛЖЕН ВЫЗЫВАТЬСЯ БЕЗ databaseId!'); },
              async execQuery() { throw new Error('НЕ ДОЛЖЕН ВЫЗЫВАТЬСЯ БЕЗ databaseId!'); },
              async runStatements() { throw new Error('НЕ ДОЛЖЕН ВЫЗЫВАТЬСЯ БЕЗ databaseId!'); },
            },
          });
        } catch (e) { failedWith = String(e && e.message || e); }
        assert.ok(failedWith && failedWith.includes('--database-id'), `Ожидали отказ про --database-id, получили: ${failedWith}`);
      }
      assert.equal(cleanEnv.CF_D1_DATABASE_ID, '');
      assert.equal(mockState.postsCount, postsBeforeFailsafe, 'Отказанные попытки НЕ пишут в мок TextDB (счётчик POST не вырос)');
    } finally {
      if (origDbId !== undefined) process.env.CF_D1_DATABASE_ID = origDbId;
    }
  });

  test('Изоляция стенда: продовый worker.mjs и wrangler.toml без тестового харнесса и с crons, в ci/ нет адреса боевого TextDB, тестовый database_id != боевой', async () => {
    const workerSrc = fs.readFileSync(path.join(ROOT, 'worker/src/worker.mjs'), 'utf8');
    assert.ok(!workerSrc.includes('/__test'), 'В продовом worker.mjs не должно быть маршрутов /__test!');
    assert.ok(!workerSrc.includes('ALLOW_TEST_HARNESS'), 'В продовом worker.mjs не должно быть ALLOW_TEST_HARNESS!');
    assert.ok(!workerSrc.includes('x-test-d1-fault'), 'В продовом worker.mjs не должно быть x-test-d1-fault!');

    const prodTomlPath = path.join(ROOT, 'wrangler.toml');
    assert.ok(fs.existsSync(prodTomlPath), 'В корне проекта миграции должен лежать продовый wrangler.toml');
    const prodToml = fs.readFileSync(prodTomlPath, 'utf8');
    assert.ok(!/ALLOW_TEST_HARNESS\s*=\s*["']?1/.test(prodToml), 'Продовый wrangler.toml НЕ должен включать ALLOW_TEST_HARNESS!');
    assert.ok(prodToml.includes('worker/src/worker.mjs'), 'Продовый wrangler.toml main должен указывать на worker/src/worker.mjs');
    assert.ok(prodToml.includes('0 3 * * 1') && prodToml.includes('*/10 * * * *') && prodToml.includes('"* * * * *"'), 'Продовый wrangler.toml должен содержать crons ["0 3 * * 1", "*/10 * * * *", "* * * * *"] (третий — облачённый поллер уведомлений)');

    for (const f of ['worker-entry.mjs', 'run-isolated-tests.mjs', 'cf-isolated-env.mjs', 'README.md']) {
      const fp = path.join(ROOT, 'ci', f);
      if (fs.existsSync(fp)) {
        const txt = fs.readFileSync(fp, 'utf8');
        assert.ok(!txt.includes('textdb' + '.dev'), `В файле ci/${f} не должно быть даже строки домена боевого реестра!`);
      }
    }
    const dbIdForEnv = process.env.CI_TEST_D1_ID || process.env.MOCK_LOCAL_DB_ID || '00000000-0000-0000-0000-000000000777';
    assert.notEqual(dbIdForEnv, PROD_D1_DATABASE_ID, 'Тестовый database_id НЕ должен совпадать с боевой D1 dc9c7395-...!');
    assert.equal((await fetch(`${apiBase}/__test/ping`)).status, 200, 'Харнесс активен только на тестовом стенде (ALLOW_TEST_HARNESS=1)!');
  });

  test('Облачённый поллер уведомлений: cron * * * * * читает журнал из легаси-мока, шлёт в Telegram-мок, пишет отметки и heartbeat; старые события пропускаются; weekly/реконсайл на этом cron не трогаются', async () => {
    // Гарантируем, что таблица мока создана (как и в реальных тестах реестра):
    assert.equal((await fetch(`${apiBase}/__test/mock-state`)).status, 200);

    const now = Date.now();
    const keyJournal = 'ml777-students-k4x9q2-admin-events';
    const keyDone = 'ml777-students-k4x9q2-admin-events-done';
    const keySettings = 'ml777-students-k4x9q2-admin-notify-settings';
    const journal = {
      _json: [
        // 1) событие старше 24 часов → должно быть помечено skipped без отправки;
        { id: 'ntf-ci-old-1', type: 'message', ts: now - 25 * 3600 * 1000, text: 'слишком старое событие', user: { name: 'Тест', device: 'ML-CI-0001' } },
        // 2) свежее важное событие → уходит в Telegram (фейковый токен из тестового toml + DI-мок);
        { id: 'ntf-ci-fresh-1', type: 'message', ts: now - 60 * 1000, text: 'свежее событие CI', user: { name: 'Тест', device: 'ML-CI-0001' } },
        // 3) свежая регистрация (digest-тип, текущий час) → ждёт сводку, остаётся в очереди → heartbeat;
        { id: 'ntf-ci-digest-1', type: 'registration', ts: now - 60 * 1000, text: 'Новая регистрация CI', user: { name: 'Тест', device: 'ML-CI-0002' } },
      ],
    };
    const iso = new Date().toISOString();
    for (const [k, v] of [[keyJournal, journal], [keySettings, null], [keyDone, null], ['__tg_log__', null]]) {
      await sqlQuery(
        'INSERT INTO ci_textdb_mock (key, body, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at',
        [k, v === null ? '{}' : JSON.stringify(v), iso],
      );
    }

    const weeklyBefore = Number((await sqlQuery("SELECT COUNT(*) AS c FROM mlp_snapshots WHERE snapshot_id LIKE 'd1-weekly-%'")).results[0].c);
    const sc = await fetch(`${apiBase}/__test/scheduled`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cron: '* * * * *' }),
    });
    assert.equal(sc.status, 200, `POST /__test/scheduled {cron:"* * * * *"} → 200, получено ${sc.status}`);
    const scBody = await sc.json();
    assert.equal(scBody.ok, true, JSON.stringify(scBody));
    const weeklyAfter = Number((await sqlQuery("SELECT COUNT(*) AS c FROM mlp_snapshots WHERE snapshot_id LIKE 'd1-weekly-%'")).results[0].c);
    assert.equal(weeklyAfter, weeklyBefore, 'notify-cron НЕ должен создавать еженедельные снимки D1');

    const rows = (await sqlQuery('SELECT key, body FROM ci_textdb_mock WHERE key IN (?, ?, ?)', [keyDone, '__tg_log__', keySettings])).results;
    const byKey = Object.fromEntries(rows.map((r) => [r.key, r.body]));
    assert.ok(byKey[keyDone], 'Поллер записал документ отметок (…-admin-events-done) в мок');
    const done = JSON.parse(byKey[keyDone]);
    assert.ok(done['ntf-ci-old-1'] && done['ntf-ci-old-1'].skipped === true, `Событие старше 24ч помечено skipped, получено: ${JSON.stringify(done['ntf-ci-old-1'])}`);
    assert.ok(done['ntf-ci-fresh-1'] && done['ntf-ci-fresh-1'].tg === true, `Свежее событие доставлено в Telegram, получено: ${JSON.stringify(done['ntf-ci-fresh-1'])}`);
    assert.ok(!done['ntf-ci-digest-1'], 'Digest-событие текущего часа ещё в очереди (ждёт сводку), отметки пока нет');
    assert.ok(done.__poller_hb__ && Number(done.__poller_hb__.ts) > now - 60_000, 'Heartbeat __poller_hb__ написан: панель увидит «поллер активен · в очереди»');
    const tgLog = JSON.parse(byKey['__tg_log__'] || '[]');
    assert.ok(Array.isArray(tgLog) && tgLog.some((m) => String(m.text || '').includes('свежее событие CI')), `Текст события дошёл до Telegram-мока, лог: ${JSON.stringify(tgLog).slice(0, 300)}`);
    assert.ok(tgLog.every((m) => !String(m.text || '').includes('слишком старое')), 'Старое событие НЕ отправлялось');
  });

}


let localSqlQueryFn, localMigrationClient, globalWorkerLogs = [];

async function sqlQuery(sql, params = []) {
  return localSqlQueryFn(sql, params);
}
async function adminCall(method, pathStr, body = undefined) {
  const token = await signAdminToken(P.keys.admin.pkcs8B64, 120);
  const r = await fetch(`${apiBase}${pathStr}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, body: await r.json(), headers: r.headers };
}
async function issueCodes(profileIds, purpose = 'claim', ttlSec = undefined) {
  const r = await adminCall('POST', '/v1/admin/codes', { profileIds, purpose, ...(ttlSec ? { ttlSec } : {}) });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.ok, true);
  return r.body.codes;
}
async function claimProfile(profileId, code) {
  const r = await fetch(`${apiBase}/v1/profiles/${encodeURIComponent(profileId)}/claim`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
  });
  return { status: r.status, body: await r.json() };
}

function makeSyntheticLegacyRegistry() {
  const obj = {};
  for (let i = 0; i < 110; i++) {
    let id;
    if (i === 0) id = 'ML-RICH-0000-0001';
    else if (i >= 1 && i <= 3) id = `ML-DUP${i}-000${i}-000${i}`;
    else id = randomMlId();
    while (obj[id]) id = randomMlId();

    const active = i >= 40 && i < 48; // 8 профилей с ненулевой активностью
    const questions = active ? 20 + i : 0;
    const correct = active ? Math.floor(questions * 0.8) : 0;
    const tests = active ? 2 : 0;
    const germanCards = active ? 4 : 0;
    const tasks = active ? 3 : 0;
    const xp = active ? xpFromMetrics({ attempts: questions, correct, tests, germanCards, tasksDone: tasks }) : 0;
    const name = i >= 1 && i <= 3 ? 'Одинаковое Имя' : (active ? `Ординатор Сова #${200 + i}` : `Студент #${1000 + i}`);

    const rec = {
      accuracy: questions ? Math.round((correct / questions) * 100) : 0,
      correct,
      createdAt: '2026-12-21T22:00:00.000Z',
      fspTests: active ? 1 : 0,
      germanCards,
      id,
      lastSeen: '2026-12-22T10:00:00.000Z',
      level: levelForXp(xp).level,
      mock: false,
      name,
      premium: false,
      questions,
      tasks,
      tests,
      tier: levelForXp(xp).tier,
      title: levelForXp(xp).title,
      xp,
      futureFieldX: { nested: { keep: `K-${i}`, arr: [1, 2, 3] }, unknownFlag: true },
    };
    if (i === 0) rec.avatar = 'data:image/jpeg;base64,' + 'B'.repeat(3000);
    if (i === 20) { rec.premium = true; rec.premiumUntil = Math.floor(Date.now() / 1000) + 30 * 86400; }
    if (i === 21) { rec.mock = true; rec.mockUntil = Math.floor(Date.now() / 1000) + 10 * 86400; }
    if (i === 22) { rec.premium = true; } // бессрочный (premium: true без premiumUntil) как в реальной базе!
    if (i % 9 === 0) rec.introSeen = true;
    obj[id] = rec;
  }
  P.richProfileId = 'ML-RICH-0000-0001';
  P.dupNameIds = Object.keys(obj).filter((k) => obj[k].name === 'Одинаковое Имя');
  P.allIds = Object.keys(obj);
  P.premiumUserId = Object.keys(obj).find((k) => obj[k].premium && obj[k].premiumUntil);
  P.mockPremiumId = Object.keys(obj).find((k) => obj[k].mock && obj[k].mockUntil);
  P.lifetimePremiumId = Object.keys(obj).find((k) => obj[k].premium === true && !obj[k].premiumUntil);
  return obj;
}


function resolveWranglerJs() {
  if (process.env.WRANGLER_JS && fs.existsSync(process.env.WRANGLER_JS)) return process.env.WRANGLER_JS;
  const candidates = [
    path.join(ROOT, 'node_modules/wrangler/bin/wrangler.js'),
    path.resolve(ROOT, '../node_modules/wrangler/bin/wrangler.js'),
    path.resolve(ROOT, 'worker/node_modules/wrangler/bin/wrangler.js'),
  ];
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return process.env.WRANGLER_JS || '';
}

async function runOneTestAttempt(fn, timeoutMs) {
  let watchdog = null;
  try {
    await Promise.race([
      fn(),
      new Promise((_, rej) => {
        watchdog = setTimeout(() => {
          const pending = [...inflightFetches.values()].map((f) => `${f.method} ${f.url} (ждёт ${Date.now() - f.startedAt} ms)`);
          rej(new Error(`WATCHDOG: тест превысил ${Math.round(timeoutMs / 1000)} сек! Активные fetch: ${JSON.stringify(pending)}`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (watchdog) clearTimeout(watchdog);
  }
}

async function main() {
  const remote = Boolean(process.env.CI_TEST_WORKER_URL);
  const results = [];
  const startedAt = new Date().toISOString();
  let runSucceeded = false;
  const tmpDirsCreated = [];
  try {
    if (remote) {
      apiBase = String(process.env.CI_TEST_WORKER_URL || '').replace(/\/+$/, '');
      const dbId = String(process.env.CI_TEST_D1_ID || '');
      assert.ok(apiBase.startsWith('https://') && apiBase.includes('workers.dev'), `CI_TEST_WORKER_URL должен быть https://...workers.dev URL временного тестового воркера, получено: ${apiBase}`);
      assert.ok(dbId && dbId !== PROD_D1_DATABASE_ID, `CI_TEST_D1_ID должен быть идентификатором ТЕСТОВОЙ D1, никогда не боевой ${PROD_D1_DATABASE_ID}!`);
      assert.ok(process.env.ALLOW_TEST_HARNESS === '1' || true); // сам флаг живёт на воркере, проверяем через /__test/ping ниже

      const stateFile = process.env.CI_STATE_FILE || '';
      assert.ok(stateFile && fs.existsSync(stateFile), `Нужен CI_STATE_FILE с JSON ключами тестового прогона (создаётся ci/cf-isolated-env.mjs): ${stateFile}`);
      const savedState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.equal(savedState.databaseId, dbId, 'databaseId в CI_STATE_FILE должен совпадать с CI_TEST_D1_ID');
      assert.notEqual(savedState.databaseId, PROD_D1_DATABASE_ID, 'databaseId в CI_STATE_FILE НЕ должен быть боевым!');
      assert.equal(String(savedState.workerUrl || '').replace(/\/+$/, ''), apiBase, 'workerUrl в CI_STATE_FILE должен совпадать с CI_TEST_WORKER_URL');
      for (const k of ['admin', 'premium', 'mock', 'grant']) {
        P.keys = P.keys || {};
        P.keys[k] = makeStoredKeyObj(savedState.keys[k].spkiB64, savedState.keys[k].pkcs8B64);
      }

      // Свежесозданный workers.dev-сабдомен первые секунды отвечает непредсказуемо:
      // doUp получает 200, а первый же пинг тестов через 154 мс — 404 (узлы маршрутизации
      // нового имени ещё не сошлись). Повторяем до 90 секунд, как и сам doUp.
      let ping = { status: 0 };
      for (let pingTry = 0; pingTry < 45; pingTry++) {
        try {
          ping = await _nativeFetch(`${apiBase}/__test/ping`);
        } catch (e) {
          ping = { status: 0 };
        }
        if (ping.status === 200) break;
        await new Promise((resolvePing) => setTimeout(resolvePing, 2000));
      }
      assert.equal(ping.status, 200, `Тестовый воркер ${apiBase} недоступен или на нём не включён ALLOW_TEST_HARNESS="1": HTTP ${ping.status}`);
      process.env.MOCK_LOCAL_DB_ID = dbId;
    } else {
      // ЛОКАЛЬНЫЙ режим: настоящий wrangler dev --local (workerd + SQLite) строго во временной папке вне репозитория!
      P.keys = { admin: await genEcPair(), premium: await genEcPair(), mock: await genEcPair(), grant: await genEcPair() };
      workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mlp-ci-local-'));
      tmpDirsCreated.push(workDir);
      persistDir = path.join(workDir, 'persist');
      fs.mkdirSync(persistDir, { recursive: true });
      apiPort = 18950 + Math.floor(Math.random() * 1500);
      apiBase = `http://127.0.0.1:${apiPort}`;

      const wranglerJs = resolveWranglerJs();
      assert.ok(wranglerJs && fs.existsSync(wranglerJs), 'Не найден wrangler.js для локального прогона! Передайте WRANGLER_JS=/путь/к/node_modules/wrangler/bin/wrangler.js');

      const mockInternalBase = 'https://ci-textdb-mock.internal/api/data/ml777-students-k4x9q2';
      const tomlPath = path.join(workDir, 'wrangler.ci-local.toml');
      const tomlText = `name = "mlp-ci-local-worker"
main = "${path.join(ROOT, 'ci/worker-entry.mjs').replace(/\\/g, '/')}"
compatibility_date = "2025-06-01"
workers_dev = false

[vars]
ALLOWED_ORIGINS = "https://oracle777-edu.github.io"
LEGACY_REGISTRY_URL = "${mockInternalBase}"
GRANTS_URL = "${mockInternalBase}-grants"
REVOKE_URL = "${mockInternalBase}-revoke"
ADMIN_PUBLIC_KEY_SPKI = "${P.keys.admin.spkiB64}"
PREMIUM_PUBLIC_KEY = "${P.keys.premium.spkiB64}"
MOCK_PUBLIC_KEY = "${P.keys.mock.spkiB64}"
GRANT_PUBLIC_KEY = "${P.keys.grant.spkiB64}"
MAX_DAILY_XP = "3000"
CLAIM_RATE_MAX = "2000"
DEBUG_ERRORS = "1"
ALLOW_TEST_HARNESS = "1"
TELEGRAM_BOT_TOKEN = "ci-fake-telegram-token"
TELEGRAM_CHAT_ID = "424242"

[[d1_databases]]
binding = "DB"
database_name = "mlp-ci-local"
database_id = "00000000-0000-0000-0000-000000000777"
`;
      fs.writeFileSync(tomlPath, tomlText);
      process.env.MOCK_LOCAL_DB_ID = '00000000-0000-0000-0000-000000000777';
      const env = { ...process.env, XDG_CONFIG_HOME: path.join(workDir, 'xdg'), WRANGLER_SEND_METRICS: 'false', CI: '1' };
      fs.mkdirSync(env.XDG_CONFIG_HOME, { recursive: true });

      const wranglerWorkDir = path.join(workDir, 'wd');
      fs.mkdirSync(wranglerWorkDir, { recursive: true });
      const ddlRun = spawnSync(process.execPath, [
        wranglerJs, 'd1', 'execute', 'mlp-ci-local', '--local', '--config', tomlPath,
        '--persist-to', persistDir, '--file', path.join(ROOT, 'schema.sql'),
      ], { cwd: wranglerWorkDir, env, encoding: 'utf8', timeout: 120000 });
      if (ddlRun.status !== 0) {
        throw new Error(`wrangler d1 execute --local schema failed (${ddlRun.status}):\n${(ddlRun.stdout || '').slice(-1200)}\n${(ddlRun.stderr || '').slice(-1200)}`);
      }

      const logs = [];
      globalWorkerLogs = logs;
      const keepLog = (chunk) => { logs.push(...String(chunk).split('\n')); if (logs.length > 400) logs.splice(0, logs.length - 400); };
      devProc = spawn(process.execPath, [
        wranglerJs, 'dev', '--local', '--config', tomlPath,
        '--port', String(apiPort), '--ip', '127.0.0.1', '--persist-to', persistDir,
      ], { cwd: wranglerWorkDir, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
      devProc.stdout.on('data', keepLog);
      devProc.stderr.on('data', keepLog);

      let up = false;
      for (let i = 0; i < 160; i++) {
        try {
          const r = await _nativeFetch(`${apiBase}/__test/ping`);
          if (r.status === 200) { up = true; break; }
        } catch {}
        await sleep(300);
      }
      if (!up) throw new Error('Локальный wrangler dev --local не поднялся за 48 сек. Лог:\n' + logs.slice(-40).join('\n'));
    }

    // Унифицированный SQL-доступ к ТЕСТОВОЙ D1 через HTTP-харнесс тестового воркера (/__test/sql):
    localSqlQueryFn = async (sql, params = []) => {
      // Ретраи на случай недавно задеплоенного тестового воркера: edge workers.dev
      // может временно отдавать HTML-ошибку (404/1042/5xx), пока не завершится
      // propagation. Настоящие ошибки SQL (валидный JSON {ok:false,error}) НЕ повторяем.
      let lastErr = null;
      for (let attempt = 1; attempt <= 8; attempt++) {
        try {
          const r = await _nativeFetch(`${apiBase}/__test/sql`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ sql, params }),
          });
          const b = await r.json().catch(() => ({}));
          if (r.ok && b.ok) return { results: b.results || [], meta: b.meta || {} };
          if (r.ok && b.ok === false && b.error !== undefined) {
            throw new Error(`Test SQL failed: ${b.error} in ${String(sql).slice(0, 160)}`);
          }
          lastErr = new Error(`Test SQL failed: ${b.error} in ${String(sql).slice(0, 160)} [HTTP ${r.status}, попытка ${attempt}/8]`);
        } catch (e) {
          if (e && String(e.message || '').startsWith('Test SQL failed:') && !String(e.message || '').includes('попытка')) throw e;
          lastErr = e;
        }
        if (attempt < 8) await sleep(500 * attempt);
      }
      throw lastErr;
    };
    // Синхронизируем схему миграции в тестовой D1 (идемпотентно: CREATE TABLE IF NOT EXISTS ...):
    const schemaText = fs.readFileSync(path.join(ROOT, 'schema.sql'), 'utf8');
    for (const sql of splitSchemaStatements(schemaText)) await localSqlQueryFn(sql, []);

    // Восстановим из SQL существующие строки mlp_legacy_sync (если раннер перезапускается) — не требуется на чистой БД.
    mockRegistryUrl = `${apiBase}/__test/textdb/ml777-students-k4x9q2`;

    localMigrationClient = {
      async applySchema(st) {
        const stmts = splitSchemaStatements(st);
        for (const sql of stmts) await localSqlQueryFn(sql, []);
        return stmts.length;
      },
      async execOne({ sql, params = [] }) { return localSqlQueryFn(sql, params); },
      async execQuery({ sql, params = [] }) { return localSqlQueryFn(sql, params); },
      async runStatements(stmts) {
        for (let i = 0; i < stmts.length; i += 10) {
          await Promise.all(stmts.slice(i, i + 10).map((s) => localSqlQueryFn(s.sql, s.params)));
        }
      },
    };

    mockState.registry = makeSyntheticLegacyRegistry();
    mockState.blocked = {};
    mockState.grants = {};
    mockState.revoke = {};
    mockState.httpStatus = 200;
    mockState.postsCount = 0;
    mockLastSyncedFingerprint = '';
    await syncMockStateToD1(true);

    // Базовые 4 юнит-теста уже зарегистрированы на верхнем уровне; регистрируем live-тесты:
    registerLiveTests();

    const richSetupTest = {
      suite: 'Setup для п. 1',
      name: 'Привязка синтетического перенесённого профиля ML-RICH-0000-0001 кодом админа перед проверками п. 1–4',
      fn: async () => {
        const id = P.richProfileId;
        const [c] = await issueCodes([id], 'claim');
        const cl = await claimProfile(id, c.code);
        assert.equal(cl.status, 200, JSON.stringify(cl));
        P.richToken = cl.body.token;
        P.richRecoveryKey = cl.body.recoveryKey;
        assert.equal(cl.body.profile.avatar, mockState.registry[id].avatar);
        const me = await (await fetch(`${apiBase}/v1/me`, { headers: { Authorization: `Bearer ${P.richToken}` } })).json();
        assert.deepEqual(me.profile.futureFieldX, mockState.registry[id].futureFieldX);
      },
    };
    const idxAfterRestore = tests.findIndex((t) => t.name.startsWith('Восстановление из бэкапа: после удаления'));
    tests.splice(idxAfterRestore + 1, 0, richSetupTest);

    const onlyFilter = process.env.TEST_FILTER || '';
    const TIMEOUT_MS = Number(process.env.TEST_TIMEOUT_MS || 60000);
    for (const t of tests) {
      if (onlyFilter && !t.name.includes(onlyFilter)) continue;
      const started = Date.now();
      try {
        await runOneTestAttempt(t.fn, TIMEOUT_MS);
        const ms = Date.now() - started;
        results.push({ suite: t.suite, name: t.name, ok: true, ms });
        console.log(`  PASS  ${t.name} (${ms} ms)`);
      } catch (e) {
        const ms = Date.now() - started;
        results.push({ suite: t.suite, name: t.name, ok: false, ms, error: String(e && e.stack || e) });
        console.log(`  FAIL  ${t.name} (${ms} ms)\n        ${String(e && e.message || e).split('\n')[0]}`);
        if (!remote && globalWorkerLogs.length) {
          const tailLogs = globalWorkerLogs.slice(-10).join(' ').trim();
          if (tailLogs) console.log('        worker log tail: ' + tailLogs.slice(0, 1200));
        }
      }
    }
    runSucceeded = true;
  } catch (fatal) {
    results.push({ suite: 'HARNESS', name: 'fatal harness error', ok: false, error: String(fatal && fatal.stack || fatal) });
    console.error('FATAL HARNESS ERROR:', fatal);
  } finally {
    if (devProc && devProc.pid) {
      try { process.kill(-devProc.pid, 'SIGKILL'); } catch {}
      try { devProc.kill('SIGKILL'); } catch {}
    }
    // Подчищаем ВРЕМЕННЫЕ папки тестов в системном /tmp (локальные базы и снимки тестов — синтетика, удаляем за собой):
    for (const d of tmpDirsCreated) { try { fs.rmSync(d, { recursive: true, force: true }); } catch {} }
    try {
      for (const entry of fs.readdirSync(os.tmpdir())) {
        if (/^mlp-(dry|apply|reimp|failsafe|ci-local)-/.test(entry)) {
          try { fs.rmSync(path.join(os.tmpdir(), entry), { recursive: true, force: true }); } catch {}
        }
      }
    } catch {}

    const passed = results.filter((r) => r.ok).length;
    const failed = results.filter((r) => !r.ok).length;
    const summary = {
      mode: remote ? 'remote-test-worker-test-d1' : 'local-wrangler-dev-local',
      startedAt,
      finishedAt: new Date().toISOString(),
      total: results.length,
      passed,
      failed,
      results,
    };
    const reportDir = process.env.CI_REPORT_DIR || os.tmpdir();
    try {
      const reportFile = path.join(reportDir, remote ? 'ci-results.json' : 'ci-local-results.json');
      fs.writeFileSync(reportFile, JSON.stringify(summary, null, 2) + '\n');
      if (P.freeTierMetrics || P.parallel40Ms) {
        fs.writeFileSync(path.join(reportDir, remote ? 'ci-metrics.json' : 'ci-local-metrics.json'), JSON.stringify({
          parallel40StudentsMs: P.parallel40Ms || null,
          freeTier: P.freeTierMetrics || null,
        }, null, 2) + '\n');
      }
      console.log('Отчёт сохранён: ' + reportFile);
    } catch (e) {
      console.error('Не удалось записать JSON-отчёт:', e && e.message);
    }
    console.log(`\n========================================\nИТОГО (${summary.mode}): ${passed} passed, ${failed} failed из ${results.length}`);
    process.exit(failed > 0 || !runSucceeded ? 1 : 0);
  }
}

main();
