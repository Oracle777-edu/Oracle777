#!/usr/bin/env node
// Перенос ВТОРОСТЕПЕННЫХ легаси-ключей TextDB в D1 (таблица mlp_kv), когда реестр профилей
// уже переехал в D1 (cutover live). Ключи, которые переносятся:
//   ml777-students-k4x9q2-orders / -office / -announcements / -grants / -revoke / -blocked
//   ml777-students-k4x9q2-visits-<sha256(device)[0:32]>   (для каждого устройства из mlp_profiles)
//   ml777-students-k4x9q2-feedback-<sha256(device)[0:32]> (для каждого устройства из mlp_profiles)
// НЕ переносятся (осаются на TextDB намеренно — их читает внешний Telegram/e-mail-поллер):
//   -admin-events, -admin-events-done, -admin-notify-settings
//
// По умолчанию — ТОЛЬКО чтение + локальный бэкап (dry-run). Запись в D1 требует:
//   CLOUDFLARE_API_TOKEN=... node scripts/migrate-legacy-kv.mjs --apply --database-id <D1_UUID>
// (account_id берётся из wrangler.toml или CF_ACCOUNT_ID).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createD1RestClient } from '../shared/d1-rest.mjs';
import { sha256Hex } from '../shared/core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const TEXTDB_BASE = 'https://textdb.dev/api/data/';
const REGISTRY_KEY = 'ml777-students-k4x9q2';
const FIXED_SUFFIXES = ['-orders', '-office', '-announcements', '-grants', '-revoke', '-blocked'];
// Намеренно НЕ переносим (внешний поллер читает их напрямую с TextDB):
const NOTIFY_SUFFIXES = ['-admin-events', '-admin-events-done', '-admin-notify-settings'];

export function parseArgs(argv) {
  const out = { apply: false, databaseId: null, accountId: null, outDir: path.join(ROOT, 'backups'), textdbBase: TEXTDB_BASE };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--database-id') out.databaseId = argv[++i];
    else if (a === '--account-id') out.accountId = argv[++i];
    else if (a === '--out') out.outDir = path.resolve(argv[++i]);
    else if (a === '--textdb-base') out.textdbBase = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  return out;
}

function readWranglerAccountId() {
  try {
    const txt = fs.readFileSync(path.join(ROOT, 'wrangler.toml'), 'utf8');
    const m = /^\s*account_id\s*=\s*"([^"]+)"/m.exec(txt);
    return m ? m[1] : null;
  } catch { return null; }
}

async function fetchTextDoc(base, key, timeoutMs = 12000) {
  const url = base + encodeURIComponent(key);
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), cache: 'no-store' });
    const t = await r.text();
    if (!r.ok || !t || t === 'Not Found') return { key, found: false, status: r.status };
    let value = null;
    try { value = JSON.parse(t); } catch { return { key, found: false, status: r.status, parseError: true }; }
    return { key, found: true, value, bytes: t.length };
  } catch (e) {
    return { key, found: false, error: String(e && e.message || e) };
  }
}

async function loadDeviceIds(textdbBase = TEXTDB_BASE) {
  // Устройства берём из текстового реестра (источник истины для visits/feedback-ключей).
  const reg = await fetchTextDoc(textdbBase, REGISTRY_KEY, 20000);
  if (!reg.found || !reg.value || typeof reg.value !== 'object') {
    throw new Error('Не удалось прочитать реестр из TextDB: ' + (reg.error || ('status ' + reg.status)));
  }
  return Object.keys(reg.value);
}

export async function collectLegacyDocs({ textdbBase = TEXTDB_BASE } = {}) {
  const docs = [];
  const fixedKeys = FIXED_SUFFIXES.map((s) => REGISTRY_KEY + s);
  for (const k of fixedKeys) docs.push(await fetchTextDoc(textdbBase, k));
  const devices = await loadDeviceIds(textdbBase);
  const perDeviceKeys = [];
  for (const id of devices) {
    const h = (await sha256Hex(id)).slice(0, 32);
    perDeviceKeys.push(REGISTRY_KEY + '-visits-' + h, REGISTRY_KEY + '-feedback-' + h);
  }
  // Сетевой параллелизм ограничен, чтобы не упираться в лимиты TextDB.
  const CONC = 8;
  for (let i = 0; i < perDeviceKeys.length; i += CONC) {
    const chunk = perDeviceKeys.slice(i, i + CONC);
    const got = await Promise.all(chunk.map((k) => fetchTextDoc(textdbBase, k)));
    docs.push(...got);
  }
  return { docs, devices, fixedKeys, perDeviceKeys };
}

function saveBackup(outDir, docs) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(outDir, `legacy-kv-${ts}`);
  fs.mkdirSync(dir, { recursive: true });
  const found = docs.filter((d) => d.found);
  fs.writeFileSync(path.join(dir, 'legacy-kv.json'), JSON.stringify(found, null, 2), 'utf8');
  const manifest = {
    createdAt: ts,
    source: 'textdb',
    totalKeysTried: docs.length,
    found: found.length,
    missing: docs.length - found.length,
    keys: found.map((d) => ({ key: d.key, bytes: d.bytes || 0 })),
    intentionallyLeftOnTextdb: NOTIFY_SUFFIXES.map((s) => REGISTRY_KEY + s),
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
  return { dir, manifest };
}

async function writeKvToD1({ docs, databaseId, accountId, apiToken }) {
  const client = createD1RestClient({ accountId, databaseId, apiToken });
  const found = docs.filter((d) => d.found);
  const now = new Date().toISOString();
  let written = 0;
  const CONC = 4;
  for (let i = 0; i < found.length; i += CONC) {
    const chunk = found.slice(i, i + CONC);
    await Promise.all(chunk.map(async (d) => {
      await client.query(
        'INSERT INTO mlp_kv (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
        [d.key, JSON.stringify(d.value), now],
      );
      written++;
    }));
  }
  // Контрольная выборка.
  const cnt = await client.query('SELECT COUNT(*) AS c FROM mlp_kv');
  return { written, total: cnt.results && cnt.results[0] ? Number(cnt.results[0].c) : -1 };
}

async function main() {
  const args = parseArgs(process.argv);
  console.log(`[legacy-kv] dry-run=${!args.apply} keys: fixed=${FIXED_SUFFIXES.length}, per-device из реестра…`);
  const { docs, devices, fixedKeys, perDeviceKeys } = await collectLegacyDocs({ textdbBase: args.textdbBase });
  const found = docs.filter((d) => d.found);
  const missing = docs.filter((d) => !d.found);
  const errors = docs.filter((d) => d.error);
  console.log(`[legacy-kv] устройств в реестре: ${devices.length}; ключей проверено: ${docs.length}; найдено: ${found.length}; не найдено: ${missing.length}; ошибок сети: ${errors.length}`);
  for (const d of found) console.log(`  + ${d.key} (${d.bytes} B)`);
  if (errors.length) for (const d of errors) console.log(`  ! ${d.key}: ${d.error}`);
  if (!found.length) throw new Error('Ничего не найдено в TextDB — проверьте сеть/ключи.');

  const { dir, manifest } = saveBackup(args.outDir, docs);
  console.log(`[legacy-kv] бэкап: ${dir} (найдено ${manifest.found})`);

  if (!args.apply) {
    console.log('[legacy-kv] DRY-RUN: в D1 ничего не записано. Для записи добавьте --apply --database-id <UUID>.');
    return;
  }
  const apiToken = process.env.CLOUDFLARE_API_TOKEN;
  if (!apiToken) throw new Error('Нужен CLOUDFLARE_API_TOKEN в окружении.');
  const databaseId = args.databaseId || process.env.CF_D1_DATABASE_ID;
  if (!databaseId) throw new Error('Нужен явный --database-id (или CF_D1_DATABASE_ID).');
  const accountId = args.accountId || process.env.CF_ACCOUNT_ID || readWranglerAccountId();
  if (!accountId) throw new Error('Не найден account_id (wrangler.toml / CF_ACCOUNT_ID / --account-id).');

  const res = await writeKvToD1({ docs, databaseId, accountId, apiToken });
  console.log(`[legacy-kv] записано ключей: ${res.written}; всего в mlp_kv: ${res.total}`);
  console.log('[legacy-kv] ГОТОВО. Намеренно оставлены на TextDB: ' + NOTIFY_SUFFIXES.map((s) => REGISTRY_KEY + s).join(', '));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error('[legacy-kv] ОШИБКА:', e && e.message || e); process.exit(1); });
}
