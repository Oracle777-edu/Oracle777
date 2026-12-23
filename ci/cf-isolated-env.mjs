#!/usr/bin/env node
// Управление ИЗОЛИРОВАННЫМ временным стендом Cloudflare для проверки d1-isolated-check:
//   node ci/cf-isolated-env.mjs up   --worker-name mlp-ci-w-123 --db-name mlp-ci-test-123 --state-file /tmp/ci-state.json
//   node ci/cf-isolated-env.mjs down --state-file /tmp/ci-state.json   (также принимает явные --worker-name и --db-name)
//   node ci/cf-isolated-env.mjs self-test   (офлайн проверка предохранителей без токена и сети)
//
// ЖЁСТКИЕ ПРАВИЛА БЕЗОПАСНОСТИ (вшиты в код, проверяются дважды — и в up, и в down):
//  1. Разрешено создавать и (главное!) УДАЛЯТЬ только имена с префиксами:
//       воркер:  "mlp-ci-w-"     (никогда "mlp-api" и никакие боевые имена)
//       база D1: "mlp-ci-test-"  (никогда продовая база)
//  2. Любой database_id проверяется: это валидный UUID и ОН НЕ РАВЕН продовой D1
//     dc9c7395-12ac-4861-83cf-73227e43eaff (константа ниже). Продовый database_id не используется нигде,
//     кроме ПРОВЕРКИ ЗАПРЕТА (assertNotProdDbId / упоминание в контексте запрета).
//  3. Никаких вызовов к боевому реестру TextDB: LEGACY_REGISTRY_URL / GRANTS_URL / REVOKE_URL у тестового воркера
//     указывают на внутренний несуществующий сетевой хост ci-textdb-mock.internal, который перехватывается
//     функцией env.__legacyFetchImpl в ci/worker-entry.mjs и читает таблицу ci_textdb_mock ТЕСТОВОЙ D1.
//  4. На тестовом воркере ALLOW_TEST_HARNESS="1" и свежие синтетические ключи ECDSA P-256 (генерируются на лету на
//     время одного прогона CI; в продовые ключи он не знает и приватных боевых ключей у раннера нет).
//     Продовый wrangler.toml и продовый main (worker/src/worker.mjs) никогда не изменяются и не деплоятся этим скриптом.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

export const PROD_D1_DATABASE_ID = 'dc9c7395-12ac-4861-83cf-73227e43eaff';
export const WORKER_PREFIX = 'mlp-ci-w-';
export const DB_PREFIX = 'mlp-ci-test-';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_NAME_RE = /^[a-z0-9-]{1,63}$/;

export function assertSafeWorkerName(name) {
  const n = String(name || '');
  if (!n.startsWith(WORKER_PREFIX) || !ALLOWED_NAME_RE.test(n) || n.startsWith('mlp-api')) {
    throw new Error(`ОТКАЗ БЕЗОПАСНОСТИ: имя воркера "${n}" не соответствует обязательному префиксу "${WORKER_PREFIX}"`);
  }
  return n;
}

export function assertSafeDbName(name) {
  const n = String(name || '');
  if (!n.startsWith(DB_PREFIX) || !ALLOWED_NAME_RE.test(n)) {
    throw new Error(`ОТКАЗ БЕЗОПАСНОСТИ: имя базы D1 "${n}" не соответствует обязательному префиксу "${DB_PREFIX}"`);
  }
  return n;
}

export function assertValidNonProdDbId(id) {
  const v = String(id || '').trim();
  if (!UUID_RE.test(v)) throw new Error(`ОТКАЗ БЕЗОПАСНОСТИ: "${v}" не похож на UUID базы D1`);
  if (v.toLowerCase() === PROD_D1_DATABASE_ID.toLowerCase()) {
    throw new Error(`ОТКАЗ БЕЗОПАСНОСТИ: database_id совпадает с продовой D1 ${PROD_D1_DATABASE_ID}!`);
  }
  return v;
}

function parseCli(argv) {
  const mode = argv[2] || 'self-test';
  const out = { mode, workerName: '', dbName: '', stateFile: process.env.CI_STATE_FILE || '', workDir: '' };
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--worker-name') out.workerName = argv[++i] || '';
    else if (a === '--db-name') out.dbName = argv[++i] || '';
    else if (a === '--state-file') out.stateFile = argv[++i] || '';
    else if (a === '--work-dir') out.workDir = argv[++i] || '';
    else throw new Error(`Неизвестный аргумент: ${a}`);
  }
  if (!out.stateFile) out.stateFile = path.join(os.tmpdir(), 'mlp-ci-state-default.json');
  return out;
}

function resolveWrangler() {
  const cand = [
    process.env.WRANGLER_JS,
    path.join(ROOT, 'node_modules/wrangler/bin/wrangler.js'),
    process.env.WRANGLER_PKG_DIR ? path.join(process.env.WRANGLER_PKG_DIR, 'node_modules/wrangler/bin/wrangler.js') : '',
  ].filter(Boolean);
  for (const p of cand) if (fs.existsSync(p)) return { cmd: process.execPath, pre: [p] };
  // Иначе ищем исполняемый wrangler в PATH:
  return { cmd: 'wrangler', pre: [] };
}

function getAccountId() {
  return String(process.env.CLOUDFLARE_ACCOUNT_ID || process.env.CF_ACCOUNT_ID || '').trim();
}

function makeWenv(workDir) {
  const accountId = getAccountId();
  const token = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN;
  if (!token) throw new Error('Нужна переменная окружения CLOUDFLARE_API_TOKEN для управления тестовыми ресурсами Cloudflare');
  const xdg = path.join(workDir || os.tmpdir(), 'xdg');
  fs.mkdirSync(xdg, { recursive: true });
  const env = {
    ...process.env,
    CLOUDFLARE_API_TOKEN: token,
    XDG_CONFIG_HOME: xdg,
    WRANGLER_SEND_METRICS: 'false',
    CI: '1',
  };
  if (accountId) {
    env.CLOUDFLARE_ACCOUNT_ID = accountId;
    env.CF_ACCOUNT_ID = accountId;
  }
  return env;
}

function runWrangler(args, { cwd = ROOT, workDir, timeoutMs = 180000 } = {}) {
  const w = resolveWrangler();
  const env = makeWenv(workDir);
  const r = spawnSync(w.cmd, [...w.pre, ...args], {
    cwd, env, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024,
  });
  return { status: r.status === null ? 1 : r.status, stdout: r.stdout || '', stderr: r.stderr || '', err: r.error };
}

async function genPair() {
  const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
  const spki = Buffer.from(await crypto.subtle.exportKey('spki', kp.publicKey)).toString('base64');
  const pkcs8 = Buffer.from(await crypto.subtle.exportKey('pkcs8', kp.privateKey)).toString('base64');
  return { spkiB64: spki, pkcs8B64: pkcs8 };
}

async function resolveWorkersDevUrlFromApi(workerName, env, accountId) {
  const token = env.CLOUDFLARE_API_TOKEN;
  if (!accountId || !token) return '';
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/workers/subdomain`, {
    headers: { Authorization: `Bearer ${token}` },
  }).catch(() => null);
  if (!r || !r.ok) return '';
  const b = await r.json().catch(() => null);
  const sub = b && b.result && b.result.subdomain;
  return sub ? `https://${workerName}.${sub}.workers.dev` : '';
}

async function doUp(cli) {
  const workerName = assertSafeWorkerName(cli.workerName);
  const dbName = assertSafeDbName(cli.dbName);
  const token = process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN;
  if (!token) throw new Error('up: нужен CLOUDFLARE_API_TOKEN');
  const accountId = getAccountId();

  const workDir = cli.workDir
    ? path.resolve(cli.workDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'mlp-cf-iso-up-'));
  fs.mkdirSync(workDir, { recursive: true });
  const persistScratch = fs.mkdtempSync(path.join(os.tmpdir(), 'mlp-cf-iso-cwd-'));

  const keys = {
    admin: await genPair(),
    premium: await genPair(),
    mock: await genPair(),
    grant: await genPair(),
  };

  // 1. Создаём НОВУЮ тестовую базу D1 (никакого ручного указания существующего database_id невозможно: имя новое и с префиксом mlp-ci-test-):
  console.log(`[ci-env] Создаём временную тестовую базу D1: ${dbName}`);
  const created = runWrangler(['d1', 'create', dbName], { cwd: persistScratch, workDir });
  if (created.status !== 0) {
    throw new Error(`wrangler d1 create ${dbName} вернул ${created.status}:\n${created.stderr.slice(-1200)}\n${created.stdout.slice(-1200)}`);
  }
  const combinedOut = `${created.stdout}\n${created.stderr}`;
  let dbId = '';
  const m1 = combinedOut.match(/database_id\s*=\s*["']([^"']+)["']/i) || combinedOut.match(/"database_id"\s*:\s*"([^"]+)"/i);
  if (m1) dbId = m1[1].trim();
  if (!dbId) {
    const mUuid = combinedOut.match(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i);
    if (mUuid) dbId = mUuid[0];
  }
  assertValidNonProdDbId(dbId);
  console.log(`[ci-env] Создана ТЕСТОВАЯ D1: database_id=${dbId} (проверено: НЕ продовая)`);

  // 2. Готовим ОТДЕЛЬНЫЙ временный конфиг ТОЛЬКО для этого тестового воркера (приватных ключей в нём нет — они публичные SPKI для проверки!):
  const internalMockBase = 'https://ci-textdb-mock.internal/api/data/ml777-students-k4x9q2';
  const entryAbs = path.join(ROOT, 'ci/worker-entry.mjs').replace(/\\/g, '/');
  const tomlPath = path.join(workDir, 'wrangler.ci-isolated.toml');
  const toml = [
    `name = "${workerName}"`,
    `main = "${entryAbs}"`,
    `compatibility_date = "2025-06-01"`,
    `workers_dev = true`,
    ``,
    `[vars]`,
    `ALLOWED_ORIGINS = "https://oracle777-edu.github.io,https://ci-test.invalid"`,
    `LEGACY_REGISTRY_URL = "${internalMockBase}"`,
    `GRANTS_URL = "${internalMockBase}-grants"`,
    `REVOKE_URL = "${internalMockBase}-revoke"`,
    `ADMIN_PUBLIC_KEY_SPKI = "${keys.admin.spkiB64}"`,
    `PREMIUM_PUBLIC_KEY = "${keys.premium.spkiB64}"`,
    `MOCK_PUBLIC_KEY = "${keys.mock.spkiB64}"`,
    `GRANT_PUBLIC_KEY = "${keys.grant.spkiB64}"`,
    `MAX_DAILY_XP = "3000"`,
    `CLAIM_RATE_MAX = "2000"`,
    `DEBUG_ERRORS = "1"`,
    `ALLOW_TEST_HARNESS = "1"`,
    `TELEGRAM_BOT_TOKEN = "ci-fake-telegram-token"`,
    `TELEGRAM_CHAT_ID = "424242"`,
    ``,
    `[[d1_databases]]`,
    `binding = "DB"`,
    `database_name = "${dbName}"`,
    `database_id = "${dbId}"`,
    ``,
  ].join('\n');
  fs.writeFileSync(tomlPath, toml, 'utf8');

  // Дополнительная статическая проверка созданного конфига перед деплоем:
  assert.ok(!toml.includes(PROD_D1_DATABASE_ID), 'В тестовом wrangler-конфиге не должно быть продового database_id');

  // 3. Применяем схему к созданной ТЕСТОВОЙ базе (только её имя dbName с префиксом mlp-ci-test-!):
  console.log(`[ci-env] Применяем schema.sql к ТЕСТОВОЙ базе ${dbName} (--remote):`);
  const schemaAbs = path.join(ROOT, 'schema.sql');
  const ddl = runWrangler(['d1', 'execute', dbName, '--remote', '--yes', '--config', tomlPath, '--file', schemaAbs], {
    cwd: workDir, workDir, timeoutMs: 240000,
  });
  if (ddl.status !== 0) {
    throw new Error(`wrangler d1 execute --remote на ${dbName} вернул ${ddl.status}:\n${ddl.stderr.slice(-1500)}\n${ddl.stdout.slice(-1500)}`);
  }

  // 4. Деплоим временного тестового воркера (main = ci/worker-entry.mjs, ALLOW_TEST_HARNESS="1" — ТОЛЬКО здесь):
  console.log(`[ci-env] Деплоим временного тестового воркера: ${workerName}`);
  const dep = runWrangler(['deploy', '--config', tomlPath], { cwd: workDir, workDir, timeoutMs: 300000 });
  const depText = `${dep.stdout}\n${dep.stderr}`;
  if (dep.status !== 0) {
    throw new Error(`wrangler deploy тестового воркера вернул ${dep.status}:\n${depText.slice(-1800)}`);
  }
  const envW = makeWenv(workDir);
  let workerUrl = '';
  const mUrl = depText.match(/https:\/\/[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*\.workers\.dev\b/i);
  if (mUrl) workerUrl = mUrl[0];
  if (!workerUrl) workerUrl = await resolveWorkersDevUrlFromApi(workerName, envW, accountId);
  assert.ok(workerUrl, `Не удалось определить https://...workers.dev URL развёрнутого тестового воркера ${workerName}.\nВывод deploy:\n${depText.slice(-1200)}`);

  // 5. Ждём готовности воркера и проверяем, что тестовый харнесс на нём активен (/__test/ping -> 200):
  let ready = false;
  let lastMsg = '';
  for (let i = 0; i < 45; i++) {
    try {
      const r = await fetch(`${workerUrl}/__test/ping`, { cache: 'no-store' });
      if (r.status === 200) { ready = true; break; }
      lastMsg = `HTTP ${r.status}`;
    } catch (e) {
      lastMsg = String(e && e.message || e);
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (!ready) throw new Error(`Тестовый воркер ${workerUrl} не ответил на /__test/ping за 90 сек (${lastMsg})`);

  const state = {
    databaseId: dbId,
    databaseName: dbName,
    workerName,
    workerUrl,
    accountId: accountId || null,
    createdAt: new Date().toISOString(),
    keys, // ТОЛЬКО локальные/эфемерные ключи ЭТОГО прогона, файл хранится в $RUNNER_TEMP и удаляется при очистке runner VM.
  };
  fs.mkdirSync(path.dirname(path.resolve(cli.stateFile)), { recursive: true });
  fs.writeFileSync(path.resolve(cli.stateFile), JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  try { fs.chmodSync(path.resolve(cli.stateFile), 0o600); } catch {}
  try { fs.rmSync(persistScratch, { recursive: true, force: true }); } catch {}
  // workDir НЕ удаляем до cleanup — там лежит toml с теми же name/database_id (удобно для отладки, лежит в /tmp, не в репо).

  // Передаём значения последующим шагам GitHub Actions через $GITHUB_ENV (если мы внутри GitHub Actions):
  if (process.env.GITHUB_ENV && fs.existsSync(process.env.GITHUB_ENV)) {
    fs.appendFileSync(process.env.GITHUB_ENV, [
      `CI_TEST_WORKER_URL=${workerUrl}`,
      `CI_TEST_D1_ID=${dbId}`,
      `CI_STATE_FILE=${path.resolve(cli.stateFile)}`,
      '',
    ].join('\n'));
  }

  console.log(`[ci-env] Изолированный тестовый стенд ГОТОВ: worker=${workerName}, url=${workerUrl}, db=${dbName} (${dbId}).`);
  console.log(`[ci-env] State-файл сохранён во временный путь: ${path.resolve(cli.stateFile)} (не коммитится, содержит только ключи этого прогона).`);
}

export function collectSafeTargets(cli) {
  const workers = new Set();
  const dbs = new Set();
  let stateDbId = null;

  const stPath = cli.stateFile && fs.existsSync(cli.stateFile) ? path.resolve(cli.stateFile) : null;
  if (stPath) {
    try {
      const st = JSON.parse(fs.readFileSync(stPath, 'utf8'));
      if (st.workerName) workers.add(String(st.workerName));
      if (st.databaseName) dbs.add(String(st.databaseName));
      if (st.databaseId) stateDbId = String(st.databaseId);
    } catch (e) {
      console.error(`[ci-env] Не смогли прочитать state-файл ${stPath}: ${e && e.message}`);
    }
  }
  if (cli.workerName) workers.add(cli.workerName);
  if (cli.dbName) dbs.add(cli.dbName);
  if (process.env.CI_TEST_WORKER_NAME) workers.add(process.env.CI_TEST_WORKER_NAME);
  if (process.env.CI_TEST_D1_NAME) dbs.add(process.env.CI_TEST_D1_NAME);

  const safeWorkers = [];
  for (const w of workers) {
    try { safeWorkers.push(assertSafeWorkerName(w)); }
    catch (e) { console.error(`[ci-env] SKIP удаления воркера "${w}": ${e.message}`); }
  }
  const safeDbs = [];
  for (const d of dbs) {
    try { safeDbs.push(assertSafeDbName(d)); }
    catch (e) { console.error(`[ci-env] SKIP удаления базы "${d}": ${e.message}`); }
  }
  if (stateDbId) {
    try { assertValidNonProdDbId(stateDbId); }
    catch (e) {
      console.error(`[ci-env] ОПАСНОСТЬ: database_id из state равен продовому (${e.message}) — отменяем удаление баз по именам из этого state!`);
      return { workers: safeWorkers, dbs: [] };
    }
  }
  return { workers: [...new Set(safeWorkers)], dbs: [...new Set(safeDbs)] };
}

async function doDown(cli) {
  // down предназначен для запуска из шага `if: always()` — стараемся удалить ВСЕ цели максимально независимо.
  const targets = collectSafeTargets(cli);
  const workDir = (cli.workDir && fs.existsSync(cli.workDir)) ? cli.workDir : fs.mkdtempSync(path.join(os.tmpdir(), 'mlp-cf-iso-down-'));
  const scratchCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mlp-cf-iso-downcwd-'));
  let hadError = false;

  for (const w of targets.workers) {
    console.log(`[ci-env] Удаляем ТЕСТОВЫЙ воркер: ${w} (wrangler delete --force, CI=1)`);
    try {
      const r = runWrangler(['delete', w, '--force'], { cwd: scratchCwd, workDir, timeoutMs: 120000 });
      if (r.status !== 0) {
        console.error(`[ci-env] wrangler delete ${w} вернул ${r.status}: ${r.stderr.slice(-800)}`);
        // Не валим весь cleanup, если воркер уже удалён (not found — не ошибка для итоговой чистоты):
        if (!/not found|10009|does not exist|Could not find/i.test(r.stdout + r.stderr)) hadError = true;
      } else {
        console.log(`[ci-env] Воркер ${w} удалён.`);
      }
    } catch (e) {
      console.error(`[ci-env] Исключение при удалении воркера ${w}:`, e && e.message);
      hadError = true;
    }
  }

  for (const d of targets.dbs) {
    // Перед удалением ещё раз стопроцентно проверяем имя и префикс (defense in depth!):
    assertSafeDbName(d);
    console.log(`[ci-env] Удаляем ТЕСТОВУЮ базу D1: ${d} (wrangler d1 delete ${d} -y, CI=1)`);
    try {
      const r = runWrangler(['d1', 'delete', d, '-y'], { cwd: scratchCwd, workDir, timeoutMs: 120000 });
      if (r.status !== 0) {
        console.error(`[ci-env] wrangler d1 delete ${d} вернул ${r.status}: ${r.stderr.slice(-800)}`);
        if (!/not found|7404|does not exist|Could not find/i.test(r.stdout + r.stderr)) hadError = true;
      } else {
        console.log(`[ci-env] База ${d} удалена.`);
      }
    } catch (e) {
      console.error(`[ci-env] Исключение при удалении базы ${d}:`, e && e.message);
      hadError = true;
    }
  }

  if (process.env.CI_CLEANUP_REPORT_DIR || process.env.GITHUB_ENV) {
    // Добавляем понятный маркер в summary, если мы в Actions (без приватных данных):
    if (process.env.GITHUB_STEP_SUMMARY && fs.existsSync(process.env.GITHUB_STEP_SUMMARY)) {
      try {
        fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n### Cleanup изолированного стенда\n- Воркеры удалены (запрошено): ${targets.workers.map((w) => '`' + w + '`').join(', ') || 'не указаны'}\n- Базы D1 удалены (запрошено): ${targets.dbs.map((d) => '`' + d + '`').join(', ') || 'не указаны'}\n`);
      } catch {}
    }
  }

  // Мы НЕ считаем ошибку кодом выхода, если каждая попытка уже сделана и исключения были только «ресурс уже удалён» —
  // но чтобы заметить неудачную очистку, печатаем явное ::warning:: для GitHub Actions и возвращаем 0 только при hadError? 
  // Чтобы упавший тестовый шаг оставался главным индикатором, но и провал cleanup не скрывался: выходим с кодом 1 при реальном провале удаления,
  // а workflow помечает шаг cleanup отдельно (`if: always()`), поэтому результат прогона тестов тоже виден в шаге выше.
  try { fs.rmSync(scratchCwd, { recursive: true, force: true }); } catch {}
  if (cli.stateFile && fs.existsSync(cli.stateFile)) {
    try { fs.unlinkSync(path.resolve(cli.stateFile)); } catch {}
  }
  process.exitCode = hadError ? 1 : 0;
}

function runSelfTest() {
  // В job-level env GitHub Actions ВСЕГДА заданы CI_TEST_WORKER_NAME/CI_TEST_D1_NAME —
  // collectSafeTargets их подмешивает, и самопроверка «env не задан → план пуст» ломается
  // (AssertionError deepEqual с workers:['mlp-ci-w-<run_id>-1']). Для чистоты теста
  // логику проверяем строго с пустым окружением, восстанавливая его в finally:
  const savedWorkerNameEnv = process.env.CI_TEST_WORKER_NAME;
  const savedDbNameEnv = process.env.CI_TEST_D1_NAME;
  delete process.env.CI_TEST_WORKER_NAME;
  delete process.env.CI_TEST_D1_NAME;
  try {
    runSelfTestInner();
  } finally {
    if (savedWorkerNameEnv !== undefined) process.env.CI_TEST_WORKER_NAME = savedWorkerNameEnv;
    if (savedDbNameEnv !== undefined) process.env.CI_TEST_D1_NAME = savedDbNameEnv;
  }
}

function runSelfTestInner() {
  // 1) Допустимые синтетические тестовые имена проходят:
  assertSafeWorkerName('mlp-ci-w-12345678-1');
  assertSafeDbName('mlp-ci-test-12345678-1');
  assertValidNonProdDbId('00000000-0000-0000-0000-000000000777');
  // 2) Продовый воркер, обычные имена и произвольные имена ОТКАЗЫВАЮТСЯ:
  assert.throws(() => assertSafeWorkerName('mlp-api'), /ОТКАЗ БЕЗОПАСНОСТИ/);
  assert.throws(() => assertSafeWorkerName('some-worker'), /ОТКАЗ БЕЗОПАСНОСТИ/);
  assert.throws(() => assertSafeWorkerName(''), /ОТКАЗ БЕЗОПАСНОСТИ/);
  assert.throws(() => assertSafeDbName('mlp-students'), /ОТКАЗ БЕЗОПАСНОСТИ/);
  assert.throws(() => assertSafeDbName('prod-db'), /ОТКАЗ БЕЗОПАСНОСТИ/);
  // 3) Продовый database_id и не-UUID ОТКАЗЫВАЮТСЯ:
  assert.throws(() => assertValidNonProdDbId(PROD_D1_DATABASE_ID), /продовой/i);
  assert.throws(() => assertValidNonProdDbId('not-a-uuid'), /UUID/);
  // 4) collectSafeTargets не пускает в удаление ни продовые имена из аргументов, ни при подмене state.databaseId на продовый:
  const tmpF = path.join(os.tmpdir(), `mlp-selftest-state-${process.pid}.json`);
  fs.writeFileSync(tmpF, JSON.stringify({ workerName: 'mlp-api', databaseName: 'mlp-students', databaseId: PROD_D1_DATABASE_ID }));
  const t1 = collectSafeTargets({ stateFile: tmpF, workerName: '', dbName: '' });
  assert.deepEqual(t1, { workers: [], dbs: [] });
  fs.writeFileSync(tmpF, JSON.stringify({ workerName: 'mlp-ci-w-safe-1', databaseName: 'mlp-ci-test-safe-1', databaseId: '11111111-1111-1111-1111-111111111111' }));
  const t2 = collectSafeTargets({ stateFile: tmpF, workerName: 'mlp-api', dbName: '' });
  assert.deepEqual(t2, { workers: ['mlp-ci-w-safe-1'], dbs: ['mlp-ci-test-safe-1'] });
  fs.unlinkSync(tmpF);
  console.log('self-test OK: предохранители ci/cf-isolated-env.mjs запрещают любые операции удаления/создания над продом и пропускают только префиксы mlp-ci-w- / mlp-ci-test-.');
}

const cli = parseCli(process.argv);
if (cli.mode === 'up') {
  doUp(cli).catch((e) => { console.error('Ошибка up:', e && e.stack || e); process.exit(1); });
} else if (cli.mode === 'down') {
  doDown(cli);
} else if (cli.mode === 'self-test') {
  runSelfTest();
} else {
  console.error(`Неизвестный режим: ${cli.mode} (ожидаются up, down, self-test)`);
  process.exit(1);
}
