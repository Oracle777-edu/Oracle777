#!/usr/bin/env node
// Единая точка деплоя D1-миграции в прод. Порядок шагов жёстко фиксирован,
// потому что что-то из них меняет живой сайт для всех студентов:
//
//   1) preflight  — только чтение (токен, аккаунт, база D1, доступность старого реестра, git)
//   2) --data     — снимок старого реестра -> бэкап вне репо -> схема + перенос профилей в Боевую D1
//   3) --worker   — `wrangler deploy` + /v1/health + включение моста reconcile
//   4) --publish  — push в ветку GitHub Pages (самый рискованный шаг, поэтому последний)
//
// Ни один записывающий шаг не выполняется без --yes. Боевой реестр этот скрипт НЕ меняет:
// миграция пишет только в D1 (см. wroteToTextDb: false в отчёте migrate-fresh.mjs).
//
// Запуск:
//   CLOUDFLARE_API_TOKEN=... node scripts/deploy-production.mjs                 # только проверки
//   CLOUDFLARE_API_TOKEN=... node scripts/deploy-production.mjs --data --yes
//   CLOUDFLARE_API_TOKEN=... node scripts/deploy-production.mjs --worker --yes
//   node scripts/deploy-production.mjs --verify-only                            # сверка после деплоя
//   CLOUDFLARE_API_TOKEN=... node scripts/deploy-production.mjs --all --yes     # всё по порядку
//
// Переменные: CLOUDFLARE_API_TOKEN, CF_ACCOUNT_ID (если пуст — берётся из wrangler.toml),
//             WRANGLER_JS (путь к bin/wrangler.js, иначе берётся локальный/PATH),
//             GIT_PUSH_BRANCH (по умолчанию master).

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUSH_BRANCH = process.env.GIT_PUSH_BRANCH || 'master';

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const flagVal = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : null; };
const YES = has('--yes');
const doData = has('--data') || has('--all');
const doWorker = has('--worker') || has('--all');
const doPublish = has('--publish') || has('--all');
const verifyOnly = has('--verify-only');
if (has('--apply-only') || has('--no-preflight')) throw new Error('Неизвестный флаг. См. шапку scripts/deploy-production.mjs');

const snapCount = (rep) => Number(rep?.profileCount ?? rep?.verification?.expectedFromSnapshot ?? 0);
const log = (...a) => console.log(...a);
const ok = (m) => log(`  OK    ${m}`);
const bad = (m) => { log(`  FAIL  ${m}`); throw new Error(m); };
const info = (m) => log(`  ·     ${m}`);
const mask = (s) => (token ? String(s).split(token).join('[CLOUDFLARE_API_TOKEN]') : String(s));

const token = (process.env.CLOUDFLARE_API_TOKEN || process.env.CF_API_TOKEN || '').trim();

function run(cmd, args, { allowFail = false, print = false } = {}) {
  try {
    const out = execFileSync(cmd, args, { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    if (print) log(mask(out).split('\n').map((l) => '        ' + l).join('\n').slice(0, 4000));
    return { code: 0, out: mask(out) };
  } catch (e) {
    const out = mask([e.stdout, e.stderr].filter(Boolean).join('\n'));
    if (allowFail) return { code: e.status ?? 1, out };
    log(out.slice(0, 2000));
    throw new Error(`Команда завершилась ошибкой: ${cmd} ${args.join(' ')}`);
  }
}

// ---------- конфиги читаем из репозитория, а не хардкодом ----------
function readWranglerToml() {
  const t = fs.readFileSync(path.join(ROOT, 'wrangler.toml'), 'utf8');
  const pick = (re) => (t.match(re) || [])[1] || '';
  const d1 = t.split('[[d1_databases]]')[1] || '';
  return {
    name: pick(/^name\s*=\s*"([^"]+)"/m),
    main: pick(/^main\s*=\s*"([^"]+)"/m),
    accountId: pick(/^account_id\s*=\s*"([^"]+)"/m),
    d1Name: pick.call(d1, /^database_name\s*=\s*"([^"]+)"/m),
    d1Id: pick.call(d1, /^database_id\s*=\s*"([^"]+)"/m),
    crons: (t.match(/crons\s*=\s*\[[^\]]*\]/m) || [''])[0].replace(/\s+/g, ' '),
    hasTestHarness: /ALLOW_TEST_HARNESS\s*=/.test(t),
  };
}

function readWorkerUrl() {
  const b = fs.readFileSync(path.join(ROOT, 'client/d1-bridge.mjs'), 'utf8');
  const m = b.match(/DEFAULT_D1_API_URL\s*=\s*'([^']+)'/);
  if (!m) throw new Error('Не найден DEFAULT_D1_API_URL в client/d1-bridge.mjs');
  return m[1].replace(/\/+$/, '');
}

function readSiteUrl() {
  const r = run('git', ['config', '--get', 'remote.origin.url']).out.trim();
  const m = r.match(/github\.com[:/]([^/]+)\/([^/.]+)/i);
  if (!m) bad(`Не разобрал remote.origin.url (${r}) — укажите сайт вручную: --site-url`);
  const repo = m[2];
  const host = flagVal('--site-url') ? null : `https://${m[1].toLowerCase()}.github.io`;
  const base = flagVal('--site-url') || `${host}/${repo}`;
  return base.replace(/\/+$/, '');
}

function wranglerCmd() {
  const cands = [process.env.WRANGLER_JS, path.join(ROOT, 'node_modules/wrangler/bin/wrangler.js'),
    '/home/user/atomic-work/worker/node_modules/wrangler/bin/wrangler.js'].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return { cmd: process.execPath, args: [c] };
  try { execFileSync('wrangler', ['--version'], { stdio: 'ignore' }); return { cmd: 'wrangler', args: [] }; } catch { /* noop */ }
  return { cmd: 'npx', args: ['--yes', 'wrangler@4.86.0'] };
}
let W = null;
const wrangler = (args, opt) => run(W.cmd, [...W.args, ...args], opt);
const parseJson = (out, what) => {
  const i = Math.min(...['{', '['].map((c) => { const k = out.indexOf(c); return k < 0 ? Infinity : k; }));
  if (!Number.isFinite(i)) throw new Error(`${what}: в выводе нет JSON (${out.slice(0, 160)})`);
  try { return JSON.parse(out.slice(i)); } catch (e) { throw new Error(`${what}: не разобрал JSON (${e.message})`); }
};
const d1query = (db, sql) => {
  // --yes обязателен: без него wrangler спрашивает подтверждение на --remote, а stdin здесь закрыт.
  const { out } = wrangler(['d1', 'execute', db, '--remote', '--yes', '--json', '--command', sql]);
  const j = parseJson(out, 'wrangler d1 execute');
  return j.results ?? j[0]?.results ?? [];
};

// ---------- проверки ----------
let cfg, workerUrl, siteUrl, accountId, backupDir;
const report = { steps: [], notes: [] };
function step(name, fn) {
  log(`\n=== ${name} ===`);
  try { fn(); report.steps.push([name, 'ok']); }
  catch (e) { report.steps.push([name, 'FAIL: ' + e.message]); throw e; }
}

try {
  cfg = readWranglerToml();
  workerUrl = readWorkerUrl();
  siteUrl = readSiteUrl();
  accountId = (process.env.CF_ACCOUNT_ID || process.env.CLOUDFLARE_ACCOUNT_ID || cfg.accountId).trim();
  backupDir = path.resolve(flagVal('--backup-dir') || path.join(os.homedir(), 'mlp-prod-backups'));
  W = wranglerCmd();
  process.env.WRANGLER_SEND_METRICS = process.env.WRANGLER_SEND_METRICS || 'false';
  // Wrangler пишет конфиг/логи в $XDG_CONFIG_HOME/.wrangler. Если по этому пути лежит файл, а не каталог
  // (в песочнице ~/.config принадлежит root), переключаемся на временный каталог — иначе любая команда wrangler падает с ENOTDIR.
  const cfgHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  try { fs.mkdirSync(path.join(cfgHome, '.wrangler', 'logs'), { recursive: true }); }
  catch {
    const alt = path.join(os.tmpdir(), 'mlp-wrangler-xdg');
    fs.mkdirSync(alt, { recursive: true });
    process.env.XDG_CONFIG_HOME = alt;
    info(`XDG_CONFIG_HOME=${alt} (штатный каталог недоступен для записи)`);
  }

  log(`Воркер:   ${cfg.name}  (${cfg.main})\nD1:       ${cfg.d1Name}  ${cfg.d1Id}\nАккаунт:  ${accountId}`);
  log(`API:      ${workerUrl}\nСайт:     ${siteUrl}\nБэкапы:   ${backupDir}\nwrangler: ${W.cmd} ${W.args.join(' ')}`.replace(/\n/g, '\n'));
  log(`git:      ${run('git', ['rev-parse', '--abbrev-ref', 'HEAD']).out.trim()} @ ${run('git', ['rev-parse', '--short', 'HEAD']).out.trim()}`);

  step('Preflight', () => {
    if (cfg.hasTestHarness) bad('в wrangler.toml включён ALLOW_TEST_HARNESS — в прод так нельзя');
    ok('wrangler.toml без тестового харнесса');
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(cfg.d1Id)) bad(`database_id не похож на UUID: ${cfg.d1Id}`);
    ok(`database_id в формате UUID: ${cfg.d1Id}`);
    if (backupDir === ROOT || backupDir.startsWith(ROOT + path.sep)) bad('Каталог бэкапов внутри репозитория — снимки реальных данных нельзя коммитить');
    ok('Каталог бэкапов вне рабочего дерева');
    const st = run('git', ['status', '--porcelain']).out.trim();
    if (st) bad(`Есть незакоммиченные изменения — деплоим только чистое дерево:\n${st}`);
    ok('Рабочее дерево чистое');
    const remote = run('git', ['ls-remote', '--heads', 'origin', PUSH_BRANCH], { allowFail: true });
    if (remote.code !== 0) info(`Не удалось прочитать origin/${PUSH_BRANCH} (${remote.out.split('\n')[0]})`);
    else {
      const remoteSha = remote.out.trim().split(/\s+/)[0];
      // Fast-forward означает «удалённый кончик — предок HEAD», а не «родитель HEAD»:
      // стека из двух и более коммитов над master — это тоже честный ff-пуш.
      const ff = run('git', ['merge-base', '--is-ancestor', remoteSha, 'HEAD'], { allowFail: true });
      const behind = run('git', ['rev-list', '--count', `${remoteSha}..HEAD`]).out.trim();
      info(`origin/${PUSH_BRANCH} = ${remoteSha.slice(0, 12)}, впереди на ${behind} комм.`);
      if (ff.code !== 0) bad(`push в ${PUSH_BRANCH} будет НЕ fast-forward (в master есть коммиты, которых нет в вашей ветке) — сначала смержите origin/${PUSH_BRANCH}`);
      ok(`push будет fast-forward в ${PUSH_BRANCH} (${behind} комм.)`);
    }
    if (!token) {
      info('CLOUDFLARE_API_TOKEN не задан → записывающие шаги недоступны (только --verify-only).');
    } else {
      // Узкий токен обычно НЕ имеет Account:Read -> whoami отдаёт пустой список аккаунтов, а d1 list пуст.
      // Это не повод останавливаться: проверяем доступ напрямую к нужной базе по имени из wrangler.toml.
      const who = wrangler(['whoami', '--json'], { allowFail: true });
      let accs = [];
      try { accs = (parseJson(who.out, 'wrangler whoami')?.results?.accounts || []).map((a) => a.id); } catch { /* узкий токен */ }
      if (accs.length && !accs.includes(accountId)) bad(`Токен не имеет доступа к аккаунту ${accountId} (доступно: ${accs.join(', ')})`);
      if (accs.length) ok(`Токен активен, аккаунт ${accountId} подтверждён`);
      else info('У токена нет Account:Read — проверяю доступ напрямую к базе D1 вместо wrangler whoami/d1 list');
      const inf = wrangler(['d1', 'info', cfg.d1Name, '--json'], { allowFail: true });
      let got = null;
      try { const j = parseJson(inf.out, 'wrangler d1 info'); got = j?.result ?? j; } catch { /* нет доступа или нет такой базы */ }
      if (!got || !got.uuid) bad(`Нет доступа к базе «${cfg.d1Name}» (или её там нет): ${inf.out.replace(/\s+/g, ' ').slice(0, 200)}\n        Реальное имя базы могло отличаться от wrangler.toml — сверьтесь с дашбордом Cloudflare.`);
      if (got.uuid !== cfg.d1Id) bad(`База «${cfg.d1Name}» имеет uuid=${got.uuid} ≠ ${cfg.d1Id} в wrangler.toml — правьте конфиг, а не базу`);
      ok(`Боевая база подтверждена: ${cfg.d1Name} / ${cfg.d1Id} (${got.database_size ?? '?'} байт)`);
      report.db = got;
    }
  });

  if (verifyOnly) {
    step('Сверка прода', () => {
      const h = fetchJson(`${workerUrl}/v1/health`);
      log('  /v1/health: ' + JSON.stringify(h));
      if (!h?.ok) bad('Воркер не отдаёт ok:true');
      ok(`Профилей в D1: ${h.profiles}, cutoverState=${h.cutoverState}`);
      const lb = fetchJson(`${workerUrl}/v1/leaderboard?limit=1000`);
      ok(`Лидерборд: ${lb?.count} записей, лидер ${lb?.users?.[0]?.name} (${lb?.users?.[0]?.xp} XP)`);
      const html = fetchText(`${siteUrl}/index.html`);
      const refs = [...html.matchAll(/assets\/(index-v\d+\.js)|client\/(d1-bridge\.mjs)/g)].map((m) => m[1] || m[2]);
      if (refs.includes('index-v77.js') && refs.includes('d1-bridge.mjs')) ok('Pages отдаёт новую сборку (index-v77.js + mост)');
      else bad(`Pages ещё на старой сборке: ${[...new Set(refs)].join(', ') || 'не найдено'}`);
    });
  } else if (doData || doWorker || doPublish) {
    if (!YES) bad('Записывающие шаги требуют --yes (иначе только preflight).');
    if (!token) bad('Нужен CLOUDFLARE_API_TOKEN для записи в D1/деплоя воркера.');
  }

  if (doData) {
    step('Данные: снимок -> бэкап -> D1', () => {
      fs.mkdirSync(backupDir, { recursive: true });
      const common = ['scripts/migrate-fresh.mjs', '--out', backupDir, '--database-id', cfg.d1Id, '--account-id', accountId];
      const dry = run(process.execPath, [...common], { allowFail: true });
      log(mask(dry.out).split('\n').slice(-14).join('\n'));
      if (dry.code !== 0) bad('dry-run миграции не прошёл — в D1 не писали, чините причину выше');
      ok('dry-run: свежий снимок старого реестра получен и сохранён локально');
      const applied = run(process.execPath, [...common, '--apply', '--promote'], { allowFail: true });
      log(mask(applied.out).split('\n').slice(-30).join('\n'));
      if (applied.code !== 0) bad('Перенос в D1 завершился ошибкой. Бэкап снимка: см. summary.backupDir. Откат не нужен — D1 можно перезалить из него.');
      const rep = JSON.parse(applied.out.slice(applied.out.indexOf('{'), applied.out.lastIndexOf('}') + 1));
      if (rep.wroteToTextDb === true) bad('СКРИПТ СООБЩИЛ О ЗАПИСИ В СТАРЫЙ РЕЕСТР — это нарушение изоляции, остановлен');
      if (!rep.ok) bad(`verification не прошёл: ${JSON.stringify(rep.verification).slice(0, 400)}`);
      if (rep.leaderboardDiffCount) bad(`Разния по витринным полям на перенесённых строках: ${rep.leaderboardDiffCount}`);
      ok(`Перенесено профилей из снимка: ${snapCount(rep)} (snapshot ${rep.snapshotId}), promoted=${rep.promoted}`);
      report.snapshot = rep;
      const rows = d1query(cfg.d1Name, 'SELECT COUNT(*) AS c, SUM(CASE WHEN premium_until>0 OR premium_lifetime=1 THEN 1 ELSE 0 END) AS prem, SUM(CASE WHEN mock_until>0 THEN 1 ELSE 0 END) AS mock, SUM(xp) AS xp FROM mlp_profiles');
      log('  D1 после переноса: ' + JSON.stringify(rows[0] || rows));
      const srcCount = snapCount(rep);
      // Раньше здесь было rep.profileCount, которого в отчёте apply нет -> сравнение 92 >= undefined всегда «успешно».
      if (!srcCount) bad('В отчёте миграции нет числа профилей из снимка — сверять нечем, останавливаюсь');
      if (Number(rows[0]?.c ?? -1) < srcCount) bad(`В D1 строк (${rows[0]?.c}) меньше, чем в снимке (${srcCount}) — перенос неполный`);
      ok(`Строк в D1 достаточно: ${rows[0].c} >= ${srcCount}`);
      fs.copyFileSync(path.join(rep.backupDir, 'migration-report.json'), path.join(backupDir, 'last-migration-report.json'));
      info(`Отчёт миграции сохранён: ${path.join(backupDir, 'last-migration-report.json')}`);
    });
  }

  if (doWorker) {
    step('Воркер: деплой и проверка', () => {
      const dep = wrangler(['deploy'], { allowFail: true });
      log(dep.out.split('\n').slice(-12).join('\n'));
      if (dep.code !== 0) bad('wrangler deploy упал — воркер не обновлён, сайт не трогаем');
      ok(`Воркер ${cfg.name} задеплоен (crons: ${cfg.crons})`);
      let h = null;
      for (let i = 0; i < 10 && !h?.ok; i++) { h = fetchJson(`${workerUrl}/v1/health`, { allowFail: true }); if (!h?.ok) sleep(4000); }
      if (!h?.ok) bad(`Живой ${workerUrl}/v1/health не отвечает ok:true: ${JSON.stringify(h).slice(0, 200)}`);
      ok(`health: profiles=${h.profiles} cutoverState=${h.cutoverState} version=${h.version}`);
      if (report.snapshot && snapCount(report.snapshot) && Number(h.profiles) < snapCount(report.snapshot)) bad(`Воркер живой, но профилей видно (${h.profiles}) меньше, чем перенесли (${snapCount(report.snapshot)})`);
      const lb = fetchJson(`${workerUrl}/v1/leaderboard?limit=5`);
      if (!lb?.ok || !Array.isArray(lb.users) || !lb.users.length) bad('Лидерборд пуст — не публикуем сайт');
      ok(`Лидерборд живой: ${lb.count} профилей, топ: ${lb.users.slice(0, 3).map((u) => `${u.name}(${u.xp})`).join(', ')}`);
      // Мост reconcile: старые открытые вкладки ещё пишут в прежний реестр — пусть доезжает в D1.
      wrangler(['d1', 'execute', cfg.d1Name, '--remote', '--yes', '--command',
        "INSERT INTO mlp_config (key, value) VALUES ('legacy_bridge_enabled', '1') ON CONFLICT(key) DO UPDATE SET value='1'"]);
      ok('legacy_bridge_enabled=1 (фоновый перенос дописов со старых вкладок в D1 каждые 10 минут)');
      info('Флаг держим включённым минимум 7 дней, пока не закроются старые вкладки.');
    });
  }

  if (doPublish) {
    step('Публикация сайта (GitHub Pages)', () => {
      const h = fetchJson(`${workerUrl}/v1/health`, { allowFail: true });
      if (!h?.ok) bad('Без живого /v1/health сайт публиковать нельзя: новый мост уйдёт в 404. Сначала --worker');
      ok('API жив, можно переключать сайт');
      const p = run('git', ['push', 'origin', `HEAD:${PUSH_BRANCH}`], { allowFail: true });
      log(p.out.split('\n').slice(-6).join('\n'));
      if (p.code !== 0) bad(`git push не прошёл (${p.out.split('\n')[0]}). Нужен GitHub-токен с правом записи в ${PUSH_BRANCH}.`);
      ok('push выполнен, Pages пересобирается');
      let live = null;
      for (let i = 0; i < 20; i++) {
        live = fetchText(`${siteUrl}/index.html`, { allowFail: true });
        if (live && live.includes('index-v77.js') && live.includes('d1-bridge.mjs')) break;
        sleep(15000);
      }
      if (!live || !live.includes('index-v77.js')) bad('Pages не отдал новую сборку за ~5 минут — проверьте вкладку Pages в репозитории');
      ok('Pages отдаёт новую сборку');
      for (const f of ['assets/index-v77.js', 'assets/d1-guard.js', 'client/d1-bridge.mjs', 'shared/core.mjs', 'sw.js']) {
        const code = httpCode(`${siteUrl}/${f}`);
        if (code !== 200) bad(`${f} -> HTTP ${code}`);
        ok(`${f} -> 200`);
      }
      const v76 = httpCode(`${siteUrl}/assets/index-v76.js`);
      info(`Старый бандл всё ещё доступен (${v76}) — это хорошо: у кэшированных вкладок есть путь назад.`);
    });
  }
} catch (e) {
  log(`\n!!! ОСТАНОВЛЕНО: ${e.message}`);
  report.aborted = e.message;
  process.exitCode = 1;
} finally {
  log('\n=== ИТОГ ===');
  for (const [s, r] of report.steps) log(`  ${r === 'ok' ? 'PASS' : 'FAIL'}  ${s}${r === 'ok' ? '' : ' — ' + r}`);
  if (report.snapshot) log(`  snapshot: ${report.snapshot.snapshotId} · профилей: ${snapCount(report.snapshot)} · sha256: ${String(report.snapshot.sha256).slice(0, 16)}…`);
  log(`  бэкапы: ${backupDir}`);
  log(process.exitCode ? '\nПрод НЕ изменён полностью — чините причину и перезапускайте шаг.' : '\nГотово.');
}

// ---------- мелкие сетевые хелперы (только GET) ----------
function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function fetchJson(url, { allowFail = false } = {}) {
  try {
    const r = execFileSync('curl', ['-s', '--max-time', '20', url], { encoding: 'utf8' });
    return JSON.parse(r);
  } catch (e) { if (allowFail) return { ok: false, error: String(e.message).slice(0, 120) }; throw e; }
}
function fetchText(url, { allowFail = false } = {}) {
  const r = execFileSync('curl', ['-s', '--max-time', '25', '-L', url], { encoding: 'utf8' });
  if (!r) { if (allowFail) return null; bad(`${url}: пустой ответ`); }
  return r;
}
function httpCode(url) {
  return Number(execFileSync('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '25', url], { encoding: 'utf8' }) || 0);
}
