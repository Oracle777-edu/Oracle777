#!/usr/bin/env node
// Показывает, какие публичные ключи должен знать воркер, чтобы админ-панель и коды активации
// работали после переключения на D1. Приватные ключи НИКУДА не уходят: скрипт читает PEM локально
// и печатает только Публичную часть (SPKI base64) — то, что кладётся в `wrangler secret put`.
//
//   node scripts/admin-public-key.mjs path/to/grant-key.pem
//   node scripts/admin-public-key.mjs --ls-premium --ls-grant --ls-mock      # ключи из браузера админа
//   echo "-----BEGIN PRIVATE KEY-----..." | node scripts/admin-public-key.mjs --stdin
//
// Сверка идёт с дефолтами PUBKEYS из shared/core.mjs: если вывод говорит "СОВПАДАЕТ с bN",
// дополнительных секретов не нужно — воркер проверит подписи встроенным ключом.

import { createPublicKey, createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEFAULTS = {
  premium: 'PREMIUM_PUBLIC_KEY (MLP2)',
  mock: 'MOCK_PUBLIC_KEY (MLM2)',
  grant: 'GRANT_PUBLIC_KEY (MLG2, и MLA2 по умолчанию)',
};

function corePubkeys() {
  const src = fs.readFileSync(path.join(ROOT, 'shared/core.mjs'), 'utf8');
  const block = src.match(/const PUBKEYS\s*=\s*\{[\s\S]*?\n\};/);
  if (!block) throw new Error('Не нашёл PUBKEYS в shared/core.mjs');
  const out = {};
  for (const m of block[0].matchAll(/(\w+)\s*:\s*'([^']+)'/g)) out[m[1]] = m[2];
  return out;
}

function spkiOf(pemText) {
  const pub = createPublicKey(pemText); // принимает PKCS#8 и SEC1 EC приватные ключи
  if (pub.asymmetricKeyType !== 'ec') throw new Error(`это не EC ключ (${pub.asymmetricKeyType})`);
  const jwk = pub.export({ format: 'jwk' });
  if (jwk.crv !== 'P-256') throw new Error(`нужен P-256, а тут ${jwk.crv}`);
  const der = pub.export({ type: 'spki', format: 'der' });
  return { spki: der.toString('base64'), fp: createHash('sha256').update(der).digest('hex').slice(0, 16) };
}

const argv = process.argv.slice(2);
const inputs = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--stdin') inputs.push({ label: 'stdin', pem: fs.readFileSync(0, 'utf8') });
  else if (a === '--ls-grant' || a === '--ls-premium' || a === '--ls-mock') {
    // Ключи физически лежат в браузере админа — здесь только подсказка, как их достать.
    const lsKey = { '--ls-grant': 'ml-admin-grant-key', '--ls-premium': 'ml-admin-premium-key', '--ls-mock': 'ml-admin-mock-key' }[a];
    console.log(`\nКлюч «${a}» хранится в localStorage админского браузера (ключ ${lsKey}).
Откройте админ-панель в этом браузере и выполните в DevTools Console:

  (async () => {
    const pem = localStorage.getItem('${lsKey}');
    if (!pem) return console.log('ключа ${lsKey} здесь нет');
    const clean = pem.replace(/\\s+/g, '').replace(/(-----[A-Z ]*-----)/g, '\n$1\n').trim();
    const body = clean.split('\n').filter((l) => !l.startsWith('-----')).join('');
    const bin = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
    const pk = await crypto.subtle.importKey('pkcs8', bin, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign']);
    const spki = await crypto.subtle.exportKey('spki', pk);
    console.log('SPKI (вставить как секрет):', btoa(String.fromCharCode(...new Uint8Array(spki))));
  })();

(если в панели есть поле «публичный ключ» — можно взять значение оттуда, это то же самое).`);
  } else if (a === '--help' || a === '-h') {
    console.log(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(0, 16).join('\n'));
    process.exit(0);
  } else {
    const p = path.resolve(a);
    if (!fs.existsSync(p)) throw new Error(`файл не найден: ${p}`);
    inputs.push({ label: path.basename(p), pem: fs.readFileSync(p, 'utf8') });
  }
}

if (!inputs.length) { console.log('Укажите PEM-файл, --stdin или --ls-grant/--ls-premium/--ls-mock. Пример:'); console.log('  node scripts/admin-public-key.mjs grant-key.pem'); process.exit(1); }

const pub = corePubkeys();
console.log('Зашитые в код публичные ключи (fallback, если секрет не задан):');
for (const [k, v] of Object.entries(pub)) console.log(`  ${String(k).padEnd(8)} fp=${createHash('sha256').update(Buffer.from(v, 'base64')).digest('hex').slice(0, 16)}  ${DEFAULTS[k] || ''}`);

const results = [];
for (const it of inputs) {
  try {
    const { spki, fp } = spkiOf(it.pem);
    const matched = Object.entries(pub).find(([, v]) => v === spki)?.[0] || null;
    results.push({ label: it.label, spki, fp, matched });
    console.log(`\n--- ${it.label} ---`);
    console.log(`  P-256, отпечаток публичного ключа: ${fp}`);
    console.log(`  SPKI: ${spki}`);
    console.log(matched ? `  СОВПАДАЕТ с ${matched} (${DEFAULTS[matched]}) — отдельный секрет не нужен` : '  НЕ совпадает ни с одним зашитым ключом → воркер надо научить этому ключу');
  } catch (e) {
    console.log(`\n--- ${it.label}: ошибка (${e.message})`);
    process.exitCode = 1;
  }
}

if (results.length) {
  console.log('\n=== Команды для прода (выполнять на машине с `wrangler login` / CLOUDFLARE_API_TOKEN) ===');
  const grant = results.find((r) => !r.matched) || results[0];
  console.log(`  # админ-панель (блокировки, выдачи, отзыв, снимки) подписывает MLA2 этим ключом:`);
  console.log(`  echo '${grant.spki}' | wrangler secret put ADMIN_PUBLIC_KEY_SPKI`);
  const un = results.filter((r) => !r.matched);
  if (!un.length) console.log('  (все ключи совпали с зашитыми — секреты не требуются)');
  if (un.length > 1) {
    console.log('  # если коды MLP2/MLM2 подписаны другим ключом, добавьте и их:');
    for (const r of un) if (r !== grant) console.log(`  # echo '${r.spki}' | wrangler secret put <PREMIUM|MOCK|GRANT>_PUBLIC_KEY   # ${r.label}`);
  }
  console.log('\n  после этого: wrangler deploy && curl -s ${API}/v1/health');
}
