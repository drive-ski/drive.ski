/**
 * drive.ski - Pure TTL feed cache and foreground/resume live refresh controller.
 *
 * Keeps open tabs aligned with minute-by-minute Cloudflare KV publishes while
 * pausing background intervals, deduplicating concurrent requests, and
 * preserving last-known data through canyon cell dead zones.
 */

import { getRegionTimezone, isToMountain } from './region.js';

export const RESORT_CACHE_TTL_MS = 60_000;
export const RECEIPTS_CACHE_TTL_MS = 300_000;
export const LIVE_REFRESH_INTERVAL_MS = 60_000;
export const VISIBILITY_REFRESH_MIN_AGE_MS = 45_000;
export const SW_UPDATE_CHECK_INTERVAL_MS = 1_800_000;
export const PREVIEW_CACHE_MAX_AGE_MS = 20 * 60 * 1000;

const ANALYTICS_STORAGE_KEY = 'drive_ski_analytics_v1';
const SESSION_STORAGE_KEY = 'drive_ski_session_v1';
const EARLY_SESSION_IDLE_MS = 30 * 60 * 1000;
const EARLY_BOT_UA_RE =
  /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|playwright|puppeteer|phantom|facebookexternalhit|whatsapp|slackbot|discordbot|twitterbot|telegrambot|linkedinbot|applebot|imessagelinkpreview|curl\/|wget\/|python-requests/i;
const EARLY_GEOHASH_RE = /^[0-9b-hjkmnp-z]+$/i;

export function isFreshPreviewFeed(feed, nowMs = Date.now(), maxAgeMs = PREVIEW_CACHE_MAX_AGE_MS) {
  const genMs = Date.parse(String(feed?.generated_at_utc || ''));
  if (!Number.isFinite(genMs)) return false;
  const ageMs = nowMs - genMs;
  return Number.isFinite(ageMs) && ageMs >= 0 && ageMs <= maxAgeMs;
}

export async function readCachedJson(url, cacheStorage = globalThis.caches) {
  if (!cacheStorage || typeof cacheStorage.match !== 'function') return null;
  try {
    const hit = await cacheStorage.match(url);
    if (!hit || !hit.ok) return null;
    return await hit.json();
  } catch {
    return null;
  }
}

export function consumeBootPrefetch(win = globalThis.window) {
  const boot = win?.__dsBoot || null;
  if (win && '__dsBoot' in win) {
    try { delete win.__dsBoot; } catch { win.__dsBoot = undefined; }
  }
  return boot;
}

export function adoptOrFetchJson(prefetchedPromise, fallbackFetch) {
  if (!prefetchedPromise) return fallbackFetch();
  return Promise.resolve(prefetchedPromise).then((data) => (data || fallbackFetch()));
}

export async function hydrateBootFeeds({
  resort,
  resortCache,
  boot,
  fetchJson,
  onIndex,
  onPreview,
  onLive,
  onError,
  cacheStorage = globalThis.caches,
  nowMs = () => Date.now(),
}) {
  let resortLiveDone = false;
  let liveSettled = false;
  let previewGen = null;
  let previewHadFeeders = false;

  const resortPrefetch = boot && boot.slug === resort ? boot.resort : null;
  const resortLivePromise = resortCache
    .load(
      resort,
      () => adoptOrFetchJson(resortPrefetch, () => fetchJson(`api/v1/resorts/${resort}.json`)),
      { force: true, fallbackToStale: true },
    )
    .then((data) => {
      resortLiveDone = true;
      return data;
    });
  const feedersLivePromise = adoptOrFetchJson(
    boot?.feeders,
    () => fetchJson('api/v1/feeders.json', { cache: 'default' }),
  ).catch(() => null);
  const indexPromise = adoptOrFetchJson(boot?.index, () => fetchJson('api/v1/index.json'))
    .then((idx) => {
      if (idx) onIndex?.(idx);
      return idx;
    })
    .catch(() => null);

  void Promise.all([
    readCachedJson(`api/v1/resorts/${resort}.json`, cacheStorage),
    readCachedJson('api/v1/feeders.json', cacheStorage),
  ]).then(([cachedResort, cachedFeeders]) => {
    if (resortLiveDone || liveSettled || !cachedResort || !isFreshPreviewFeed(cachedResort, nowMs())) return;
    resortCache.set(resort, cachedResort);
    previewGen = cachedResort.generated_at_utc || null;
    previewHadFeeders = Boolean(cachedFeeders);
    onPreview?.({ resortData: cachedResort, feedersData: cachedFeeders });
  }).catch(() => {});

  try {
    const [resortData, feedersData] = await Promise.all([resortLivePromise, feedersLivePromise]);
    liveSettled = true;
    if (resortData) resortCache.set(resort, resortData);
    onLive?.({ resortData, feedersData, previewGen, previewHadFeeders });
  } catch (err) {
    liveSettled = true;
    onError?.(err, { previewGen });
  }
  return { indexPromise };
}

export function wireDeferredErrorAndLifecycle({
  win,
  analyticsBridge,
  trackClientError,
  getTripProps,
}) {
  const onEarlyError = (ev) => {
    trackClientError(
      'runtime',
      ev?.error || { name: 'Error' },
      ev?.filename || 'js/app.js',
      Number.isFinite(ev?.lineno) ? ev.lineno : null,
    );
  };
  const onEarlyRejection = (ev) => {
    const r = ev?.reason;
    trackClientError('unhandled_rejection', r instanceof Error ? r : { name: typeof r === 'object' ? (r?.name || 'Rejection') : 'Rejection' });
  };
  win.addEventListener('error', onEarlyError);
  win.addEventListener('unhandledrejection', onEarlyRejection);
  win.addEventListener('pagehide', () => analyticsBridge.flushEarlyBounce());
  analyticsBridge.onLoaded((m) => {
    win.removeEventListener('error', onEarlyError);
    win.removeEventListener('unhandledrejection', onEarlyRejection);
    m.bindAppLinkAndErrorTracking(m.analytics, () => getTripProps(m));
  });
}

function formatShareClock(hr) {
  if (!Number.isFinite(hr)) return '';
  const totalMin = Math.round(hr * 60);
  const h24 = ((Math.floor(totalMin / 60) % 24) + 24) % 24;
  const mins = ((totalMin % 60) + 60) % 60;
  const suffix = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 || 12;
  return `${h12}:${String(mins).padStart(2, '0')} ${suffix}`;
}

export function buildShareMessage(vm, activePt = null, fallbackHost = 'drive.ski') {
  if (!vm) return fallbackHost || 'drive.ski';
  const day = String(vm.date?.shortLabel || vm.date?.date || 'Today').trim();
  const origin = String(vm.origin?.displayLabel || 'Denver').trim();
  const resort = String(vm.resort?.short || vm.resort?.name || 'Resort').trim();
  const routeLabel = isToMountain(vm.dir)
    ? `${resort} ${day} from ${origin}`
    : `${resort} -> ${origin} (${day})`;
  if (vm.pastWindow) {
    const lastPt = Array.isArray(vm.hourly) && vm.hourly.length > 0 ? vm.hourly[vm.hourly.length - 1] : null;
    const lastDur = String(lastPt?.durationHuman || '').trim();
    return lastDur ? `${routeLabel}: leave now (~${lastDur})` : `${routeLabel}: check live conditions`;
  }
  if (activePt?.closed || vm.verdict === 'DONT_GO') {
    if (vm.resortClosed && !activePt?.closed) return `${routeLabel}: resort closed (no operations)`;
    const cor = vm.resort?.corridorId || 'corridor';
    return `${routeLabel}: ${cor} closure active`;
  }
  if (!activePt) return routeLabel;
  const leaveClock = formatShareClock(activePt.hour);
  const dur = String(activePt.durationHuman || '').trim();
  const delayMin = Number.isFinite(activePt.delayMin) ? Math.round(activePt.delayMin) : 0;
  const cond = delayMin >= 5 ? `+${delayMin}m delay` : 'clear roads';
  const detail = dur ? ` (${dur}, ${cond})` : '';
  return leaveClock ? `${routeLabel}: leave ${leaveClock}${detail}` : `${routeLabel}${detail}`;
}

function legacyCopyText(doc, text) {
  if (!doc?.body || typeof doc.createElement !== 'function' || typeof doc.execCommand !== 'function') return false;
  const prev = doc.activeElement;
  const field = doc.createElement('textarea');
  field.value = text;
  field.setAttribute('readonly', '');
  field.style.cssText = 'position:fixed;inset-block-start:0;opacity:0';
  doc.body.append(field);
  field.select();
  try {
    return Boolean(doc.execCommand('copy'));
  } catch {
    return false;
  } finally {
    field.remove();
    prev?.focus?.({ preventScroll: true });
  }
}

export function bindShareAndInstallControls({
  win,
  doc,
  nav,
  getShareUrl,
  getShareText,
  onShared,
  onInstalled,
  showToast,
}) {
  doc.getElementById('ds-share-btn')?.addEventListener('click', async () => {
    const url = getShareUrl();
    const text = getShareText();
    if (nav?.share) {
      try {
        await nav.share({ title: 'drive.ski', text, url });
        onShared('native_share');
        return;
      } catch { /* cancelled */ }
    }
    onShared('clipboard_share');
    const hostFallback = win?.location?.host || 'drive.ski';
    const hasSummary = Boolean(text && text !== hostFallback && text !== url);
    const clipPayload = hasSummary ? `${text} ${url}` : url;
    try {
      if (nav?.clipboard?.writeText) {
        await nav.clipboard.writeText(clipPayload);
      } else if (!legacyCopyText(doc, clipPayload)) {
        throw new Error('clipboard_unavailable');
      }
      showToast(hasSummary ? 'Copied timing + link' : 'Copied share link');
    } catch {
      if (legacyCopyText(doc, clipPayload)) {
        showToast(hasSummary ? 'Copied timing + link' : 'Copied share link');
      } else {
        showToast(url);
      }
    }
  });

  const installBtn = doc.getElementById('ds-install-btn');
  const installSep = doc.getElementById('ds-install-sep');
  const setInstallVisible = (show) => {
    if (installBtn) installBtn.hidden = !show;
    if (installSep) installSep.hidden = !show;
  };
  let deferredPrompt = null;
  win.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    setInstallVisible(true);
  });
  installBtn?.addEventListener('click', async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    const choice = await deferredPrompt.userChoice;
    onInstalled(choice?.outcome || 'unknown');
    deferredPrompt = null;
    setInstallVisible(false);
  });
}

function makeEarlyId(prefix = 'ev') {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID().replace(/-/g, '')}`;
  }
  return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export function buildEarlyBouncePayload({
  events = [],
  nowMs = Date.now(),
  pathname = '/',
  localStore = globalThis.localStorage,
  sessionStore = globalThis.sessionStorage,
  userAgent = globalThis.navigator?.userAgent || '',
  webdriver = Boolean(globalThis.navigator?.webdriver),
  innerWidth = Number(globalThis.window?.innerWidth || 0),
  standalone = Boolean(globalThis.navigator?.standalone),
} = {}) {
  if (!Array.isArray(events) || events.length === 0) return null;
  if (webdriver || EARLY_BOT_UA_RE.test(String(userAgent || ''))) return null;
  let prevV = {};
  try {
    const raw = localStore?.getItem?.(ANALYTICS_STORAGE_KEY);
    if (raw) prevV = JSON.parse(raw) || {};
  } catch { prevV = {}; }
  if (prevV?.optOut) return null;

  let prevS = null;
  try {
    const rawS = sessionStore?.getItem?.(SESSION_STORAGE_KEY);
    if (rawS) prevS = JSON.parse(rawS);
  } catch { prevS = null; }
  const sid =
    prevS?.sid && nowMs - Number(prevS.lastAt || 0) <= EARLY_SESSION_IDLE_MS
      ? String(prevS.sid)
      : makeEarlyId('ses');
  try {
    sessionStore?.setItem?.(
      SESSION_STORAGE_KEY,
      JSON.stringify({ sid, startedAt: prevS?.startedAt || nowMs, lastAt: nowMs }),
    );
  } catch { /* private mode */ }

  const vid = prevV?.vid ? String(prevV.vid) : makeEarlyId('vis');
  if (!prevV?.vid) {
    let lastVisitDay = new Date(nowMs).toISOString().split('T')[0];
    try {
      const parts = new Intl.DateTimeFormat('en-CA', { timeZone: getRegionTimezone(), year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(nowMs));
      const y = parts.find((p) => p.type === 'year')?.value;
      const m = parts.find((p) => p.type === 'month')?.value;
      const d = parts.find((p) => p.type === 'day')?.value;
      if (y && m && d) lastVisitDay = `${y}-${m}-${d}`;
    } catch { /* fallback to UTC date */ }
    try {
      localStore?.setItem?.(
        ANALYTICS_STORAGE_KEY,
        JSON.stringify({ vid, optOut: false, firstSeenAt: nowMs, lastSeenAt: nowMs, lastVisitDay, visitCount: 1, activeDays: 1 }),
      );
    } catch { /* private mode */ }
  }

  const cleanPath = String(pathname || '/').split(/[?#]/, 1)[0].trim() || '/';
  const safePath = cleanPath.startsWith('/') && cleanPath.length <= 64 ? cleanPath : '/';
  const vp = !innerWidth ? 'unknown' : innerWidth < 640 ? 'sm' : innerWidth < 1024 ? 'md' : 'lg';
  const iso = new Date(nowMs).toISOString();

  const batch = [];
  for (const item of events) {
    if (!item?.event) continue;
    const props = {
      $insert_id: makeEarlyId('ev'),
      $session_id: sid,
      $lib: 'drive-ski-beacon',
      app_version: '2.2',
      page_path: safePath,
      is_pwa: Boolean(standalone),
      viewport_bucket: vp,
    };
    for (const [k, v] of Object.entries(item.properties || {})) {
      if (v === undefined || v === null) continue;
      if (k === 'origin_zone') {
        const clean = String(v).trim().toLowerCase();
        if (clean.length >= 4 && EARLY_GEOHASH_RE.test(clean)) props.origin_zone = clean.slice(0, 4);
      } else {
        props[k] = v;
      }
    }
    batch.push({ event: String(item.event), distinct_id: vid, timestamp: iso, properties: props });
  }
  return batch.length > 0 ? { batch } : null;
}

export function createDeferredAnalyticsBridge({
  loadModule = () => import('../analytics.js'),
  sendBeacon = (url, body) => {
    if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function' || typeof Blob === 'undefined') {
      return false;
    }
    try {
      return navigator.sendBeacon(url, new Blob([body], { type: 'text/plain' }));
    } catch {
      return false;
    }
  },
  getEnv = () => ({
    nowMs: Date.now(),
    pathname: typeof window !== 'undefined' ? window.location.pathname : '/',
    localStore: typeof localStorage !== 'undefined' ? localStorage : null,
    sessionStore: typeof sessionStorage !== 'undefined' ? sessionStorage : null,
    userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : '',
    webdriver: Boolean(typeof navigator !== 'undefined' && navigator.webdriver),
    innerWidth: typeof window !== 'undefined' ? Number(window.innerWidth || 0) : 0,
    standalone: Boolean(typeof navigator !== 'undefined' && navigator.standalone),
  }),
} = {}) {
  let mod = null;
  let loadPromise = null;
  let earlyFlushed = false;
  const pendingOps = [];
  const earlyEvents = [];
  const onLoadHooks = [];

  function defer(op, earlyEvent = null) {
    if (mod) { op(mod); return; }
    if (earlyFlushed) return;
    if (pendingOps.length >= 60) pendingOps.shift();
    pendingOps.push(op);
    if (earlyEvent) {
      if (earlyEvents.length >= 60) earlyEvents.shift();
      earlyEvents.push(earlyEvent);
    }
  }

  function flushEarlyBounce() {
    if (mod || earlyFlushed || earlyEvents.length === 0) return false;
    earlyFlushed = true;
    const records = earlyEvents.splice(0, earlyEvents.length);
    pendingOps.length = 0;
    const payload = buildEarlyBouncePayload({ events: records, ...getEnv() });
    if (!payload) return false;
    return sendBeacon('/_p', JSON.stringify(payload));
  }

  function load() {
    if (mod) return Promise.resolve(mod);
    if (loadPromise) return loadPromise;
    loadPromise = Promise.resolve()
      .then(() => loadModule())
      .then((loaded) => {
        mod = loaded;
        for (const hook of onLoadHooks.splice(0, onLoadHooks.length)) hook(loaded);
        if (!earlyFlushed) {
          for (const op of pendingOps.splice(0, pendingOps.length)) op(loaded);
        } else {
          pendingOps.length = 0;
        }
        earlyEvents.length = 0;
        return loaded;
      })
      .catch(() => {
        loadPromise = null;
        return null;
      });
    return loadPromise;
  }

  function onLoaded(fn) {
    if (mod) fn(mod);
    else onLoadHooks.push(fn);
  }

  return {
    defer,
    flushEarlyBounce,
    load,
    onLoaded,
    isLoaded: () => Boolean(mod),
    getModule: () => mod,
    isEarlyFlushed: () => earlyFlushed,
  };
}

export function createTtlFeedCache({ ttlMs = RESORT_CACHE_TTL_MS, now = () => Date.now() } = {}) {
  const entries = new Map();
  const inflight = new Map();

  function get(key) {
    return entries.get(key)?.data ?? null;
  }

  function has(key) {
    return entries.has(key);
  }

  function getFetchedAt(key) {
    return entries.get(key)?.fetchedAtMs ?? 0;
  }

  function isFresh(key) {
    const entry = entries.get(key);
    return Boolean(entry && (now() - entry.fetchedAtMs) < ttlMs);
  }

  function set(key, data) {
    entries.set(key, { data, fetchedAtMs: now() });
    return data;
  }

  async function load(key, fetcher, { force = false, fallbackToStale = true } = {}) {
    if (!force && isFresh(key)) return entries.get(key).data;
    let req = inflight.get(key);
    if (!req) {
      req = Promise.resolve()
        .then(fetcher)
        .then((data) => {
          entries.set(key, { data, fetchedAtMs: now() });
          return data;
        })
        .finally(() => {
          inflight.delete(key);
        });
      inflight.set(key, req);
    }
    try {
      return await req;
    } catch (err) {
      if (fallbackToStale && entries.has(key)) return entries.get(key).data;
      throw err;
    }
  }

  return { get, has, getFetchedAt, isFresh, set, load };
}

export function createLiveRefreshController({
  refresh,
  isHidden = () => false,
  isOnline = () => true,
  now = () => Date.now(),
  intervalMs = LIVE_REFRESH_INTERVAL_MS,
  minVisibilityAgeMs = VISIBILITY_REFRESH_MIN_AGE_MS,
  setIntervalFn = (...args) => globalThis.setInterval(...args),
  clearIntervalFn = (id) => globalThis.clearInterval(id),
} = {}) {
  let lastRefreshAtMs = now();
  let inFlight = null;
  let timerId = null;

  function markFresh() {
    lastRefreshAtMs = now();
  }

  function getLastRefreshAt() {
    return lastRefreshAtMs;
  }

  async function trigger(reason = 'manual', { force = false } = {}) {
    if (reason === 'interval' && isHidden()) return { refreshed: false, skipped: 'hidden' };
    if (!isOnline()) return { refreshed: false, skipped: 'offline' };
    if (!force) {
      const ageMs = now() - lastRefreshAtMs;
      if (reason === 'visibility' && ageMs < minVisibilityAgeMs) {
        return { refreshed: false, skipped: 'fresh' };
      }
      if (reason === 'interval' && ageMs < Math.floor(intervalMs * 0.85)) {
        return { refreshed: false, skipped: 'recent' };
      }
    }
    if (inFlight) return inFlight;

    inFlight = Promise.resolve()
      .then(() => refresh(reason))
      .then(
        (ok) => {
          const refreshed = ok !== false;
          if (refreshed) lastRefreshAtMs = now();
          return { refreshed, reason };
        },
        () => ({ refreshed: false, reason, failed: true }),
      )
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  }

  function start() {
    if (timerId !== null) return;
    timerId = setIntervalFn(() => {
      void trigger('interval');
    }, intervalMs);
  }

  function stop() {
    if (timerId === null) return;
    clearIntervalFn(timerId);
    timerId = null;
  }

  return { start, stop, trigger, markFresh, getLastRefreshAt };
}

export function isPopoverOpen(id) {
  const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
  if (!el || typeof el.matches !== 'function') return false;
  try {
    return el.matches(':popover-open');
  } catch {
    return false;
  }
}

export function isPickerPopoverOpen() {
  return (
    isPopoverOpen('ds-origin-pop') ||
    isPopoverOpen('ds-resort-pop') ||
    isPopoverOpen('ds-date-pop')
  );
}

export function bindLiveRefreshLifecycle({
  refresh,
  getSwRegistration = () => null,
  onPendingRenderRelease = null,
  intervalMs = LIVE_REFRESH_INTERVAL_MS,
  minVisibilityAgeMs = VISIBILITY_REFRESH_MIN_AGE_MS,
  swUpdateIntervalMs = SW_UPDATE_CHECK_INTERVAL_MS,
  now = () => Date.now(),
} = {}) {
  let lastSwUpdateCheckMs = now();
  const maybeCheckSwUpdate = () => {
    const reg = getSwRegistration();
    if (!reg || typeof reg.update !== 'function') return;
    const nowMs = now();
    if (nowMs - lastSwUpdateCheckMs < swUpdateIntervalMs) return;
    lastSwUpdateCheckMs = nowMs;
    reg.update().catch(() => {});
  };

  const controller = createLiveRefreshController({
    refresh,
    isHidden: () => Boolean(typeof document !== 'undefined' && document.hidden),
    isOnline: () => (typeof navigator === 'undefined' ? true : navigator.onLine !== false),
    now,
    intervalMs,
    minVisibilityAgeMs,
  });
  controller.start();

  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        void controller.trigger('visibility');
        maybeCheckSwUpdate();
      }
    });
    if (typeof onPendingRenderRelease === 'function') {
      for (const popId of ['ds-origin-pop', 'ds-resort-pop', 'ds-date-pop']) {
        document.getElementById(popId)?.addEventListener('toggle', (e) => {
          if (e.newState === 'closed' && !isPickerPopoverOpen()) {
            onPendingRenderRelease();
          }
        });
      }
    }
  }

  if (typeof window !== 'undefined') {
    window.addEventListener('pageshow', (e) => {
      if (e.persisted) {
        void controller.trigger('pageshow', { force: true });
        maybeCheckSwUpdate();
      }
    });
    window.addEventListener('online', () => {
      void controller.trigger('online', { force: true });
    });
  }

  return controller;
}

const MORNING_VISIT_KEY = 'drive_ski_morning_wb_v1';
const MORNING_WB_START_HR = 4.0;
const MORNING_WB_END_HR = 10.5;
const SMART_RETURN_START_HR = 11.5;
const SMART_RETURN_END_HR = 17.5;

function parseFeedLocalClock(localTime) {
  const m = String(localTime || '').match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})/);
  return m ? { date: m[1], hour: Number(m[2]), min: Number(m[3]) } : null;
}

export function recordMorningWbVisit(vm, { isGoingUp, fallbackResort = '' } = {}) {
  if (!vm || vm.date?.key !== 'today' || !isGoingUp) return;
  const clk = parseFeedLocalClock(vm.localTime);
  if (!clk || clk.date !== vm.date.date) return;
  const hrFloat = clk.hour + clk.min / 60;
  if (hrFloat < MORNING_WB_START_HR || hrFloat > MORNING_WB_END_HR) return;
  try {
    localStorage.setItem(MORNING_VISIT_KEY, JSON.stringify({ date: clk.date, resort: vm.resort?.slug || fallbackResort }));
  } catch { /* private mode */ }
}

export function shouldSmartFlipToReturn({ localTime, canBuildReturnVm }) {
  const clk = parseFeedLocalClock(localTime);
  if (!clk) return false;
  const hrFloat = clk.hour + clk.min / 60;
  if (hrFloat < SMART_RETURN_START_HR || hrFloat > SMART_RETURN_END_HR) return false;
  let morningRec = null;
  try {
    const raw = localStorage.getItem(MORNING_VISIT_KEY);
    morningRec = raw ? JSON.parse(raw) : null;
  } catch { return false; }
  if (!morningRec || morningRec.date !== clk.date) return false;
  return Boolean(typeof canBuildReturnVm === 'function' && canBuildReturnVm(clk.date));
}

export function escHtml(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function showToastMessage(msg, doc = document) {
  const el = doc?.getElementById('ds-toast');
  if (!el) return;
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(el._timer);
  el._timer = setTimeout(() => { el.hidden = true; }, 2200);
}

export function hidePopoverById(id, doc = document) {
  const el = doc?.getElementById(id);
  if (el && typeof el.hidePopover === 'function') {
    try { el.hidePopover(); } catch { /* already closed */ }
  }
}

export function loadSavedAppState(storageKey) {
  try {
    const raw = localStorage.getItem(storageKey);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

export function saveAppState(storageKey, payload) {
  try { localStorage.setItem(storageKey, JSON.stringify(payload)); }
  catch { /* private mode */ }
}

export async function fetchJsonNoCache(url, { cache = 'no-cache' } = {}) {
  const res = await fetch(url, { cache });
  if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
  return res.json();
}
