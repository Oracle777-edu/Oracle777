// Минимальный клиент Cloudflare D1 REST API для скриптов миграции и CI-тестов.
// Использует стандартный эндпоинт:
// POST https://api.cloudflare.com/client/v4/accounts/{account_id}/d1/database/{database_id}/query
// Тело: { sql, params } (позиционные параметры ?).

export function stripSqlLineComments(sqlText) {
  return String(sqlText)
    .split('\n')
    .map((line) => line.replace(/--.*$/, ''))
    .join('\n');
}

export function splitSchemaStatements(schemaText) {
  const clean = stripSqlLineComments(schemaText);
  return clean
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export function createD1RestClient({
  accountId,
  databaseId,
  apiToken,
  baseUrl = 'https://api.cloudflare.com/client/v4',
  fetchImpl = (...args) => fetch(...args),
  maxRetries = 4,
  timeoutMs = 30000,
} = {}) {
  if (!accountId || !databaseId || !apiToken) {
    throw new Error('createD1RestClient: нужны accountId, databaseId и apiToken');
  }
  const endpoint = `${baseUrl.replace(/\/+$/, '')}/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;

  async function rawQueryOnce(sql, params = []) {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = null; }
    if (!res.ok || !body || body.success === false) {
      const errMsg = body && body.errors ? JSON.stringify(body.errors) : `HTTP ${res.status}: ${text.slice(0, 300)}`;
      const err = new Error(`D1 REST error: ${errMsg}`);
      err.httpStatus = res.status;
      err.d1Code = body && body.errors && body.errors[0] && body.errors[0].code;
      throw err;
    }
    const r0 = Array.isArray(body.result) ? (body.result[0] || {}) : (body.result || {});
    return {
      results: Array.isArray(r0.results) ? r0.results : (Array.isArray(r0) ? r0 : []),
      meta: r0.meta || {},
      raw: body.result,
    };
  }

  async function query(sql, params = []) {
    let lastErr = null;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        return await rawQueryOnce(sql, params);
      } catch (e) {
        lastErr = e;
        // Повторяем только временные ошибки (сеть/таймаут/429/5xx). Ошибки SQL (например constraint) сразу наружу.
        const transient = !e.httpStatus || e.httpStatus === 429 || e.httpStatus >= 500 || e.d1Code === 7500;
        if (!transient || attempt === maxRetries - 1) throw e;
        await new Promise((r) => setTimeout(r, 400 * (2 ** attempt)));
      }
    }
    throw lastErr;
  }

  // Исполнители под интерфейс shared/import-lib.mjs:
  const execOne = async ({ sql, params = [] }) => query(sql, params);
  const execQuery = async ({ sql, params = [] }) => query(sql, params);

  // Каждый INSERT профиля выполняется отдельно (с небольшим параллелизмом). Все вставки идемпотентны (ON CONFLICT ...).
  async function runStatements(stmts, concurrency = 6) {
    let idx = 0;
    const errors = [];
    const workers = Array.from({ length: Math.min(concurrency, Math.max(1, stmts.length)) }, async () => {
      while (idx < stmts.length) {
        const my = idx++;
        const s = stmts[my];
        try {
          await query(s.sql, s.params || []);
        } catch (e) {
          errors.push({ index: my, error: String(e && e.message || e) });
        }
      }
    });
    await Promise.all(workers);
    if (errors.length) {
      const err = new Error(`Ошибки записи ${errors.length} из ${stmts.length} команд в D1: ${errors[0].error}`);
      err.failures = errors;
      throw err;
    }
  }

  async function applySchema(schemaText) {
    const stmts = splitSchemaStatements(schemaText);
    for (const sql of stmts) await query(sql);
    return stmts.length;
  }

  return { query, execOne, execQuery, runStatements, applySchema, endpoint };
}
