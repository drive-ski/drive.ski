/**
 * drive.ski - Zero-Cookie, Zero-PII First-Party Product Analytics Client
 *
 * Posts sanitized, PII-stripped event batches to our own first-party edge
 * endpoint (`/_p`) with zero third-party analytics SDKs or vendors, zero
 * cookies, zero raw street addresses, zero GPS coordinates, and zero
 * block-level (5-6 char) geohashes.
 */

import { looksLikeStreetQuery } from './places_search.js';
import { getRegionTimezone, isFromMountain } from './core/region.js';

/**
 * Runtime analytics config. Served network-first with cache fallback via sw.js
 * so toggles take effect online while the PWA still boots cleanly offline.
 * While `endpoint` is empty, analytics runs silently with zero network calls.
 */
export const ANALYTICS_CONFIG = Object.freeze({
  enabled: true,
  endpoint: '/_p',
  appVersion: '2.2',
  flushMs: 3500,
  maxBatchSize: 15,
});

export const ANALYTICS_STORAGE_KEY = 'drive_ski_analytics_v1';
export const SESSION_STORAGE_KEY = 'drive_ski_session_v1';

const SESSION_IDLE_MS = 30 * 60 * 1000;
const MAX_PAYLOAD_BYTES = 15 * 1024;
const MAX_QUEUE_SIZE = 60;
const DAY_MS = 24 * 60 * 60 * 1000;

const BOT_UA_RE =
  /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|playwright|puppeteer|phantom|facebookexternalhit|whatsapp|slackbot|discordbot|twitterbot|telegrambot|linkedinbot|applebot|imessagelinkpreview|curl\/|wget\/|python-requests/i;
const GEOHASH_RE = /^[0-9b-hjkmnp-z]+$/i;
const STREET_TOKEN_RE =
  /\b(st|street|ave|avenue|rd|road|blvd|boulevard|dr|drive|ln|lane|ct|court|way|pkwy|parkway|pl|place|cir|circle|trl|trail|hwy|highway|apt|unit|ste|suite)\b/i;
const BLOCKED_PROP_KEYS = new Set([
  '$current_url',
  '$initial_current_url',
  '$referrer',
  '$initial_referrer',
  '$set_once',
  '$ip',
  'ip',
]);

function makeId(prefix = 'ds') {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID().replace(/-/g, '')}`;
  }
  const rand = Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 12);
  return `${prefix}_${Date.now().toString(36)}_${rand}`;
}

export function isBotEnvironment(ua = '', webdriver = false) {
  if (webdriver) return true;
  if (!ua || typeof ua !== 'string') return false;
  return BOT_UA_RE.test(ua);
}

export function toCoarseOriginZone(geohash) {
  const clean = String(geohash || '').trim().toLowerCase();
  if (clean.length < 4 || !GEOHASH_RE.test(clean)) return null;
  return clean.slice(0, 4);
}

export function sanitizePagePath(rawPath) {
  const clean = String(rawPath || '/').split(/[?#]/, 1)[0].trim();
  if (!clean) return '/';
  const normalized = clean.startsWith('/') ? clean : `/${clean}`;
  return normalized.length <= 64 ? normalized : '/';
}

export function sanitizeReferrerHost(rawReferrer, currentHost = '') {
  if (!rawReferrer || typeof rawReferrer !== 'string') return null;
  try {
    const host = new URL(rawReferrer).hostname.toLowerCase().replace(/^www\./, '');
    const own = String(currentHost || '').toLowerCase().replace(/^www\./, '');
    if (!host || host.length > 96 || (own && host === own)) return null;
    return host;
  } catch {
    return null;
  }
}

export function sanitizeSearchMiss(rawQuery) {
  const q = String(rawQuery || '').trim();
  if (!q) return { miss_kind: 'street_or_numeric', query_sanitized: null };
  if (
    q.length < 2 ||
    q.length > 32 ||
    looksLikeStreetQuery(q) ||
    /\d/.test(q) ||
    /[@,#/]/.test(q) ||
    STREET_TOKEN_RE.test(q) ||
    !/^[a-zA-Z\s.\-']+$/.test(q)
  ) {
    return { miss_kind: 'street_or_numeric', query_sanitized: null };
  }
  return {
    miss_kind: 'place_name',
    query_sanitized: q.toLowerCase().replace(/\s+/g, ' '),
  };
}

export function sanitizeErrorSource(rawFile) {
  const clean = String(rawFile || '').split(/[?#]/, 1)[0].trim();
  if (!clean) return null;
  const parts = clean.split('/').filter(Boolean);
  const tail = parts.slice(-2).join('/');
  return tail && tail.length <= 64 ? tail : null;
}

export function extractSafeUtm(rawSearch = '') {
  const out = {};
  if (!rawSearch || typeof rawSearch !== 'string') return out;
  try {
    const params = new URLSearchParams(rawSearch);
    for (const key of ['utm_source', 'utm_medium', 'utm_campaign']) {
      const val = params.get(key);
      if (val) {
        const safe = val.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '');
        if (safe && safe.length <= 48) out[key] = safe;
      }
    }
  } catch { /* ignore malformed search */ }
  return out;
}

export function getMountainClockParts(nowMs = Date.now(), tz = null) {
  const d = new Date(nowMs);
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: tz || getRegionTimezone(),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const parts = {};
  for (const p of fmt.formatToParts(d)) parts[p.type] = p.value;
  const dowMap = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 };
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute) % 60;
  return {
    used_date_mt: `${parts.year}-${parts.month}-${parts.day}`,
    used_dow_mt: dowMap[parts.weekday] ?? 0,
    used_hour_mt: hour,
    used_minute_mt: minute,
    localEpochMs: Date.UTC(year, month - 1, day, hour, minute, 0),
  };
}

export function classifyLeadBucket(leadS) {
  if (!Number.isFinite(leadS)) return 'unknown';
  if (leadS < 0) return 'past';
  if (leadS < 7200) return 'live_0_2h';
  if (leadS < 21600) return 'morning_2_6h';
  if (leadS < 64800) return 'night_before_6_18h';
  if (leadS < 172800) return 'storm_18_48h';
  return 'outlook_48h_plus';
}

export function computeLeadMetrics(targetDateIso, targetHour, nowMs = Date.now()) {
  const clock = getMountainClockParts(nowMs);
  const m = String(targetDateIso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) {
    return {
      used_date_mt: clock.used_date_mt,
      used_dow_mt: clock.used_dow_mt,
      used_hour_mt: clock.used_hour_mt,
      lead_s: null,
      lead_bucket: 'unknown',
    };
  }
  const hr = Number.isFinite(targetHour) ? Math.max(0, Math.min(23, Math.round(targetHour))) : 7;
  const targetLocalMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), hr, 0, 0);
  const leadS = Math.round((targetLocalMs - clock.localEpochMs) / 1000);
  return {
    used_date_mt: clock.used_date_mt,
    used_dow_mt: clock.used_dow_mt,
    used_hour_mt: clock.used_hour_mt,
    lead_s: leadS,
    lead_bucket: classifyLeadBucket(leadS),
  };
}

export function classifyEntrySource({ hadUrlRoute = false, hadSavedState = false, referrerHost = null, utmSource = null }) {
  if (hadUrlRoute && !hadSavedState) return 'shared_link';
  if (hadUrlRoute && hadSavedState) return 'returning_link';
  if (referrerHost || utmSource) return 'referrer';
  if (hadSavedState) return 'returning_saved';
  return 'direct';
}

function readJsonStorage(storage, key) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonStorage(storage, key, obj) {
  if (!storage) return;
  try {
    storage.setItem(key, JSON.stringify(obj));
  } catch { /* private mode / quota */ }
}

export function readOptOutFlag(localStore = globalThis.localStorage) {
  const saved = readJsonStorage(localStore, ANALYTICS_STORAGE_KEY);
  return Boolean(saved?.optOut);
}

export function writeOptOutFlag(optOut, localStore = globalThis.localStorage) {
  const prev = readJsonStorage(localStore, ANALYTICS_STORAGE_KEY) || {};
  const next = optOut
    ? { optOut: true }
    : { ...prev, optOut: false };
  writeJsonStorage(localStore, ANALYTICS_STORAGE_KEY, next);
  return Boolean(next.optOut);
}

export function createAnalyticsClient(options = {}) {
  const cfg = { ...ANALYTICS_CONFIG, ...(options.config || {}) };
  const localStore = options.localStorage !== undefined ? options.localStorage : globalThis.localStorage;
  const sessionStore = options.sessionStorage !== undefined ? options.sessionStorage : globalThis.sessionStorage;
  const nowFn = typeof options.now === 'function' ? options.now : () => Date.now();
  const win = options.window !== undefined ? options.window : globalThis.window;
  const doc = options.document !== undefined ? options.document : globalThis.document;
  const nav = options.navigator !== undefined ? options.navigator : globalThis.navigator;
  const sendTransport = options.transport || null;

  const queue = [];
  let flushTimer = null;
  let visitorState = null;
  let sessionState = null;
  let lifecycleBound = false;
  let memOptOut = false;

  const isBot = isBotEnvironment(nav?.userAgent || '', Boolean(nav?.webdriver));

  function isActive() {
    if (!cfg.enabled || !cfg.endpoint || isBot || memOptOut) return false;
    return !readOptOutFlag(localStore);
  }

  function ensureVisitorAndSession(nowMs) {
    const clock = getMountainClockParts(nowMs);
    const prevV = visitorState || readJsonStorage(localStore, ANALYTICS_STORAGE_KEY) || {};
    const prevS = sessionState || readJsonStorage(sessionStore, SESSION_STORAGE_KEY);

    let sessionRolled = false;
    if (!prevS || !prevS.sid || nowMs - Number(prevS.lastAt || 0) > SESSION_IDLE_MS) {
      sessionState = { sid: makeId('ses'), startedAt: nowMs, lastAt: nowMs };
      sessionRolled = true;
    } else {
      sessionState = { ...prevS, lastAt: nowMs };
    }
    writeJsonStorage(sessionStore, SESSION_STORAGE_KEY, sessionState);

    if (!prevV.vid) {
      visitorState = {
        vid: makeId('vis'),
        optOut: false,
        firstSeenAt: nowMs,
        lastSeenAt: nowMs,
        lastVisitDay: clock.used_date_mt,
        visitCount: 1,
        activeDays: 1,
        prevSeenAt: null,
      };
    } else {
      const isNewDay = prevV.lastVisitDay !== clock.used_date_mt;
      visitorState = {
        vid: prevV.vid,
        optOut: false,
        firstSeenAt: Number(prevV.firstSeenAt || nowMs),
        lastSeenAt: nowMs,
        lastVisitDay: clock.used_date_mt,
        visitCount: Number(prevV.visitCount || 1) + (sessionRolled ? 1 : 0),
        activeDays: Number(prevV.activeDays || 1) + (isNewDay ? 1 : 0),
        prevSeenAt: sessionRolled ? Number(prevV.lastSeenAt || prevV.firstSeenAt || nowMs) : (prevV.prevSeenAt ?? null),
      };
    }
    writeJsonStorage(localStore, ANALYTICS_STORAGE_KEY, {
      vid: visitorState.vid,
      optOut: false,
      firstSeenAt: visitorState.firstSeenAt,
      lastSeenAt: visitorState.lastSeenAt,
      lastVisitDay: visitorState.lastVisitDay,
      visitCount: visitorState.visitCount,
      activeDays: visitorState.activeDays,
    });
    return { visitor: visitorState, session: sessionState, sessionRolled };
  }

  function getViewportBucket() {
    const w = Number(win?.innerWidth || 0);
    if (!w) return 'unknown';
    if (w < 640) return 'sm';
    if (w < 1024) return 'md';
    return 'lg';
  }

  function isStandalonePwa() {
    if (nav?.standalone === true) return true;
    if (typeof win?.matchMedia === 'function') {
      try {
        return Boolean(win.matchMedia('(display-mode: standalone)').matches);
      } catch {
        return false;
      }
    }
    return false;
  }

  function deliverPayload(payloadObj, useBeacon = false) {
    const endpoint = String(cfg.endpoint || '').trim();
    if (!endpoint) return false;
    const body = JSON.stringify(payloadObj);
    if (sendTransport) {
      sendTransport({ endpoint, body, payload: payloadObj, useBeacon });
      return true;
    }
    if (useBeacon && nav && typeof nav.sendBeacon === 'function' && typeof Blob !== 'undefined') {
      try {
        const ok = nav.sendBeacon(endpoint, new Blob([body], { type: 'text/plain' }));
        if (ok) return true;
      } catch { /* fall through to keepalive fetch */ }
    }
    if (typeof globalThis.fetch === 'function') {
      try {
        globalThis.fetch(endpoint, {
          method: 'POST',
          keepalive: true,
          credentials: 'omit',
          headers: { 'Content-Type': 'text/plain' },
          body,
        }).catch(() => {});
        return true;
      } catch {
        return false;
      }
    }
    return false;
  }

  function flush(useBeacon = false) {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!isActive() || queue.length === 0) {
      queue.length = 0;
      return 0;
    }
    let sentCount = 0;
    while (queue.length > 0) {
      const batch = [];
      let approxBytes = 64;
      while (queue.length > 0 && batch.length < cfg.maxBatchSize) {
        const nextEv = queue[0];
        const sz = JSON.stringify(nextEv).length + 2;
        if (batch.length > 0 && approxBytes + sz > MAX_PAYLOAD_BYTES) break;
        batch.push(queue.shift());
        approxBytes += sz;
      }
      if (batch.length === 0) break;
      deliverPayload({ batch }, useBeacon);
      sentCount += batch.length;
    }
    return sentCount;
  }

  function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      flush(false);
    }, cfg.flushMs);
    if (typeof flushTimer.unref === 'function') flushTimer.unref();
  }

  function bindLifecycle() {
    if (lifecycleBound || !win || !doc) return;
    lifecycleBound = true;
    win.addEventListener?.('pagehide', () => flush(true));
    doc.addEventListener?.('visibilitychange', () => {
      if (doc.visibilityState === 'hidden') flush(true);
    });
  }

  function track(eventName, props = {}) {
    if (!isActive() || !eventName) return null;
    bindLifecycle();
    const nowMs = nowFn();
    const { visitor, session } = ensureVisitorAndSession(nowMs);
    const clock = getMountainClockParts(nowMs);

    const safeProps = {};
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined) continue;
      if (BLOCKED_PROP_KEYS.has(k)) {
        continue;
      }
      safeProps[k] = v;
    }

    const record = {
      event: String(eventName),
      distinct_id: visitor.vid,
      timestamp: new Date(nowMs).toISOString(),
      properties: {
        $insert_id: makeId('ev'),
        $session_id: session.sid,
        $lib: 'drive-ski-beacon',
        app_version: cfg.appVersion,
        page_path: sanitizePagePath(win?.location?.pathname || '/'),
        is_pwa: isStandalonePwa(),
        viewport_bucket: getViewportBucket(),
        used_date_mt: clock.used_date_mt,
        used_dow_mt: clock.used_dow_mt,
        used_hour_mt: clock.used_hour_mt,
        ...safeProps,
      },
    };

    if (queue.length >= MAX_QUEUE_SIZE) queue.shift();
    queue.push(record);
    if (queue.length >= cfg.maxBatchSize) {
      flush(false);
    } else {
      scheduleFlush();
    }
    return record;
  }

  function trackSessionStart({ hadUrlRoute = false, hadSavedState = false } = {}) {
    if (!isActive()) return null;
    const nowMs = nowFn();
    const { visitor } = ensureVisitorAndSession(nowMs);
    const referrerHost = sanitizeReferrerHost(doc?.referrer || '', win?.location?.hostname || '');
    const utm = extractSafeUtm(win?.location?.search || '');
    const daysSinceFirst = Math.max(0, Math.round((nowMs - visitor.firstSeenAt) / DAY_MS));
    const daysSincePrev =
      visitor.prevSeenAt != null ? Math.max(0, Math.round((nowMs - visitor.prevSeenAt) / DAY_MS)) : null;

    return track('session_start', {
      entry_source: classifyEntrySource({
        hadUrlRoute,
        hadSavedState,
        referrerHost,
        utmSource: utm.utm_source || null,
      }),
      referrer_host: referrerHost,
      utm_source: utm.utm_source || null,
      utm_medium: utm.utm_medium || null,
      utm_campaign: utm.utm_campaign || null,
      is_returning: visitor.visitCount > 1,
      visit_number: visitor.visitCount,
      active_days: visitor.activeDays,
      days_since_first_visit: daysSinceFirst,
      days_since_prev_visit: daysSincePrev,
    });
  }

  function setOptOut(optOut) {
    memOptOut = Boolean(optOut);
    const val = writeOptOutFlag(memOptOut, localStore);
    if (memOptOut || val) {
      queue.length = 0;
      visitorState = null;
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
    }
    return memOptOut || val;
  }

  return {
    isActive,
    isOptedOut: () => memOptOut || readOptOutFlag(localStore),
    setOptOut,
    track,
    trackSessionStart,
    flush,
    getQueueLength: () => queue.length,
  };
}

export function isOriginOutsideGrid(origin, feeders) {
  const b = feeders?.bounds;
  if (!b || !origin || !Number.isFinite(origin.lat) || !Number.isFinite(origin.lon)) return false;
  return origin.lat < b.lat_min || origin.lat > b.lat_max || origin.lon < b.lon_min || origin.lon > b.lon_max;
}

export function buildTripEventProps({ vm, activePt = null, feeders = null, resortFeed = null, fallbackResort = '', fallbackDir = 'wb', fallbackGeohash = '', detourActive = false, hasAlert = false, nowMs = Date.now() }) {
  if (!vm) return {};
  const bestPt = vm.bestHour !== null ? vm.hourly.find((h) => h.hour === vm.bestHour) : vm.hourly[0];
  const pt = activePt || bestPt || null;
  const activeHour = pt && Number.isFinite(pt.hour) ? Math.round(pt.hour) : null;
  const lead = computeLeadMetrics(vm.date?.date, vm.bestHour ?? activeHour ?? (isFromMountain(vm.dir) ? 15 : 7), nowMs);
  const genMs = resortFeed?.generated_at_utc ? Date.parse(resortFeed.generated_at_utc) : NaN;
  const feedAgeS = Number.isFinite(genMs) ? Math.max(0, Math.round((nowMs - genMs) / 1000)) : null;
  return {
    resort: String(vm.resort?.slug || fallbackResort || '').toLowerCase(),
    dir: String(vm.dir || fallbackDir || 'wb').toLowerCase(),
    target_date: vm.date?.date || null,
    target_day_kind: vm.date?.isHoliday ? 'holiday' : (vm.date?.dayKind || null),
    horizon_days: Number.isFinite(vm.date?.horizonDays) ? vm.date.horizonDays : null,
    active_hour: activeHour,
    best_hour: Number.isFinite(vm.bestHour) ? vm.bestHour : null,
    lead_s: lead.lead_s,
    lead_bucket: lead.lead_bucket,
    origin_zone: toCoarseOriginZone(vm.origin?.geohash || fallbackGeohash),
    origin_hub_id: vm.origin?.hubId || null,
    origin_snapped: Boolean(vm.origin?.snapped),
    origin_outside_grid: isOriginOutsideGrid(vm.origin, feeders),
    best_duration_s: bestPt && Number.isFinite(bestPt.durationS) ? Math.round(bestPt.durationS) : null,
    confidence_pct: Number.isFinite(vm.confidencePct) ? Math.round(vm.confidencePct) : null,
    verdict: vm.verdict || null,
    data_quality: vm.resort?.dataQuality || null,
    traffic_model: vm.resort?.trafficModel || null,
    detour_active: Boolean(detourActive),
    has_alert: Boolean(hasAlert),
    past_window: Boolean(vm.pastWindow),
    feed_age_s: feedAgeS,
  };
}

export function bindAppLinkAndErrorTracking(client, getContext) {
  if (typeof document !== 'undefined') {
    document.querySelectorAll('.ds-zone-foot a').forEach((link) => {
      link.addEventListener('click', () => {
        const href = String(link.getAttribute('href') || '');
        const target = href.includes('about.html')
          ? 'about'
          : href.includes('agents.html')
            ? 'agents'
            : 'other';
        client.track('outbound_clicked', { ...(getContext() || {}), target });
        client.flush(true);
      });
    });
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('error', (e) => {
      const ctx = getContext() || {};
      client.track('client_error', {
        error_kind: 'runtime',
        error_name: e.error?.name || 'Error',
        source_file: sanitizeErrorSource(e.filename || ''),
        line: Number.isFinite(e.lineno) ? e.lineno : null,
        resort: ctx.resort || null,
      });
    });
    window.addEventListener('unhandledrejection', (e) => {
      const ctx = getContext() || {};
      const r = e?.reason;
      const errName = r instanceof Error
        ? (r.name || 'Error')
        : (typeof r === 'object' && r !== null && typeof r.name === 'string' && r.name.trim() ? r.name.trim() : 'Rejection');
      client.track('client_error', {
        error_kind: 'unhandled_rejection',
        error_name: errName,
        source_file: sanitizeErrorSource(r?.fileName || 'js/app.js'),
        line: Number.isFinite(r?.lineNumber) ? r.lineNumber : null,
        resort: ctx.resort || null,
      });
    });
  }
}

export function trackDebouncedSearchMiss(client, timerRef, lastKeyRef, { query, hasStreetOptIn, resort, delayMs = 850 }) {
  clearTimeout(timerRef.id);
  timerRef.id = setTimeout(() => {
    const sanitized = sanitizeSearchMiss(query);
    const missKey = `${sanitized.miss_kind}|${sanitized.query_sanitized || ''}`;
    if (missKey === lastKeyRef.value) return;
    lastKeyRef.value = missKey;
    client.track('origin_search_miss', {
      miss_kind: sanitized.miss_kind,
      query_sanitized: sanitized.query_sanitized,
      street_optin_shown: Boolean(hasStreetOptIn),
      resort,
    });
  }, delayMs);
}

export const analytics = createAnalyticsClient();
