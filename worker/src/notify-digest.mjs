export const HOUR_MS = 60 * 60 * 1000;
export const DIGEST_GRACE_MS = 5 * 60 * 1000;
export const DIGEST_BACKLOG_BUCKETS = 1;
export const EVENT_BACKLOG_MS = 24 * HOUR_MS;

export const DIGEST_TYPES = new Set([
  'visit_entry',
  'visit_exit',
  'activity',
  'registration',
  'audio_error',
]);

const PROFILE_LESS_TYPES = new Set([
  'visit_entry',
  'visit_exit',
  'activity',
  'registration',
  'premium_interest',
  'mock_interest',
]);

export function isDigestType(type) {
  return DIGEST_TYPES.has(type);
}

export function hourBucket(ts) {
  return Math.floor(ts / HOUR_MS);
}

export function isDigestReady(bucket, now) {
  return (bucket + 1) * HOUR_MS + DIGEST_GRACE_MS <= now;
}

export function isDigestStale(bucket, now) {
  const currentBucket = hourBucket(now);
  return bucket < currentBucket - DIGEST_BACKLOG_BUCKETS;
}

export function shouldSkipEvent(event, now) {
  if (!event || !event.id || !Number.isFinite(event.ts)) return true;
  if (event.type === 'test' && now - event.ts > 5 * 60 * 1000) return true;
  if (now - event.ts > EVENT_BACKLOG_MS) return true;
  if (PROFILE_LESS_TYPES.has(event.type) && (!event.user?.device || event.user.device === 'unknown')) return true;
  return false;
}

function userLabel(event) {
  const name = event.user?.name || 'Студент';
  const device = event.user?.device;
  return device && device !== 'unknown' ? `${name} (${device})` : name;
}

function unique(values, limit) {
  return [...new Set(values.filter(Boolean))].slice(0, limit);
}

/** Собирает одну сводку за час; индивидуальные важные события остаются в журнале отдельно. */
export function buildDigest(events, bucket) {
  const digestEvents = events.filter((event) => isDigestType(event.type));
  if (!digestEvents.length) return null;
  const count = (type) => events.filter((event) => event.type === type).length;
  const entries = count('visit_entry');
  const exits = count('visit_exit');
  const registrations = count('registration');
  const activities = count('activity');
  const audioErrors = count('audio_error');
  const tests = count('test_result');
  const premium = count('premium') + count('premium_interest');
  const mock = count('mock_access') + count('mock_interest');
  const paymentErrors = count('payment_error');
  const errorSpikes = count('error_spike');
  const lines = [];

  if (entries || exits) lines.push(`Входы: ${entries} · Выходы: ${exits}`);
  if (registrations) lines.push(`Новых регистраций: ${registrations}`);
  if (activities) {
    lines.push(`Других действий: ${activities}`);
    const recent = digestEvents
      .filter((event) => event.type === 'activity')
      .slice(-4)
      .map((event) => `• ${userLabel(event)}: ${String(event.text || 'действие').slice(0, 140)}`);
    lines.push(...recent);
  }
  if (audioErrors) {
    lines.push(`Ошибки аудио: ${audioErrors}`);
    const messages = unique(digestEvents
      .filter((event) => event.type === 'audio_error')
      .map((event) => String(event.text || '').slice(0, 160)), 2);
    lines.push(...messages.map((message) => `• ${message}`));
  }
  if (tests) lines.push(`Завершено тестов: ${tests}`);
  if (premium || mock) lines.push(`Premium: ${premium} · Мок: ${mock}`);
  if (paymentErrors) lines.push(`Ошибки оплаты: ${paymentErrors}`);
  if (errorSpikes) lines.push(`Всплесков ошибок: ${errorSpikes}`);
  if (!lines.length) lines.push(`Событий в сводке: ${digestEvents.length}`);

  return {
    id: `digest:${bucket}`,
    type: 'digest',
    ts: bucket * HOUR_MS,
    user: { name: 'Админ-отчёт', device: 'hourly' },
    text: lines.join('\n'),
    link: '',
  };
}
