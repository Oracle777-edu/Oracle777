// Чистые (без DOM/сети) helpers для моста уведомлений.
// Зачем: очередь уведомлений админки лежит ОДНИМ документом на legacy-хосте
//   <base>-admin-events        = { _json: [ {id,type,ts,text,link,user:{device,name}}, ... ] }
//   <base>-admin-events-done   = { <eventId>: {tg:bool, mail:bool, digest:bool, skipped:bool, ts} }
//   <base>-admin-notify-settings = { types:{...}, quiet:{enabled,start,end} }
// Клиент делает read-modify-write всего массива, поэтому две открытые вкладки стирают события
// друг друга — по факту в боёвке из 301 события лишь 131 помечены обработанными, 176 потеряны.
// Здесь собираются документы так, чтобы запись никогда не теряла чужие события.

export const NOTIFY_SUFFIXES = ['-admin-events', '-admin-events-done', '-admin-notify-settings'];
export const NOTIFY_EVENTS_CAP = 600;      // документ не должен расти бесконечно (сейчас 88 КБ на 301 событие)
export const NOTIFY_RETRY_CAP = 200;

// Совпадение строгое по суффиксам: <base> и <base>-grants/-revoke/-blocked сюда НЕ попадают.
export function isNotifyLegacyKey(baseKey, key) {
  if (typeof key !== 'string' || typeof baseKey !== 'string' || !baseKey) return false;
  return NOTIFY_SUFFIXES.some((s) => key === baseKey + s);
}

// Бандл принимает и [_json:[...]] и [_json:"<string>"], и голый массив — нормализуем все формы.
export function toArrayDoc(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    const j = value._json;
    if (Array.isArray(j)) return j;
    if (typeof j === 'string') { try { const p = JSON.parse(j); return Array.isArray(p) ? p : []; } catch { return []; } }
    return Object.values(value);
  }
  if (typeof value === 'string') { try { const p = JSON.parse(value); return Array.isArray(p) ? p : []; } catch { return []; } }
  return [];
}

export function toObjectDoc(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (Array.isArray(value._json)) return null; // это документ-массив, не словарь
    if (typeof value._json === 'string') { try { const p = JSON.parse(value._json); return p && typeof p === 'object' && !Array.isArray(p) ? p : {}; } catch { return {}; } }
    return value;
  }
  if (typeof value === 'string') { try { const p = JSON.parse(value); return p && typeof p === 'object' && !Array.isArray(p) ? p : {}; } catch { return {}; } }
  return {};
}

const evId = (e) => (e && typeof e === 'object' && typeof e.id === 'string' && e.id) ? e.id : null;
const evTs = (e) => Number(e && (e.ts ?? e.at ?? e.createdAt)) || 0;

// Объединение по id. При конфликте берём более «свежую» версию (больше полей / есть delivered-статус),
// но никогда не выбрасываем то, что есть у другой стороны.
export function mergeEvents(remoteArr, incomingArr, cap = NOTIFY_EVENTS_CAP) {
  const byId = new Map();
  const anon = [];
  for (const list of [remoteArr, incomingArr]) {
    if (!Array.isArray(list)) continue;
    for (const e of list) {
      const id = evId(e);
      if (!id) { anon.push(e); continue; }
      const prev = byId.get(id);
      if (!prev) { byId.set(id, e); continue; }
      const score = (x) => Object.keys(x || {}).length + (x && x.sent ? 10 : 0);
      byId.set(id, score(e) >= score(prev) ? e : prev);
    }
  }
  const all = [...byId.values(), ...anon].sort((a, b) => evTs(a) - evTs(b));
  return all.length > cap ? all.slice(all.length - cap) : all;
}

export function mergeDone(remoteObj, incomingObj) {
  return { ...(remoteObj || {}), ...(incomingObj || {}) };
}

export function mergeSettings(remoteObj, incomingObj) {
  const r = remoteObj || {}; const i = incomingObj || {};
  return {
    ...r, ...i,
    types: { ...(r.types || {}), ...(i.types || {}) },
    quiet: { ...(r.quiet || {}), ...(i.quiet || {}) },
  };
}

// Возвращает тело, которое надо отправить на legacy-хост, и число реально добавленных событий
// (чтобы мост понимал, был ли lost-update).
export function buildMergedBody(key, baseKey, remoteValue, incomingValue) {
  if (key === baseKey + '-admin-events') {
    const before = toArrayDoc(remoteValue).length;
    const merged = mergeEvents(toArrayDoc(remoteValue), toArrayDoc(incomingValue));
    return { body: { _json: merged }, added: Math.max(0, merged.length - before), merged };
  }
  if (key === baseKey + '-admin-events-done') {
    const merged = mergeDone(toObjectDoc(remoteValue), toObjectDoc(incomingValue));
    return { body: merged, added: 0, merged };
  }
  if (key === baseKey + '-admin-notify-settings') {
    const merged = mergeSettings(toObjectDoc(remoteValue), toObjectDoc(incomingValue));
    return { body: merged, added: 0, merged };
  }
  return { body: incomingValue, added: 0, merged: incomingValue };
}

// Очередь повторных попыток (когда legacy-хост недоступен): не теряем ни одно событие.
export function pushRetry(queue, item, cap = NOTIFY_RETRY_CAP) {
  const list = Array.isArray(queue) ? queue : [];
  const next = [...list.filter((x) => !(x && item && x.key === item.key)), item];
  return next.slice(-cap);
}

export function dropRetry(queue, item) {
  const list = Array.isArray(queue) ? queue : [];
  return list.filter((x) => !(x && item && x.key === item.key));
}
