// Клиент прогресс-синхронизации (п. 3) и чтения рейтинга (п. 7) для сайта на GitHub Pages.
// Чистый модуль без зависимостей. Хранилище по умолчанию — localStorage (синхронная запись ДО отправки в сеть:
// переживает закрытие вкладки/приложения, даже если ответ сервера не успел прийти).
// Никакой привязки по имени: идентификатор — только profileId (ML-...), секрет авторизации — Bearer-токен.

import {
  deepMerge, isPlainObject, eventsFromUsmleResults, eventsFromGermanResults, eventsFromFspResults,
} from '../shared/core.mjs';

export const LS_PREFIX = 'ml-d1-sync-';
const KEY_OUTBOX = LS_PREFIX + 'outbox-v1';
const KEY_PROGRESS_SEEN = LS_PREFIX + 'progress-seen-v1';
const KEY_SERVER_PROFILE = LS_PREFIX + 'server-profile-v1';
const KEY_CREDS = LS_PREFIX + 'creds-v1';
export const KEY_LEADERBOARD_CACHE = 'ml-leaderboard-cache-v1';

export function createLocalStorageBackend(ls) {
  return {
    getItem: (k) => { try { return ls.getItem(k); } catch { return null; } },
    setItem: (k, v) => { ls.setItem(k, v); },
    removeItem: (k) => { try { ls.removeItem(k); } catch {} },
  };
}

// Простой адаптер для тестов или нестандартной среды (имитирует localStorage через Map).
export function createMemoryLocalStorage(initial = {}) {
  const map = new Map(Object.entries(initial).map(([k, v]) => [k, String(v)]));
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: (k) => { map.delete(String(k)); },
    dump: () => Object.fromEntries(map.entries()),
    _map: map,
  };
}

function randomOpId() {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  return [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
}

export function applyQueuedPatches(baseProfile, pendingPatchItems) {
  let out = isPlainObject(baseProfile) ? { ...baseProfile } : {};
  for (const item of pendingPatchItems) {
    if (item.type === 'patch') out = deepMerge(out, item.patch);
  }
  return out;
}

export function readAuthFromLocalStorage(backend) {
  try {
    const raw = backend.getItem(KEY_CREDS);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
}

export function saveAuthToLocalStorage(backend, { profileId, token, recoveryKey }) {
  const prev = readAuthFromLocalStorage(backend) || {};
  const next = {
    ...prev,
    profileId: profileId || prev.profileId,
    token: token || prev.token,
    recoveryKey: recoveryKey || prev.recoveryKey || null,
    savedAt: new Date().toISOString(),
  };
  backend.setItem(KEY_CREDS, JSON.stringify(next));
  // Синхронизируем видимый для фронтенда ml-device-token, ТОЛЬКО когда браузер использует localStorage-токен.
  // (В Android window.Android.getDeviceToken() берётся самим приложением напрямую — profileId должен совпадать с ним при создании/claim.)
  return next;
}

export function applyEntitlementsToLocalStorage(backend, source) {
  const lsLike = {
    getItem: backend.getItem,
    setItem: backend.setItem,
    removeItem: backend.removeItem,
  };
  const nowSec = Math.floor(Date.now() / 1000);
  if (source.localStorageUpdates) {
    for (const [k, v] of Object.entries(source.localStorageUpdates)) {
      if (v != null) backend.setItem(k, String(v));
    }
  } else if (source.profile) {
    const p = source.profile;
    const pU = Number(p.premiumUntil) || 0;
    const mU = Number(p.mockUntil) || 0;
    // Бессрочный premium (premium=true без premiumUntil) -> bridge сохраняет флаг из ml-admin-users / ml-profile;
    // секунды для ml-premium-until ставим только если есть срок (0 — если срок истёк и lifetime не активен).
    backend.setItem('ml-premium-until', String(pU));
    backend.setItem('ml-mock-until', String(mU));
    void nowSec;
  }
  // Синхронизируем ml-profile.premiumUntil и ml-admin-users, которые читает assets/library-premium-bridge.js!
  try {
    const pRaw = backend.getItem('ml-profile');
    const pObj = pRaw ? JSON.parse(pRaw) : {};
    if (source.profile || source.localStorageUpdates) {
      const pU = source.profile ? (Number(source.profile.premiumUntil) || 0) : Number(backend.getItem('ml-premium-until') || 0);
      const pFlag = pU > Math.floor(Date.now() / 1000) || !!(source.profile && source.profile.premium && !pU);
      pObj.premiumUntil = pU;
      const profStr = JSON.stringify(pObj);
      lsLike.setItem('ml-profile', profStr);
      // ml-admin-users — локальный массив, который мерджит bridge и redesign.js
      const admRaw = backend.getItem('ml-admin-users');
      const adm = admRaw ? JSON.parse(admRaw) : [];
      if (Array.isArray(adm)) {
        const devId = (source.profile && source.profile.id) || (readAuthFromLocalStorage(backend) || {}).profileId || backend.getItem('ml-device-token');
        const idx = adm.findIndex((u) => u && (u.id === devId || u.device === devId));
        const entry = { ...(idx >= 0 ? adm[idx] : {}), id: devId, device: devId, premium: pFlag, premiumUntil: pU };
        if (idx >= 0) adm[idx] = entry; else if (devId) adm.push(entry);
        if (devId) lsLike.setItem('ml-admin-users', JSON.stringify(adm));
      }
    }
  } catch {}
}

// Главный синхронизатор очереди (устойчив к офлайну, закрытию вкладки и конфликтам).
export class D1SyncClient {
  constructor({
    apiUrl,
    profileId = null,
    token = null,
    backend,            // { getItem, setItem, removeItem } — синхронный (например createLocalStorageBackend(window.localStorage))
    fetchImpl = null,   // инжектируется для тестов (обёртки с обрывом связи/таймаутом)
    timeoutMs = 8000,
    baseBackoffMs = 1500,
    maxBackoffMs = 60000,
    onState = null,     // callback({ status, pendingCount, lastError, nextRetryAt })
    onProfile = null,   // callback(localProfile) — локальное отображение (сервер + ещё неподтверждённые правки)
    windowLike = null,  // окно браузера (для подписки на online/visibilitychange), в тестах инжектируется
    autoKick = true,    // по умолчанию сразу ставит таймер отправки на изменения/ретраи; в тестах можно задать false и звать flush() вручную
  }) {
    this.autoKick = autoKick;
    this.apiUrl = String(apiUrl || '').replace(/\/+$/, '');
    const saved = readAuthFromLocalStorage(backend) || {};
    this.profileId = profileId || saved.profileId || null;
    this.token = token || saved.token || null;
    if (this.profileId && this.token && (saved.profileId !== this.profileId || saved.token !== this.token)) {
      saveAuthToLocalStorage(backend, { profileId: this.profileId, token: this.token });
    }
    this.backend = backend;
    this.fetchImpl = fetchImpl || ((...a) => fetch(...a));
    this.timeoutMs = timeoutMs;
    this.baseBackoffMs = baseBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.onState = onState;
    this.onProfile = onProfile;
    this.windowLike = windowLike || (typeof window !== 'undefined' ? window : null);

    this.running = false;
    this.inFlight = false;
    this.failStreak = 0;
    this.timer = null;
    this.stopped = false;
    this._listeners = [];
    this._bindEvents();
    this.emitState('idle');
  }

  _bindEvents() {
    if (!this.windowLike || !this.windowLike.addEventListener) return;
    const kick = () => { if (!this.stopped) this.kick(0); };
    const onVis = () => {
      if (this.windowLike.document && this.windowLike.document.visibilityState === 'visible') kick();
    };
    this.windowLike.addEventListener('online', kick);
    this.windowLike.addEventListener('pageshow', kick);
    this.windowLike.addEventListener('visibilitychange', onVis);
    this._listeners.push(['online', kick], ['pageshow', kick], ['visibilitychange', onVis]);
  }

  // Вызывается при закрытии страницы/остановке: очередь УЖЕ на диске, просто пытаемся отправить с keepalive (fire-and-forget).
  flushOnPageHide() {
    const items = this.getOutbox();
    if (!items.length || !this.profileId || !this.token) return false;

    // ВАЖНО про браузерный лимит fetch(..., {keepalive:true}):
    // Chrome/Firefox ограничивают СУММАРНОЕ количество байт всех keepalive-запросов страницы в ~64 КиБ (65536 байт).
    // Если размер превышен, браузер мгновенно отклоняет запрос с TypeError и данные теряются при закрытии!
    // Поэтому шлём МАКСИМУМ два лёгких запроса (progress отдельно + объединённый PATCH отдельно) с жёстким лимитом тел:
    //  - progress до 50 событий суммарным JSON-телом не больше 32000 символов;
    //  - объединённый PATCH — без тяжёлых строк > 14000 символов (большие base64-аватарки дошлются из localStorage позже обычным запросом),
    //    суммарным JSON-телом не больше 26000 символов. 32000 + 26000 = 58000 < 65536 байт с запасом!
    const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` };
    const baseEnc = encodeURIComponent(this.profileId);
    const requests = [];

    const progItems = items.filter((i) => i.type === 'progress');
    if (progItems.length) {
      const evs = [];
      let budget = 31800;
      for (const it of progItems.slice(0, 50)) {
        const s = JSON.stringify(it.event);
        if (s.length > budget) {
          if (!evs.length) continue; // одно событие больше лимита keepalive -> оставим на обычную отправку из outbox
          break;
        }
        evs.push(it.event);
        budget -= s.length + 2;
      }
      if (evs.length) {
        requests.push({
          url: `${this.apiUrl}/v1/profiles/${baseEnc}/progress`,
          method: 'POST',
          body: JSON.stringify({ events: evs }),
        });
      }
    }

    const patchItems = items.filter((i) => i.type === 'patch');
    if (patchItems.length) {
      let combined = {};
      for (const p of patchItems) {
        const cleanPatch = {};
        for (const [k, v] of Object.entries(p.patch || {})) {
          if (typeof v === 'string' && v.length > 14000) continue; // тяжёлый base64/аватар не рискует сломать keepalive
          cleanPatch[k] = v;
        }
        combined = deepMerge(combined, cleanPatch);
      }
      // Оставляем поля по порядку в пределах бюджета тела:
      const slim = {};
      let budget = 25500;
      for (const [k, v] of Object.entries(combined)) {
        const s = JSON.stringify([k, v]).length + 2;
        if (s > budget) continue;
        slim[k] = v;
        budget -= s;
      }
      if (Object.keys(slim).length) {
        requests.push({
          url: `${this.apiUrl}/v1/profiles/${baseEnc}`,
          method: 'PATCH',
          body: JSON.stringify({ patch: slim, opId: patchItems[patchItems.length - 1].opId }),
        });
      }
    }

    let sentAny = false;
    for (const r of requests) {
      try {
        const p = this.fetchImpl(r.url, {
          method: r.method,
          headers,
          body: r.body,
          keepalive: true,
          cache: 'no-store',
        });
        if (p && typeof p.catch === 'function') p.catch(() => {});
        sentAny = true;
      } catch {}
    }
    // Очередь НЕ очищаем здесь: мы не знаем, успел ли сервер применить запрос до закрытия вкладки!
    // При следующем запуске отправка повторится с теми же opId / eventId и сервер дедуплицирует их.
    return sentAny;
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.windowLike && this.windowLike.removeEventListener) {
      for (const [ev, fn] of this._listeners) this.windowLike.removeEventListener(ev, fn);
    }
  }

  getOutbox() {
    try {
      const raw = this.backend.getItem(KEY_OUTBOX);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch { return []; }
  }

  _saveOutbox(arr) {
    // Одна атомарная синхронная запись localStorage — до любого сетевого вызова.
    this.backend.setItem(KEY_OUTBOX, JSON.stringify(arr));
    if (this.onState) this.onState({ status: this.running ? 'syncing' : 'pending', pendingCount: arr.length });
  }

  getServerProfileCache() {
    try {
      const raw = this.backend.getItem(KEY_SERVER_PROFILE);
      return raw ? JSON.parse(raw) : null;
    } catch { return null; }
  }

  _saveServerProfile(p) {
    this.backend.setItem(KEY_SERVER_PROFILE, JSON.stringify(p));
  }

  getLocalViewProfile() {
    const server = this.getServerProfileCache() || {};
    return applyQueuedPatches(server, this.getOutbox());
  }

  _emitLocalProfile() {
    if (this.onProfile) this.onProfile(this.getLocalViewProfile());
  }

  // Поставить изменения профиля в очередь (только незащищённые поля; сервер дополнительно игнорирует xp/premium и т.п.).
  enqueuePatch(patch) {
    if (!isPlainObject(patch) || !Object.keys(patch).length) return null;
    const items = this.getOutbox();
    // Каждый пункт очереди хранит свой неизменный opId.
    // а идемпотентность обеспечивается тем, что patch задаёт значения полей (повтор даёт тот же результат).
    const item = { type: 'patch', opId: randomOpId(), patch: { ...patch }, enqueuedAt: new Date().toISOString() };
    items.push(item);
    this._saveOutbox(items);
    this._emitLocalProfile();
    if (this.autoKick) this.kick(150);
    return item.opId;
  }

  // Поставить события прогресса (результаты тестов). Дедуплицируем по eventId и против уже подтверждённых сервером.
  enqueueProgress(events) {
    if (!Array.isArray(events) || !events.length) return 0;
    let seenObj = {};
    try { seenObj = JSON.parse(this.backend.getItem(KEY_PROGRESS_SEEN) || '{}'); } catch { seenObj = {}; }
    const items = this.getOutbox();
    const queuedIds = new Set(items.filter((i) => i.type === 'progress').map((i) => i.event.eventId));
    let added = 0;
    for (const e of events) {
      if (!e || typeof e.eventId !== 'string' || !e.eventId) continue;
      if (seenObj[e.eventId] || queuedIds.has(e.eventId)) continue;
      items.push({ type: 'progress', event: { ...e }, enqueuedAt: new Date().toISOString() });
      queuedIds.add(e.eventId);
      added++;
    }
    if (added) {
      this._saveOutbox(items);
      if (this.autoKick) this.kick(150);
    }
    return added;
  }

  // Собирает прогресс из локальных массивов приложения (ml-results, ml-german-results, ml-fsp-results).
  enqueueFromLocalStorageArrays({ results = [], germanResults = [], fspResults = [] }) {
    const evs = [
      ...eventsFromUsmleResults(results),
      ...eventsFromGermanResults(germanResults),
      ...eventsFromFspResults(fspResults),
    ];
    return this.enqueueProgress(evs);
  }

  // Принять состояние с сервера (например после claim/recover/GET /v1/me) — сохраняет поверх неподтверждённые локальные правки.
  applyRemoteProfile(profile) {
    if (isPlainObject(profile)) {
      this._saveServerProfile(profile);
      applyEntitlementsToLocalStorage(this.backend, { profile });
      this._emitLocalProfile();
    }
  }

  // Забрать актуальный профиль с сервера (GET /v1/me).
  async pullProfile() {
    if (!this.profileId || !this.token) return { ok: false, error: 'not_authenticated' };
    try {
      const r = await this.fetchImpl(`${this.apiUrl}/v1/me`, {
        headers: { Authorization: `Bearer ${this.token}` },
        cache: 'no-store',
      });
      const body = await r.json().catch(() => null);
      if (r.ok && body && body.ok && body.profile) {
        this.applyRemoteProfile(body.profile);
        return { ok: true, profile: this.getLocalViewProfile() };
      }
      return { ok: false, status: r.status, error: body && body.error };
    } catch (e) {
      return { ok: false, error: 'network', detail: String(e && e.message || e) };
    }
  }

  kick(delayMs = 0) {
    if (this.stopped) return;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.timer = setTimeout(() => { this.timer = null; this.flush().catch(() => {}); }, Math.max(0, delayMs));
  }

  _buildBatchRequest(batchItems) {
    // Отправляем только одного типа за HTTP-вызов: сначала все накопленные progress в пачке, иначе patch'и.
    const progressBatch = batchItems.filter((i) => i.type === 'progress').slice(0, 50);
    if (progressBatch.length) {
      return {
        type: 'progress',
        url: `${this.apiUrl}/v1/profiles/${encodeURIComponent(this.profileId)}/progress`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` },
        body: JSON.stringify({ events: progressBatch.map((i) => i.event) }),
        ackOpIds: new Set(),
        ackEventIds: new Set(progressBatch.map((i) => i.event.eventId)),
      };
    }
    const patches = batchItems.filter((i) => i.type === 'patch');
    if (!patches.length) return null;
    // Объединяем все ожидающие патчи глубоким слиянием (deepMerge) — сервер применит поля на свежую ревизию,
    // а из очереди они удаляются только после ответа 2xx, где body.ok === true.
    let combined = {};
    for (const p of patches) combined = deepMerge(combined, p.patch);
    return {
      type: 'patch',
      url: `${this.apiUrl}/v1/profiles/${encodeURIComponent(this.profileId)}`,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.token}` },
      body: JSON.stringify({ patch: combined, opId: patches[patches.length - 1].opId }),
      ackOpIds: new Set(patches.map((p) => p.opId)),
      ackEventIds: new Set(),
    };
  }

  emitState(status, extra = {}) {
    if (this.onState) {
      this.onState({ status, pendingCount: this.getOutbox().length, running: this.inFlight, ...extra });
    }
  }

  async flush() {
    if (this.stopped || this.inFlight) return { ok: false, skipped: this.stopped ? 'stopped' : 'in_flight' };
    if (!this.profileId || !this.token) return { ok: false, error: 'not_authenticated' };
    if (this.windowLike && this.windowLike.navigator && this.windowLike.navigator.onLine === false) {
      this.emitState('offline');
      return { ok: false, error: 'offline' };
    }

    const items = this.getOutbox();
    if (!items.length) {
      this.failStreak = 0;
      this.emitState('synced');
      return { ok: true, synced: 0 };
    }

    const req = this._buildBatchRequest(items);
    if (!req) return { ok: false, error: 'no_sendable_items' };

    this.inFlight = true;
    this.running = true;
    this.emitState('syncing');
    try {
      const r = await this.fetchImpl(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        cache: 'no-store',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const body = await r.json().catch(() => null);

      if (r.ok && body && body.ok) {
        // Сервер подтвердил запись в D1 -> ТОЛЬКО СЕЙЧАС удаляем подтверждённые элементы из persistent-очереди!
        const freshItems = this.getOutbox();
        const remain = freshItems.filter((i) => {
          if (i.type === 'progress' && req.ackEventIds.has(i.event.eventId)) return false;
          if (i.type === 'patch' && req.ackOpIds.has(i.opId)) return false;
          return true; // всё, что поставили в очередь, пока шёл запрос, — остаётся!
        });
        this._saveOutbox(remain);

        if (body.profile) {
          // Сохраняем серверный профиль, но в локальном отображении сохраняем ещё НЕ отправленные правки (remain).
          this._saveServerProfile(body.profile);
          applyEntitlementsToLocalStorage(this.backend, { profile: body.profile });
        }
        if (req.type === 'progress') {
          try {
            const s = JSON.parse(this.backend.getItem(KEY_PROGRESS_SEEN) || '{}');
            for (const eid of req.ackEventIds) s[eid] = Date.now();
            // Ограничиваем словарь 20 000 последних ключей, чтобы localStorage не разрастался бесконечно
            const keys = Object.keys(s);
            const pruned = keys.length > 20000 ? Object.fromEntries(keys.slice(-20000).map((k) => [k, s[k]])) : s;
            this.backend.setItem(KEY_PROGRESS_SEEN, JSON.stringify(pruned));
          } catch {}
        }

        this.failStreak = 0;
        this._emitLocalProfile();
        this.emitState(remain.length ? 'pending' : 'synced');
        this.inFlight = false;
        if (remain.length && !this.stopped && this.autoKick) this.kick(80);
        return { ok: true, remaining: remain.length };
      }

      // Ошибка авторизации (401/403): очередь НЕ стираем! Сообщаем, что нужна повторная привязка.
      if (r.status === 401 || r.status === 403) {
        this.inFlight = false;
        this.emitState('needs_auth', { httpStatus: r.status, error: body && body.error });
        return { ok: false, authError: true, status: r.status };
      }

      // 409 busy_retry / 429 / 5xx — временная ошибка, повторяем позже.
      throw new Error(`HTTP ${r.status}${body && body.error ? ': ' + body.error : ''}`);
    } catch (e) {
      this.failStreak += 1;
      const delay = Math.min(this.maxBackoffMs, this.baseBackoffMs * (2 ** Math.min(6, this.failStreak - 1))) * (0.85 + Math.random() * 0.3);
      this.emitState('retry_scheduled', { lastError: String(e && e.message || e), nextRetryInMs: Math.round(delay) });
      this.inFlight = false;
      if (!this.stopped && this.autoKick) this.kick(Math.round(delay));
      return { ok: false, error: String(e && e.message || e), nextRetryInMs: delay };
    } finally {
      this.running = false;
      this.inFlight = false;
    }
  }
}

// Безопасное чтение лидерборда (п. 7): при временной ошибке API / D1 / сети НЕ возвращает пустой список как новую базу,
// а подставляет последний удачный список из localStorage с флагом stale и ok:true ИЛИ {ok:false} (чтобы вызывающий код не затирал список пустотой).
// Дедупликация и мягкий rate-limit опроса лидерборда внутри вкладки (защита лимитов Workers 100k req/day и D1 rows_read):
const _lbSharedInflight = new Map();
const _lbLastSuccessAt = new Map();

export async function fetchLeaderboardSafe({
  apiUrl,
  limit = 100,
  backend,
  fetchImpl = fetch,
  timeoutMs = 8000,
  minIntervalMs = 0,   // 0 = без ограничения частоты (как раньше); в прод-UI передаём 120000 (раз в 2 минуты)
  respectVisibility = false, // true -> когда вкладка скрыта (visibilityState==='hidden'), используем локальный кэш и НЕ дёргаем сервер
}) {
  const b = backend || createLocalStorageBackend(globalThis.localStorage);
  const url = `${String(apiUrl).replace(/\/+$/, '')}/v1/leaderboard?limit=${encodeURIComponent(limit)}`;

  const localFallback = () => {
    try {
      const raw = b.getItem(KEY_LEADERBOARD_CACHE);
      if (raw) {
        const c = JSON.parse(raw);
        if (c && Array.isArray(c.users) && c.users.length > 0) {
          return { ok: true, users: c.users, stale: true, fromLocalCache: true, cachedAt: c.at, warning: 'api_unavailable_showing_local_cache' };
        }
      }
    } catch {}
    return { ok: false, users: null, stale: false };
  };

  if (respectVisibility && typeof document !== 'undefined' && document.visibilityState === 'hidden') {
    const fb = localFallback();
    if (fb.ok) return { ...fb, reason: 'tab_hidden_skip_poll' };
  }

  const now = Date.now();
  if (minIntervalMs > 0) {
    const lastAt = _lbLastSuccessAt.get(url) || 0;
    if (now - lastAt < minIntervalMs) {
      const cached = localFallback();
      if (cached.ok) return { ...cached, reason: 'min_interval_throttled' };
    }
    if (_lbSharedInflight.has(url)) return _lbSharedInflight.get(url);
  }

  const runFetch = (async () => {
    try {
      const r = await fetchImpl(url, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
      const body = await r.json().catch(() => null);
      if (r.ok && body && body.ok === true && Array.isArray(body.users)) {
        if (!body.stale && body.users.length > 0) {
          _lbLastSuccessAt.set(url, Date.now());
          try { b.setItem(KEY_LEADERBOARD_CACHE, JSON.stringify({ users: body.users, at: new Date().toISOString() })); } catch {}
        }
        return { ok: true, users: body.users, stale: !!body.stale, cachedAt: body.cachedAt || null };
      }
      throw new Error(`HTTP ${r.status}`);
    } catch (e) {
      // Fallback на последний успешный снимок рейтинга на устройстве:
      const fb = localFallback();
      if (fb.ok) return fb;
      // ok:false — фронтенд должен делать как текущий CR: `we.ok && te(we.users)` (не затирать прошлые данные!).
      return { ok: false, users: null, stale: false, error: String(e && e.message || e) };
    } finally {
      if (minIntervalMs > 0) _lbSharedInflight.delete(url);
    }
  })();

  if (minIntervalMs > 0) {
    _lbSharedInflight.set(url, runFetch);
    return runFetch.finally(() => { if (_lbSharedInflight.get(url) === runFetch) _lbSharedInflight.delete(url); });
  }
  return runFetch;
}

// Безопасный аналог hN() из index-v76.js для рейтинга и админки (с проверкой ok перед заменой списка).
export async function hNFromApi({ apiUrl, backend, fetchImpl, timeoutMs = 8000 }) {
  return fetchLeaderboardSafe({ apiUrl, limit: 500, backend, fetchImpl, timeoutMs });
}
