// Тестовая обёртка над НЕИЗМЕНЁННЫМ production worker (../worker/src/worker.mjs) для изолированного CI.
// НЕ используется в проде: продовый wrangler.toml указывает main = "worker/src/worker.mjs" напрямую.
//
// Все тестовые механизмы (и SQL-контроль тестовой D1, и x-test-d1-fault, и внутренний мок TextDB) работают ТОЛЬКО
// при env.ALLOW_TEST_HARNESS === '1'. ALLOW_TEST_HARNESS="1" выставляется исключительно у временного тестового воркера,
// созданного ci/cf-isolated-env.mjs и удаляемого через if: always().
//
// Мок TextDB хранится в отдельной таблице ci_textdb_mock ВНУТРИ ТЕСТОВОЙ D1 (таблицы mlp_* не затрагиваются).
// Воркер обращается к моку через внутренний адрес https://ci-textdb-mock.internal/... БЕЗ сетевого loopback на workers.dev
// и БЕЗ обращения к реальному https://боевой-TextDB (сеть запрещена).

import prodWorker from '../worker/src/worker.mjs';

const MOCK_HOST = 'ci-textdb-mock.internal';
const REG_KEY = 'ml777-students-k4x9q2';

let ciMockTableEnsured = false;

async function ensureMockTable(env) {
  if (ciMockTableEnsured) return;
  try {
    await env.DB.prepare('SELECT key FROM ci_textdb_mock LIMIT 1').all();
    ciMockTableEnsured = true;
  } catch {
    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS ci_textdb_mock (key TEXT PRIMARY KEY, body TEXT NOT NULL, updated_at TEXT NOT NULL)",
    ).all();
    ciMockTableEnsured = true;
  }
}

function jsonResp(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

async function readMeta(env) {
  await ensureMockTable(env);
  const r = await env.DB.prepare('SELECT body FROM ci_textdb_mock WHERE key = ?').bind('__meta__').all();
  const row = (r.results || [])[0];
  if (!row) return { httpStatus: 200, postsCount: 0 };
  try { return JSON.parse(row.body); } catch { return { httpStatus: 200, postsCount: 0 }; }
}

async function writeMeta(env, meta) {
  await ensureMockTable(env);
  await env.DB.prepare(
    'INSERT INTO ci_textdb_mock (key, body, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at',
  ).bind('__meta__', JSON.stringify(meta), new Date().toISOString()).all();
}

async function getStoredObj(env, key, fallback = {}) {
  await ensureMockTable(env);
  const r = await env.DB.prepare('SELECT body FROM ci_textdb_mock WHERE key = ?').bind(key).all();
  const row = (r.results || [])[0];
  if (!row) return fallback;
  try { return JSON.parse(row.body); } catch { return fallback; }
}

async function putStoredObj(env, key, value) {
  await ensureMockTable(env);
  await env.DB.prepare(
    'INSERT INTO ci_textdb_mock (key, body, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at',
  ).bind(key, typeof value === 'string' ? value : JSON.stringify(value), new Date().toISOString()).all();
}

// Эквивалент поведения локального мок-сервера TextDB из стенда:
// - GET на основной реестр отдаёт статус httpStatus (если != 200 — текст 'overloaded'), иначе JSON реестра;
// - POST на основной реестр сохраняет реестр и увеличивает postsCount;
// - суффиксы -blocked / -grants / -revoke хранятся под своими ключами.
async function handleMockApiKey(env, key, method, bodyText) {
  const cleanKey = String(key || '').split('/').pop() || REG_KEY;
  if (method === 'POST') {
    let parsed;
    try { parsed = JSON.parse(bodyText || 'null'); } catch { return new Response('bad json', { status: 400 }); }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return new Response('json object expected', { status: 400 });
    }
    const allowed = cleanKey === REG_KEY || cleanKey.endsWith('-blocked') || cleanKey.endsWith('-grants') || cleanKey.endsWith('-revoke')
      // Облачённый поллер уведомлений пишет отметки о доставке в легаси-документы —
      // эти же ключи читает/пишет админ-панель, мок обязан их принимать:
      || cleanKey.endsWith('-admin-events') || cleanKey.endsWith('-admin-events-done') || cleanKey.endsWith('-admin-notify-settings');
    if (!allowed) return new Response('Not Found', { status: 404 });
    await putStoredObj(env, cleanKey, parsed);
    if (cleanKey === REG_KEY) {
      const meta = await readMeta(env);
      meta.postsCount = Number(meta.postsCount || 0) + 1;
      await writeMeta(env, meta);
    }
    return new Response('OK', { status: 200, headers: { 'Content-Type': 'text/plain' } });
  }
  // GET
  const meta = await readMeta(env);
  if (cleanKey === REG_KEY && Number(meta.httpStatus) !== 200) {
    return new Response('overloaded', { status: Number(meta.httpStatus) });
  }
  const val = await getStoredObj(env, cleanKey, {});
  return new Response(JSON.stringify(val), { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } });
}

// DI fetch для моста (worker.mjs берёт legacyFetch(env) -> env.__legacyFetchImpl).
// Обслуживает ТОЛЬКО внутренний хост мока и читает ту же таблицу ci_textdb_mock в тестовой D1.
function makeInternalMockFetch(env) {
  return async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : (input && input.url) ? input.url : String(input);
    const u = new URL(urlStr);
    if (u.hostname !== MOCK_HOST) {
      // Запрещаем тестовому воркеру любые реальные обращения к боевому TextDB внутри моста!
      throw new Error(`CI isolation: bridge tried to fetch unexpected host ${u.hostname} (only ${MOCK_HOST} allowed)`);
    }
    const key = u.pathname.split('/').filter(Boolean).pop() || REG_KEY;
    const method = String((init && init.method) || (input && input.method) || 'GET').toUpperCase();
    let bodyText = '';
    if (init && init.body !== undefined && init.body !== null) {
      bodyText = typeof init.body === 'string' ? init.body : String(init.body);
    }
    return handleMockApiKey(env, key, method, bodyText);
  };
}

function makeFailingDb() {
  const boom = () => { throw new Error('D1_ERROR: database is overloaded / temporarily unavailable (simulated)'); };
  return {
    prepare() { return { bind() { return { first: boom, all: boom, run: boom, raw: boom }; } }; },
    batch: boom,
    exec: boom,
  };
}

// DI fetch Telegram API для облачённого поллера уведомлений (notify.mjs берёт
// telegramFetch(env) -> env.__notifyTgFetchImpl). Реальный api.telegram.org в CI
// НЕ трогаем: успешный «отправленным» ответам кладём тело каждого сообщения в
// ключ __tg_log__ таблицы мока, чтобы тест мог прочитать текст доставки.
function makeTelegramMockFetch(env) {
  return async (input, init = {}) => {
    const urlStr = typeof input === 'string' ? input : (input && input.url) ? input.url : String(input);
    const u = new URL(urlStr);
    if (u.hostname !== 'api.telegram.org') {
      throw new Error(`CI isolation: notify tried to fetch unexpected host ${u.hostname}`);
    }
    let body = {};
    try { body = JSON.parse(String((init && init.body) || '{}')); } catch { body = {}; }
    await ensureMockTable(env);
    const r = await env.DB.prepare('SELECT body FROM ci_textdb_mock WHERE key = ?').bind('__tg_log__').all();
    let logEntries = [];
    try { logEntries = (r.results || [])[0] ? JSON.parse((r.results || [])[0].body) : []; } catch { logEntries = []; }
    if (!Array.isArray(logEntries)) logEntries = [];
    logEntries.push({ text: String(body.text || ''), chat_id: String(body.chat_id || ''), at: new Date().toISOString() });
    await putStoredObj(env, '__tg_log__', logEntries);
    return new Response(JSON.stringify({ ok: true, result: { message_id: logEntries.length } }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  };
}

function makeIsolatedWorkerEnv(env) {
  const proxy = new Proxy(env, {
    get(target, prop) {
      if (prop === '__legacyFetchImpl') return makeInternalMockFetch(env);
      if (prop === '__notifyTgFetchImpl') return makeTelegramMockFetch(env);
      return target[prop];
    },
  });
  return proxy;
}

export default {
  async fetch(request, env, ctx) {
    const harnessOn = env.ALLOW_TEST_HARNESS === '1';
    const url = new URL(request.url);

    if (!harnessOn) {
      // Без ALLOW_TEST_HARNESS='1' тестовые инструменты полностью недоступны.
      return prodWorker.fetch(request, env, ctx);
    }

    if (url.pathname.startsWith('/__test/')) {
      try {
        if (url.pathname === '/__test/ping' && request.method === 'GET') {
          return jsonResp({ ok: true, harness: true });
        }

        if (url.pathname === '/__test/sql' && request.method === 'POST') {
          const body = await request.json().catch(() => ({}));
          // Пакетный режим для DDL/INSERT в миграции: каждая команда идёт с bind-параметрами (без подстановки в текст SQL!),
          // выполняем через db.batch чанками <= 25.
          if (Array.isArray(body.batch)) {
            const all = [];
            for (let i = 0; i < body.batch.length; i += 20) {
              const chunk = body.batch.slice(i, i + 20).map((s) =>
                env.DB.prepare(String(s.sql || '')).bind(...(Array.isArray(s.params) ? s.params : [])),
              );
              const r = await env.DB.batch(chunk);
              for (const x of r) all.push({ results: (x && x.results) || [], meta: (x && x.meta) || {} });
            }
            return jsonResp({ ok: true, results: all });
          }
          const stmt = env.DB.prepare(String(body.sql || ''));
          const r = await stmt.bind(...(Array.isArray(body.params) ? body.params : [])).all();
          return jsonResp({ ok: true, results: r.results || [], meta: r.meta || {} });
        }

        if (url.pathname === '/__test/scheduled' && request.method === 'POST') {
          const body = await request.json().catch(() => ({}));
          const cron = typeof body.cron === 'string' && body.cron ? body.cron : '*/10 * * * *';
          let scheduledPromise = Promise.resolve();
          const testEnv = makeIsolatedWorkerEnv(env);
          prodWorker.scheduled({ cron }, testEnv, { waitUntil: (p) => { scheduledPromise = Promise.resolve(p); } });
          await scheduledPromise;
          return jsonResp({ ok: true, cron });
        }

        // Чтение полного состояния мока TextDB из тестовой D1 одним запросом:
        if (url.pathname === '/__test/mock-state' && request.method === 'GET') {
          await ensureMockTable(env);
          const r = await env.DB.prepare('SELECT key, body FROM ci_textdb_mock').all();
          const map = {};
          for (const row of r.results || []) map[row.key] = row.body;
          const parse = (k, fb) => { try { return map[k] !== undefined ? JSON.parse(map[k]) : fb; } catch { return fb; } };
          const meta = parse('__meta__', { httpStatus: 200, postsCount: 0 });
          return jsonResp({
            ok: true,
            registry: parse(REG_KEY, {}),
            blocked: parse(`${REG_KEY}-blocked`, {}),
            grants: parse(`${REG_KEY}-grants`, {}),
            revoke: parse(`${REG_KEY}-revoke`, {}),
            httpStatus: Number(meta.httpStatus || 200),
            postsCount: Number(meta.postsCount || 0),
          });
        }

        // Заливка состояния мока TextDB (из памяти раннера) в таблицу ci_textdb_mock тестовой D1 одним вызовом:
        if (url.pathname === '/__test/mock-sync' && request.method === 'POST') {
          const body = await request.json().catch(() => ({}));
          await ensureMockTable(env);
          const nowIso = new Date().toISOString();
          const entries = [];
          if (body.registry !== undefined) entries.push([REG_KEY, JSON.stringify(body.registry)]);
          if (body.blocked !== undefined) entries.push([`${REG_KEY}-blocked`, JSON.stringify(body.blocked)]);
          if (body.grants !== undefined) entries.push([`${REG_KEY}-grants`, JSON.stringify(body.grants)]);
          if (body.revoke !== undefined) entries.push([`${REG_KEY}-revoke`, JSON.stringify(body.revoke)]);
          if (body.httpStatus !== undefined || body.postsCount !== undefined) {
            const prev = await readMeta(env);
            const meta = {
              httpStatus: body.httpStatus !== undefined ? Number(body.httpStatus) : Number(prev.httpStatus || 200),
              postsCount: body.postsCount !== undefined ? Number(body.postsCount) : Number(prev.postsCount || 0),
            };
            entries.push(['__meta__', JSON.stringify(meta)]);
          }
          for (let i = 0; i < entries.length; i += 20) {
            const chunk = entries.slice(i, i + 20).map(([k, v]) =>
              env.DB.prepare(
                'INSERT INTO ci_textdb_mock (key, body, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at',
              ).bind(k, v, nowIso),
            );
            if (chunk.length) await env.DB.batch(chunk);
          }
          return jsonResp({ ok: true, synced: entries.length });
        }

        // HTTP-совместимый мок TextDB для скриптов миграции (fetchFreshTextDbSnapshot -> GET url, runMigration и пр.):
        // Ожидает путь вида /__test/textdb/ml777-students-k4x9q2 (и ...-blocked, ...-grants, ...-revoke).
        if (url.pathname.startsWith('/__test/textdb/') || url.pathname === '/__test/textdb') {
          const key = url.pathname.slice('/__test/textdb/'.length) || REG_KEY;
          const bodyText = request.method === 'POST' ? await request.text() : '';
          return await handleMockApiKey(env, key, request.method, bodyText);
        }

        return jsonResp({ ok: false, error: 'test_route_not_found' }, 404);
      } catch (e) {
        return jsonResp({ ok: false, error: String(e && e.message || e) }, 400);
      }
    }

    // Обычные маршруты API продового воркера (с подменой DB при x-test-d1-fault: 1):
    if (request.headers.get('x-test-d1-fault') === '1') {
      const failingEnv = new Proxy(env, {
        get(target, prop) {
          if (prop === 'DB') return makeFailingDb();
          return target[prop];
        },
      });
      return prodWorker.fetch(request, failingEnv, ctx);
    }

    return prodWorker.fetch(request, makeIsolatedWorkerEnv(env), ctx);
  },
};
