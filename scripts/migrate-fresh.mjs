#!/usr/bin/env node
// Скрипт СВЕЖЕЙ миграции (п. 5). По умолчанию — ТОЛЬКО чтение TextDB и сохранение локального бэкапа (dry-run).
//
// Примеры:
//  1) Только свежий бэкап из TextDB на диск (ничего не пишет ни в D1, ни в TextDB):
//     node scripts/migrate-fresh.mjs
//
//  2) Перенос в D1 с бэкапом, поключевой копией и проверкой (но БЕЗ переключения сайта!) — ВСЕГДА с явным --database-id:
//     CLOUDFLARE_API_TOKEN=... CF_ACCOUNT_ID=... node scripts/migrate-fresh.mjs --apply --database-id <D1_UUID>
//
//  3) После успешной проверки отметить в D1 cutover_state='live' (опционально, GitHub Pages этим НЕ меняется):
//     CLOUDFLARE_API_TOKEN=... CF_ACCOUNT_ID=... node scripts/migrate-fresh.mjs --apply --promote --database-id <D1_UUID>
//
//  4) Восстановление профилей в D1 из ранее сохранённого снимка в mlp_snapshots:
//     CLOUDFLARE_API_TOKEN=... CF_ACCOUNT_ID=... node scripts/migrate-fresh.mjs --restore --snapshot-id fresh-... --yes-restore --database-id <D1_UUID>

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_TEXTDB_URL, fetchFreshTextDbSnapshot, importFreshSnapshot,
  verifyImportedSnapshot, restoreFromSnapshot,
} from '../shared/import-lib.mjs';
import { createD1RestClient } from '../shared/d1-rest.mjs';
import { sha256Hex } from '../shared/core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

export function parseArgs(argv) {
  // Dry-run по умолчанию! Любая запись в D1 требует явного --apply / --restore (и --promote вместе с --apply)
  // ПЛЮС явного --database-id (или переменной окружения CF_D1_DATABASE_ID).
  const out = { outDir: path.join(ROOT, 'backups'), apply: false, promote: false, restore: false, databaseId: null, accountId: null };
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--apply') out.apply = true;
    else if (a === '--promote') out.promote = true;
    else if (a === '--restore') out.restore = true;
    else if (a === '--yes-restore') out.yesRestore = true;
    else if (a === '--from-file') out.fromFile = argv[++i];
    else if (a === '--snapshot-id') out.snapshotId = argv[++i];
    else if (a === '--out') out.outDir = path.resolve(argv[++i]);
    else if (a === '--textdb-url') out.textdbUrl = argv[++i];
    else if (a === '--database-id') out.databaseId = argv[++i];
    else if (a === '--account-id') out.accountId = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  return out;
}

export function saveLocalBackup({ outDir, snapshot }) {
  const dir = path.join(outDir, snapshot.snapshotId);
  fs.mkdirSync(dir, { recursive: true });
  const rawPath = path.join(dir, 'snapshot.json');
  fs.writeFileSync(rawPath, snapshot.rawText, 'utf8');
  fs.writeFileSync(path.join(dir, 'snapshot.json.sha256'), `${snapshot.sha256}\n`, 'utf8');
  const manifest = {
    snapshotId: snapshot.snapshotId,
    sourceUrl: snapshot.sourceUrl || DEFAULT_TEXTDB_URL,
    fetchedAt: snapshot.fetchedAt,
    sha256: snapshot.sha256,
    byteSize: snapshot.byteSize ?? Buffer.byteLength(snapshot.rawText, 'utf8'),
    profileCount: snapshot.profileCount ?? Object.keys(snapshot.data).length,
    files: ['snapshot.json', 'snapshot.json.sha256'],
  };
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { dir, rawPath, manifestPath: path.join(dir, 'manifest.json'), manifest };
}

export function resolveExplicitDatabaseId(args = {}, opts = {}) {
  const env = opts.env || process.env;
  const databaseId = String(opts.databaseId || args.databaseId || env.CF_D1_DATABASE_ID || '').trim();
  if (!databaseId) {
    throw new Error(
      'Отказано: для --apply / --promote / --restore нужен ЯВНЫЙ --database-id <UUID> (или env CF_D1_DATABASE_ID). ' +
      'Скрипт никогда не выбирает боевую D1 по умолчанию. Для проверки без записи запустите без флагов (dry-run).',
    );
  }
  return databaseId;
}

export async function runMigration(opts = {}) {
  let args = opts.args || parseArgs(process.argv);
  const envObj = opts.env || process.env;
  const textdbUrl = opts.textdbUrl || args.textdbUrl || envObj.TEXTDB_URL || DEFAULT_TEXTDB_URL;
  const log = opts.log || ((...a) => console.log(...a));
  // Fail-safe: любые изменяющие режимы требуют явного идентификатора целевой D1 (даже если client передан программно).
  if (args.apply || args.promote || args.restore) {
    opts = { ...opts, databaseId: resolveExplicitDatabaseId(args, opts) };
    args = { ...args, databaseId: opts.databaseId };
  }

  if (args.restore) {
    if (!args.yesRestore) throw new Error('Для восстановления нужен явный флаг --yes-restore');
    const client = opts.client || makeClientFromEnv(envObj, args, opts.databaseId);
    const schemaText = fs.readFileSync(path.join(ROOT, 'schema.sql'), 'utf8');
    await client.applySchema(schemaText);
    let rawJson;
    let snapshotCreatedAt = null;
    if (args.fromFile) {
      rawJson = fs.readFileSync(args.fromFile, 'utf8');
      try {
        const manifestPath = path.join(path.dirname(path.resolve(args.fromFile)), 'manifest.json');
        if (fs.existsSync(manifestPath)) snapshotCreatedAt = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).fetchedAt || null;
      } catch {}
    } else {
      if (!args.snapshotId) throw new Error('Нужен --snapshot-id или --from-file');
      const r = await client.execQuery({
        sql: 'SELECT registry_json, created_at FROM mlp_snapshots WHERE snapshot_id = ?',
        params: [args.snapshotId],
      });
      const row = (r.results || [])[0];
      if (!row) throw new Error(`Снимок ${args.snapshotId} не найден в mlp_snapshots`);
      rawJson = row.registry_json;
      snapshotCreatedAt = row.created_at || null;
    }
    const parsed = JSON.parse(rawJson);
    const report = await restoreFromSnapshot({
      runStatements: (stmts) => client.runStatements(stmts),
      rawSnapshotJson: rawJson,
      xpEpoch: snapshotCreatedAt || new Date().toISOString(),
    });
    const verify = await verifyImportedSnapshot({
      execQuery: client.execQuery,
      snapshot: { data: parsed },
    });
    const summary = { mode: 'restore', ...report, verification: verify, ok: verify.ok };
    log(JSON.stringify(summary, null, 2));
    if (!verify.ok) process.exitCode = 2;
    return summary;
  }

  // 1. Свежий снимок ИМЕННО СЕЙЧАС (не старый снимок 91 профиля из прошлого CI!)
  const snapshot = opts.snapshot || await fetchFreshTextDbSnapshot({
    url: textdbUrl,
    fetchImpl: opts.fetchImpl || fetch,
    snapshotId: opts.snapshotId || null,
  });
  const backup = saveLocalBackup({ outDir: args.outDir, snapshot });
  log(`Свежий снимок TextDB сохранён в бэкап: ${backup.rawPath} (${snapshot.profileCount} профилей, ${snapshot.byteSize} байт, sha256=${snapshot.sha256.slice(0, 16)}…)`);

  if (!args.apply) {
    const summary = {
      mode: 'dry-run',
      ok: true,
      wroteToD1: false,
      wroteToTextDb: false,
      snapshotId: snapshot.snapshotId,
      profileCount: snapshot.profileCount,
      sha256: snapshot.sha256,
      backupDir: backup.dir,
      note: 'Проверка без записи (dry-run). Для записи в D1 добавьте --apply и CLOUDFLARE_API_TOKEN.',
    };
    log(JSON.stringify(summary, null, 2));
    return summary;
  }

  const client = opts.client || makeClientFromEnv(envObj, args, opts.databaseId);
  const schemaText = fs.readFileSync(path.join(ROOT, 'schema.sql'), 'utf8');
  const ddlCount = await client.applySchema(schemaText);

  const imp = await importFreshSnapshot({
    execOne: client.execOne,
    runStatements: client.runStatements,
    snapshot,
    saveArchive: true,
  });

  const verify = await verifyImportedSnapshot({ execQuery: client.execQuery, snapshot });

  // Дополнительно сравниваем витринные поля лидерборда у тех записей, которые мы только что перенесли.
  const rows = (await client.execQuery({ sql: 'SELECT id, name, data_json, xp, questions, correct, tests, original_json FROM mlp_profiles' })).results || [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  const lbDiffs = [];
  for (const id of Object.keys(snapshot.data)) {
    const row = byId.get(id);
    if (!row) continue; // было разрешено, если профиль уже существовал в D1 под этим id (ON CONFLICT DO NOTHING)
    const orig = JSON.parse(row.original_json);
    // Если original_json === текущий data_json по xp/questions — значит запись не редактировали в D1, сравниваем поля 1:1
    const dj = JSON.parse(row.data_json);
    const untouchedSinceImport = Number(dj.xp) === Number(orig.xp) && row.xp === Number(orig.xp || 0);
    if (untouchedSinceImport) {
      for (const f of ['name', 'questions', 'correct', 'tests', 'xp']) {
        const a = f === 'name' ? row.name : Number(row[f] || 0);
        const b = f === 'name' ? snapshot.data[id][f] : Number(snapshot.data[id][f] || 0);
        if (a !== b && !(f === 'name' && b === undefined)) lbDiffs.push({ id, field: f, snapshot: b, d1: a });
      }
    }
  }

  let promoted = false;
  if (args.promote && verify.ok && lbDiffs.length === 0) {
    await client.execQuery({
      sql: "INSERT INTO mlp_config (key, value) VALUES ('cutover_state', 'live') ON CONFLICT(key) DO UPDATE SET value = 'live'",
      params: [],
    });
    await client.execQuery({
      sql: "INSERT INTO mlp_config (key, value) VALUES ('migration_snapshot_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      params: [snapshot.snapshotId],
    });
    promoted = true;
  }

  const summary = {
    mode: 'apply',
    ok: verify.ok && lbDiffs.length === 0,
    snapshotId: snapshot.snapshotId,
    sha256: snapshot.sha256,
    ddlStatementsApplied: ddlCount,
    insertCommandsExecuted: imp.attempted,
    promoteRequested: args.promote,
    promoted,
    verification: verify,
    leaderboardFieldDiffsOnFreshRows: lbDiffs.slice(0, 20),
    leaderboardDiffCount: lbDiffs.length,
    backupDir: backup.dir,
    note: 'Сайт на GitHub Pages этим скриптом НЕ переключается. Публикация сайта — отдельный шаг (п. 9) после всех проверок (п. 8).',
  };
  fs.writeFileSync(path.join(backup.dir, 'migration-report.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');
  log(JSON.stringify(summary, null, 2));
  if (!summary.ok) process.exitCode = 2;
  return summary;
}

function makeClientFromEnv(env = process.env, args = {}, explicitDbId = null) {
  const accountId = String(args.accountId || env.CF_ACCOUNT_ID || env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  if (!accountId) {
    throw new Error('Укажите аккаунт явно: --account-id <ID> или env CF_ACCOUNT_ID (молчаливого аккаунта по умолчанию нет).');
  }
  const databaseId = explicitDbId || args.databaseId || env.CF_D1_DATABASE_ID;
  const apiToken = env.CLOUDFLARE_API_TOKEN || env.CF_API_TOKEN;
  if (!databaseId) throw new Error('Не указан databaseId (--database-id или CF_D1_DATABASE_ID)');
  if (!apiToken) throw new Error('Не указан CLOUDFLARE_API_TOKEN');
  return createD1RestClient({ accountId, databaseId, apiToken });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runMigration().catch((e) => {
    console.error('Ошибка миграции:', e && e.message ? e.message : e);
    process.exit(1);
  });
}
