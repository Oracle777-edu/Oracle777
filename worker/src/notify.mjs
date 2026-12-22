/**
 * Облачённый поллер уведомлений MediLingua — порт tools/notify-poller.mjs из
 * MediLingua-src в Cloudflare Worker: один тик на cron '* * * * *' (см. NOTIFY_CRON
 * в worker.mjs). Логика/форматы НЕ менялись (см. notify-digest.mjs), отличия только
 * в источнике конфигурации и I/O:
 *
 *   - Журнал/настройки/отметки живут на легаси-хосте (TextDB) под ключами
 *     <base>-admin-events / -admin-notify-settings / -admin-events-done — их же читает
 *     админ-панель, поэтому документы читаются/пишутся в исходном формате.
 *   - Все обращения к легаси-хосту идут ТОЛЬКО через legacyFetch(env) (DI
 *     env.__legacyFetchImpl): в изолированном CI это мок ci-textdb-mock.internal,
 *     в проде — обычный fetch к LEGACY_REGISTRY_URL.
 *   - Telegram шлём через отдельный fetch (env.__notifyTgFetchImpl в CI, fetch в проде);
 *     email (formsubmit.co) — только при NOTIFY_EMAIL и никогда в CI.
 *   - Секреты берутся из env воркера: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID, NOTIFY_EMAIL
 *     (wrangler secret put). Без них тик работает, ничего не шлёт, но пропускает
 *     устаревшие события и ведёт heartbeat для панели.
 *
 * Heartbeat: пока в очереди есть необработанные события, в отметках пишется запись
 * `__poller_hb__` {ts} (не чаще раза в 45с) — по ней админ-панель показывает
 * «поллер активен · в очереди N» (порог индикатора в бандле 180с).
 */
import {
  buildDigest, hourBucket, isDigestReady, isDigestStale, isDigestType, shouldSkipEvent,
} from './notify-digest.mjs';

const UTC_OFFSET_MIN = 300; // Азия/Ташкент, UTC+5
const JOURNAL_SUFFIX = '-admin-events';
const SETTINGS_SUFFIX = '-admin-notify-settings';
const DONE_SUFFIX = '-admin-events-done';
const HEARTBEAT_KEY = '__poller_hb__';
const HEARTBEAT_EVERY_MS = 45_000;
const DONE_TRIM = 1000;

const LABELS = {
  premium: 'Premium',
  mock_access: 'Мок-тесты',
  premium_interest: 'Интерес к Premium',
  mock_interest: 'Интерес к мок-тестам',
  test_result: 'Результат теста',
  visit_entry: 'Вход в приложение',
  visit_exit: 'Выход из приложения',
  activity: 'Активность пользователя',
  message: 'Сообщение',
  payment_error: 'Ошибка оплаты',
  audio_error: 'Ошибка аудио',
  error_spike: 'Всплеск ошибок',
  registration: 'Новая регистрация',
  digest: 'Сводка за час',
  test: 'Тест',
};

const timeFmt = new Intl.DateTimeFormat('ru-RU', {
  timeZone: 'Asia/Tashkent',
  day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit',
});

// Состояние тёплого изолита (как и раньше, у локального поллера): не даёт отправить
// одно и то же дважды, если запись отметок не прошла, и защищает от наложения тиков.
let running = false;
let lastWaitLog = 0;
const recentSent = new Map();

function legacyFetch(env) {
  return env && typeof env.__legacyFetchImpl === 'function' ? env.__legacyFetchImpl : fetch;
}

function telegramFetch(env) {
  return env && typeof env.__notifyTgFetchImpl === 'function' ? env.__notifyTgFetchImpl : fetch;
}

function log(...args) {
  console.log('[notify]', ...args);
}

/**
 * Чтение документа с легаси-хоста. Разделяем три исхода, чтобы НИКОГДА не перезаписать
 * существующие отметки пустым объектом при сетевом сбое (это привело бы к повторной
 * рассылке всей истории):
 *   {value}    — документ прочитан;
 *   {missing}  — хост жив, ключа нет (textdb отдаёт 200 с пустым телом; мок — '{}');
 *   {error}    — сеть/статус/JSON не прошли → тик нужно прервать, ничего не записывая.
 */
async function getDoc(fetchImpl, url) {
  try {
    const response = await fetchImpl(url, { cache: 'no-store' });
    if (!response.ok) return { error: true };
    const text = await response.text();
    if (!text || text === 'Not Found') return { missing: true };
    let value = JSON.parse(text);
    if (typeof value === 'string') value = JSON.parse(value);
    return { value };
  } catch {
    return { error: true };
  }
}

function normalizeJournal(raw) {
  if (typeof raw === 'string') {
    try { return normalizeJournal(JSON.parse(raw)); } catch { return []; }
  }
  if (Array.isArray(raw)) return raw;
  if (raw && typeof raw === 'object') {
    const wrapped = raw._json;
    if (Array.isArray(wrapped)) return wrapped;
    if (typeof wrapped === 'string') return normalizeJournal(wrapped);
  }
  return [];
}

async function putJson(fetchImpl, url, value) {
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(value),
    });
    return response.ok;
  } catch {
    return false;
  }
}

function inQuiet(ts, quiet) {
  if (!quiet || !quiet.enabled) return false;
  const [sh, sm] = String(quiet.start || '23:00').split(':').map(Number);
  const [eh, em] = String(quiet.end || '08:00').split(':').map(Number);
  if ([sh, sm, eh, em].some((v) => Number.isNaN(v))) return false;
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  if (startMin === endMin) return false;
  let local = Math.floor((ts / 60000 + UTC_OFFSET_MIN) % 1440);
  if (local < 0) local += 1440;
  return startMin < endMin ? local >= startMin && local < endMin : local >= startMin || local < endMin;
}

function formatMessage(event) {
  const isDigest = event.type === 'digest';
  const user = event.user || { name: 'Студент', device: 'unknown' };
  const userLine = user.device && user.device !== 'unknown'
    ? `Пользователь: ${user.name} (${user.device})`
    : `Пользователь: ${user.name}`;
  const lines = isDigest
    ? [`MediLingua · ${LABELS.digest}`, event.text || 'Сводка активности']
    : [`MediLingua · ${LABELS[event.type] || event.type}`, userLine];
  if (!isDigest && event.plan) lines.push(`Тариф: ${event.plan}${event.amount ? ` · ${event.amount}` : ''}`);
  else if (!isDigest && event.amount) lines.push(`Сумма: ${event.amount}`);
  if (!isDigest && event.text) lines.push(event.text);
  lines.push(`Время: ${timeFmt.format(new Date(event.ts))} (UTC+5)`);
  if (event.link && user.device !== 'unknown') lines.push(`Профиль: ${event.link}`);
  return lines.join('\n');
}

async function sendTelegram(env, text) {
  const token = String(env.TELEGRAM_BOT_TOKEN || '');
  const chatId = String(env.TELEGRAM_CHAT_ID || '');
  if (!token || !chatId) return false;
  try {
    const response = await telegramFetch(env)(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text }),
    });
    const data = await response.json().catch(() => null);
    if (!data?.ok) log(`Telegram API error: ${data?.description || `HTTP ${response.status}`}`);
    return Boolean(data && data.ok);
  } catch (error) {
    log(`Telegram request error: ${String(error).slice(0, 160)}`);
    return false;
  }
}

async function sendEmail(env, subject, message) {
  const email = String(env.NOTIFY_EMAIL || '');
  if (!email) return false;
  try {
    const response = await fetch(`https://formsubmit.co/ajax/${encodeURIComponent(email)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ subject, message, _captcha: 'false', _subject: subject }),
    });
    const data = await response.json().catch(() => null);
    return Boolean(data && (data.success === 'true' || data.success === true || response.ok));
  } catch {
    return false;
  }
}

function previousDelivery(deliveries, id) {
  return deliveries[id] && typeof deliveries[id] === 'object' ? deliveries[id] : {};
}

function allConfiguredDone(delivery, telegramConfigured, emailConfigured) {
  const tgDone = delivery?.tg === true;
  const mailDone = delivery?.mail === true;
  return (!telegramConfigured || tgDone) && (!emailConfigured || mailDone);
}

function hasChannelProgress(delivery) {
  return delivery?.tg === true || delivery?.mail === true;
}

async function deliverEvent(event, deliveries, types, quiet, cfg, stats) {
  const previous = previousDelivery(deliveries, event.id);
  if (previous.skipped) return { changed: false, waiting: 0 };
  // Старые записи без меток каналов считаем уже обработанными прежним поллером.
  if (previous.ts && previous.tg === undefined && previous.mail === undefined) return { changed: false, waiting: 0 };
  const tgDone = previous.tg === true;
  const mailDone = previous.mail === true;
  const tgNeeded = cfg.telegramConfigured && !tgDone;
  const mailNeeded = cfg.emailConfigured && !mailDone;
  if ((cfg.telegramConfigured || cfg.emailConfigured) && allConfiguredDone(previous, cfg.telegramConfigured, cfg.emailConfigured)) return { changed: false, waiting: 0 };

  if (types[event.type] === false) {
    deliveries[event.id] = { ...previous, ts: Date.now(), skipped: true };
    stats.marked += 1;
    return { changed: true, waiting: 0 };
  }
  if (inQuiet(Date.now(), quiet)) return { changed: false, waiting: 0 };
  const recent = recentSent.get(event.id);
  if (recent && Date.now() - recent < 120_000 && !tgDone && !mailDone) return { changed: false, waiting: 0 };
  if (!tgNeeded && !mailNeeded) return { changed: false, waiting: 1 };

  const message = formatMessage(event);
  const label = LABELS[event.type] || event.type;
  const tg = tgNeeded ? await sendTelegram(cfg.env, message) : tgDone;
  const mail = mailNeeded ? await sendEmail(cfg.env, `[MediLingua] ${label} — ${event.user?.name || 'Админ'}`, message) : mailDone;
  const tgOk = !tgNeeded || tg;
  const mailOk = !mailNeeded || mail;
  const nextDelivery = {
    ...previous,
    ts: Date.now(),
    tg: tgDone || tg === true,
    mail: mailDone || mail === true,
  };
  const anyNeededChannelSucceeded = (tgNeeded && tg) || (mailNeeded && mail);
  if (anyNeededChannelSucceeded) {
    deliveries[event.id] = nextDelivery;
    stats.sent += 1;
    stats.marked += 1;
  }
  const allDoneNow = (!cfg.telegramConfigured || nextDelivery.tg) && (!cfg.emailConfigured || nextDelivery.mail);
  if (allDoneNow && (cfg.telegramConfigured || cfg.emailConfigured)) {
    recentSent.set(event.id, Date.now());
    if (recentSent.size > 1000) recentSent.clear();
  }
  const delay = ((Date.now() - event.ts) / 1000).toFixed(1);
  log(`SEND ${event.id} type=${event.type} tg=${tgNeeded ? (tg ? 'ok' : 'fail') : (tgDone ? 'ok' : 'off')} mail=${mailNeeded ? (mail ? 'ok' : 'fail') : (mailDone ? 'ok' : 'off')} delay=${delay}s`);
  return { changed: anyNeededChannelSucceeded, waiting: !tgOk || !mailOk ? 1 : 0 };
}

function markDigestSources(group, deliveries, now, asDigest, stats) {
  for (const event of group.sources) {
    const previous = previousDelivery(deliveries, event.id);
    deliveries[event.id] = {
      ...previous,
      ts: now,
      skipped: true,
      ...(asDigest ? { digest: true } : {}),
    };
    stats.marked += 1;
  }
}

/**
 * Один тик поллера (в проде — по cron каждую минуту). Никогда не бросает исключений:
 * сбой сети/хоста возвращается в отчёте {ok:false, reason}, ничего не записывая.
 */
export async function runNotifyTick(env = {}) {
  if (running) return { ok: false, reason: 'busy' };
  running = true;
  const stats = { sent: 0, marked: 0, waiting: 0 };
  try {
    const fetchImpl = legacyFetch(env);
    const base = String(env.LEGACY_REGISTRY_URL || '');
    if (!base || base === 'undefined') return { ok: false, reason: 'no-legacy-url' };
    const journalUrl = `${base}${JOURNAL_SUFFIX}`;
    const settingsUrl = `${base}${SETTINGS_SUFFIX}`;
    const doneUrl = `${base}${DONE_SUFFIX}`;

    const [journalDoc, settingsDoc, doneDoc] = await Promise.all([
      getDoc(fetchImpl, journalUrl),
      getDoc(fetchImpl, settingsUrl),
      getDoc(fetchImpl, doneUrl),
    ]);
    // Любой сбой чтения → выходим ДО отправки и ДО записи отметок (защита от
    // потери отметок и повторной рассылки).
    if (journalDoc.error || settingsDoc.error || doneDoc.error) {
      return { ok: false, reason: 'legacy-read-failed' };
    }

    const journal = normalizeJournal(journalDoc.value);
    const doneRaw = doneDoc.value;
    const deliveries = doneRaw && typeof doneRaw === 'object' && !Array.isArray(doneRaw) ? doneRaw : {};
    const settings = settingsDoc.value && typeof settingsDoc.value === 'object' ? settingsDoc.value : {};
    const quiet = settings.quiet && typeof settings.quiet === 'object' ? settings.quiet : { enabled: false };
    const types = settings.types && typeof settings.types === 'object' ? settings.types : {};
    const telegramConfigured = Boolean(env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID);
    const emailConfigured = Boolean(env.NOTIFY_EMAIL);
    const cfg = { env, telegramConfigured, emailConfigured };
    const now = Date.now();
    let changed = false;
    let waiting = 0;
    const immediate = [];
    const bucketEvents = new Map();
    const digestGroups = new Map();

    for (const event of journal) {
      if (!event || !event.id || event.type === 'digest') continue;
      const previous = previousDelivery(deliveries, event.id);
      if (previous.skipped || previous.digest) continue;
      if (shouldSkipEvent(event, now)) {
        if (!hasChannelProgress(previous)) {
          deliveries[event.id] = { ...previous, ts: now, skipped: true };
          stats.marked += 1;
          changed = true;
        }
        continue;
      }
      if (types[event.type] === false) {
        if (!hasChannelProgress(previous)) {
          deliveries[event.id] = { ...previous, ts: now, skipped: true };
          stats.marked += 1;
          changed = true;
        }
        continue;
      }

      // События, уже отправленные прежним поллером, не включаем в новую сводку.
      if (isDigestType(event.type) && (hasChannelProgress(previous) || (previous.ts && previous.tg === undefined && previous.mail === undefined))) continue;

      const bucket = hourBucket(event.ts);
      if (!bucketEvents.has(bucket)) bucketEvents.set(bucket, []);
      bucketEvents.get(bucket).push(event);
      if (isDigestType(event.type)) {
        if (isDigestStale(bucket, now)) {
          deliveries[event.id] = { ...previous, ts: now, skipped: true };
          stats.marked += 1;
          changed = true;
          continue;
        }
        if (!isDigestReady(bucket, now)) continue;
        if (!digestGroups.has(bucket)) digestGroups.set(bucket, { bucket, sources: [], events: [], digest: null });
        digestGroups.get(bucket).sources.push(event);
      } else {
        immediate.push(event);
      }
    }

    for (const group of digestGroups.values()) {
      group.events = bucketEvents.get(group.bucket) || [];
      group.digest = buildDigest(group.events, group.bucket);
      if (!group.digest) {
        markDigestSources(group, deliveries, now, false, stats);
        changed = true;
        continue;
      }
      const previous = previousDelivery(deliveries, group.digest.id);
      if (previous.skipped) {
        markDigestSources(group, deliveries, now, false, stats);
        changed = true;
        continue;
      }
      if ((telegramConfigured || emailConfigured) && allConfiguredDone(previous, telegramConfigured, emailConfigured)) {
        markDigestSources(group, deliveries, now, true, stats);
        changed = true;
        continue;
      }
      immediate.push(group.digest);
    }

    for (const event of immediate) {
      const result = await deliverEvent(event, deliveries, types, quiet, cfg, stats);
      changed = changed || result.changed;
      waiting += result.waiting;
    }

    // Отмечаем исходные события только после успешной доставки всей сводки.
    for (const group of digestGroups.values()) {
      if (!group.digest) continue;
      const delivery = previousDelivery(deliveries, group.digest.id);
      if ((telegramConfigured || emailConfigured) && allConfiguredDone(delivery, telegramConfigured, emailConfigured)) {
        markDigestSources(group, deliveries, now, true, stats);
        changed = true;
      }
    }

    // Heartbeat для админ-панели: пока в очереди есть необработанные события,
    // свежая запись __poller_hb__ в отметках говорит «поллер активен».
    const pending = journal.filter((e) => e && e.id && !deliveries[e.id] && types[e.type] !== false).length;
    if (pending > 0) {
      const hb = previousDelivery(deliveries, HEARTBEAT_KEY);
      if (!hb.ts || now - hb.ts > HEARTBEAT_EVERY_MS) {
        deliveries[HEARTBEAT_KEY] = { ts: now };
        changed = true;
      }
    }

    if (waiting && now - lastWaitLog > 60_000) {
      lastWaitLog = now;
      log(`WAIT ${waiting} событий в очереди — проверьте Telegram/email и запуск поллера`);
    }
    if (changed) {
      const trimmed = Object.fromEntries(Object.entries(deliveries).sort((a, b) => (b[1]?.ts || 0) - (a[1]?.ts || 0)).slice(0, DONE_TRIM));
      const ok = await putJson(fetchImpl, doneUrl, trimmed);
      if (!ok) return { ok: false, reason: 'done-write-failed', ...stats, waiting, pending };
    }
    return { ok: true, ...stats, waiting, pending };
  } catch (error) {
    log('ERR', String(error).slice(0, 200));
    return { ok: false, reason: String(error && error.message || error).slice(0, 160), ...stats };
  } finally {
    running = false;
  }
}
