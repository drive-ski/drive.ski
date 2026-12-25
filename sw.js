/* drive.ski service worker: network-first HTML/data/analytics, cache-first versioned shell */
const ASSET_VERSION = '54';
const SHELL_CACHE = `drive-ski-shell-v${ASSET_VERSION}`;
const DATA_CACHE = `drive-ski-data-v${ASSET_VERSION}`;
const VER_QS = `?v=${ASSET_VERSION}`;

const SHELL_URLS = [
  './',
  './manifest.webmanifest',
  `./styles/app.css${VER_QS}`,
  `./js/analytics.js${VER_QS}`,
  `./js/app.js${VER_QS}`,
  `./js/core/approach_composition.js${VER_QS}`,
  `./js/core/golden.js${VER_QS}`,
  `./js/core/live_refresh.js${VER_QS}`,
  `./js/core/observed_actuals.js${VER_QS}`,
  `./js/core/parking_ops.js${VER_QS}`,
  `./js/core/region.js${VER_QS}`,
  `./js/curve.js${VER_QS}`,
  `./js/geohash.js${VER_QS}`,
  `./js/places_search.js${VER_QS}`,
  `./js/sheets/corridor_ribbon.js${VER_QS}`,
  `./js/sheets/feedback.js${VER_QS}`,
  `./js/sheets/receipts.js${VER_QS}`,
  `./js/sheets/receipts_data.js${VER_QS}`,
  `./js/sheets/receipts_supplements.js${VER_QS}`,
  `./js/uncertainty.js${VER_QS}`,
  `./js/view_model.js${VER_QS}`,
  `./js/why_sheet.js${VER_QS}`,
  `./icons/icon.svg${VER_QS}`,
];

function stripServerTiming(response) {
  if (
    !response ||
    !response.headers ||
    typeof response.headers.has !== 'function' ||
    !response.headers.has('server-timing') ||
    typeof Response !== 'function' ||
    typeof Headers !== 'function'
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.delete('server-timing');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function precacheFresh(cache) {
  await Promise.all(
    SHELL_URLS.map(async (url) => {
      const req = url.includes(VER_QS) ? new Request(url) : new Request(url, { cache: 'reload' });
      const res = await fetch(req);
      if (!res.ok) throw new Error(`Precache failed (${res.status}): ${url}`);
      await cache.put(url, url === './' ? stripServerTiming(res) : res);
    }),
  );
}

function isBypassPath(pathname) {
  return (
    pathname === '/_billing' ||
    pathname.startsWith('/_billing/') ||
    pathname === '/_p' ||
    pathname.startsWith('/_p/') ||
    pathname === '/_feedback' ||
    pathname.startsWith('/_feedback/') ||
    pathname === '/mcp' ||
    pathname.startsWith('/mcp/')
  );
}

function isNoStore(req, response) {
  if (req && req.cache === 'no-store') return true;
  const cc =
    response && response.headers && typeof response.headers.get === 'function'
      ? String(response.headers.get('cache-control') || '')
      : '';
  return /\bno-store\b/i.test(cc);
}

function saveToCache(event, cacheName, cacheKey, response, { stripTiming = false, req = null } = {}) {
  if (isNoStore(req, response)) return;
  const copy = response.clone();
  const toStore = stripTiming ? stripServerTiming(copy) : copy;
  const write = caches
    .open(cacheName)
    .then((cache) => cache.put(cacheKey, toStore))
    .catch(() => {});
  if (typeof event.waitUntil === 'function') event.waitUntil(write);
}

async function offlineFallback(req, isNavigate) {
  const exact = await caches.match(req);
  if (exact) return exact;
  const ignoreSearch = await caches.match(req, { ignoreSearch: true });
  if (ignoreSearch) return ignoreSearch;
  if (isNavigate) {
    const root = await caches.match('./');
    if (root) return root;
  }
  throw new Error(`Offline and uncached: ${req.url}`);
}

async function networkFirst(
  event,
  req,
  cacheName,
  { bypassHttpCache = false, cacheKey = req, preloadResponse = null } = {},
) {
  const isNavigate = req.mode === 'navigate';
  try {
    if (preloadResponse) {
      if (typeof event.waitUntil === 'function') {
        event.waitUntil(Promise.resolve(preloadResponse).catch(() => {}));
      }
      const preloaded = await preloadResponse;
      if (preloaded && preloaded.ok && !preloaded.redirected) {
        if (!isNoStore(req, preloaded)) {
          saveToCache(event, cacheName, cacheKey, preloaded, { stripTiming: isNavigate, req });
        }
        return preloaded;
      }
      if (preloaded && preloaded.type === 'opaqueredirect') {
        return preloaded;
      }
    }
    const fetchReq = bypassHttpCache ? new Request(req, { cache: 'no-cache' }) : req;
    const res = await fetch(fetchReq);
    if (res.ok && !res.redirected && !isNoStore(req, res)) {
      saveToCache(event, cacheName, cacheKey, res, { stripTiming: isNavigate, req });
    }
    return res;
  } catch {
    return offlineFallback(req, isNavigate);
  }
}

async function cacheFirstVersioned(event, req) {
  if (req && req.cache === 'no-store') return fetch(req);
  const cached = await caches.match(req);
  if (cached) return cached;
  const res = await fetch(req);
  if (res.ok && !res.redirected && !isNoStore(req, res)) {
    saveToCache(event, SHELL_CACHE, req, res, { req });
  }
  return res;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => precacheFresh(cache)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    Promise.all([
      caches.keys().then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== SHELL_CACHE && k !== DATA_CACHE)
            .map((k) => caches.delete(k)),
        ),
      ),
      self.registration?.navigationPreload?.enable
        ? self.registration.navigationPreload.enable().catch(() => {})
        : Promise.resolve(),
    ]).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (isBypassPath(url.pathname) || req.cache === 'no-store') return;

  if (url.pathname.endsWith('/js/analytics.js')) {
    event.respondWith(networkFirst(event, req, SHELL_CACHE, { bypassHttpCache: true }));
    return;
  }

  if (url.pathname.includes('/api/v1/')) {
    const isStaticRef = url.pathname.endsWith('/feeders.json') || url.pathname.endsWith('/places.json');
    event.respondWith(networkFirst(event, req, DATA_CACHE, { bypassHttpCache: !isStaticRef }));
    return;
  }

  if (req.mode !== 'navigate' && url.searchParams.get('v') === ASSET_VERSION) {
    event.respondWith(cacheFirstVersioned(event, req));
    return;
  }

  const cacheKey = req.mode === 'navigate' ? `${url.origin}${url.pathname}` : req;
  event.respondWith(
    networkFirst(event, req, SHELL_CACHE, {
      bypassHttpCache: req.mode === 'navigate' || !url.searchParams.has('v'),
      cacheKey,
      preloadResponse: req.mode === 'navigate' ? event.preloadResponse : null,
    }),
  );
});
