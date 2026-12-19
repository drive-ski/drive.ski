import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  formatSpeed,
  formatSpeedRange,
  getRegionConfig,
  getRegionHubs,
  getRegionResortSlugs,
  hydrateBootRegion,
  resetRegionConfig,
  resolveLiveCompass,
  resolveRegionBaseUrl,
  setRegionConfig,
} from '../js/core/region.js';
import {
  buildReliabilityMeter,
  buildTripViewModel,
  hasPrimaryClosureAtHour,
  resolveDetourNotice,
  resolveLotForArrival,
  resolveOpsCueForDate,
  resolveOriginZone,
  solveAdaptiveRouteDay,
} from '../js/view_model.js';
import { selectSkiDayWindow } from '../js/uncertainty.js';
import { computeGoldenWindows, resolveGoldenWindowStatus, buildGoldenWindowSummary } from '../js/core/golden.js';
import {
  buildCorridorSegments,
  resolveRouteDisplayMeta,
  resolveRouteRoadCondition,
} from '../js/sheets/corridor_ribbon.js';
import {
  buildPastMissExplanation,
  extractRoadPills,
  renderWhySheetContent,
} from '../js/why_sheet.js';
import { buildReceiptsViewModel } from '../js/sheets/receipts.js';
import { bindAppLinkAndErrorTracking } from '../js/analytics.js';
import { executeCompareResorts, solveCompareResortOnDay } from '../mcp/compare.mjs';
import { handleMcpRequest } from '../mcp/tools.mjs';
import { resolveToolBaseUrls } from '../mcp/args.mjs';
import worker from '../mcp/worker.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CA_REGION = {
  region_id: 'ca',
  name: 'California: Lake Tahoe & I-80 Donner Corridor',
  short_name: 'California · Tahoe',
  subdomain: 'ca.drive.ski',
  state_codes: ['CA', 'NV'],
  timezone: 'America/Los_Angeles',
  unit_system: 'imperial',
  coverage_bounds: { lat_min: 37.1, lat_max: 39.75, lon_min: -122.65, lon_max: -119.45 },
  zip_ranges: [[94000, 96199], [89400, 89799]],
  default_resort: 'palisades',
  default_hub: 'sacramento',
  primary_corridor: 'I-80',
  direction_semantics: {
    canonical_keys: ['to_mountain', 'from_mountain'],
    legacy_keys: {},
    corridors: {
      'I-80': { to_mountain: 'EB', from_mountain: 'WB', to_mountain_mp_descending: false },
      'US-50': { to_mountain: 'EB', from_mountain: 'WB', to_mountain_mp_descending: false },
      'SR-89': { to_mountain: 'SB', from_mountain: 'NB', to_mountain_mp_descending: true },
      'NV-50': { to_mountain: 'WB', from_mountain: 'EB', to_mountain_mp_descending: true },
    },
  },
  corridor_landmarks: {
    'I-80': [
      { mp: 119, name: 'Auburn' },
      { mp: 174, name: 'Donner Summit', preferred_mid: true },
      { mp: 185, name: 'Truckee' },
    ],
    'US-50': [
      { mp: 46, name: 'Placerville' },
      { mp: 95, name: 'Echo Summit', preferred_mid: true },
      { mp: 107, name: 'South Lake Tahoe' },
    ],
  },
};

const CA_HUBS = [
  { id: 'sacramento', label: 'Sacramento', short: 'Sacramento', lat: 38.5816, lon: -121.4944 },
  { id: 'reno', label: 'Reno', short: 'Reno', lat: 39.5296, lon: -119.8138 },
];

const CA_RESORTS = [
  { slug: 'palisades', name: 'Palisades Tahoe', corridor_id: 'SR-89' },
  { slug: 'heavenly', name: 'Heavenly', corridor_id: 'US-50' },
  { slug: 'sugarbowl', name: 'Sugar Bowl', corridor_id: 'I-80' },
];

test('CRITICAL #1: resolveLiveCompass, view_model, and compare never invert CA I-80/US-50/SR-89 legacy wb/eb keys and preserve CO', () => {
  try {
    setRegionConfig(CA_REGION, CA_HUBS, CA_RESORTS);
    const caCfg = getRegionConfig();

    // 1. Real SkiLLM live_corridor WITHOUT trip_directions (legacy wb=to_mountain, eb=from_mountain)
    const us50Live = {
      wb: { status: 'SLOW', mean_mph: 31 },
      eb: { status: 'FLOWING', mean_mph: 58 },
    };
    assert.equal(resolveLiveCompass(us50Live, 'to_mountain', 'eb', 'US-50', caCfg).status, 'SLOW');
    assert.equal(resolveLiveCompass(us50Live, 'to_mountain', null, 'US-50', caCfg).status, 'SLOW');
    assert.equal(resolveLiveCompass(us50Live, 'from_mountain', 'wb', 'US-50', caCfg).status, 'FLOWING');
    assert.equal(resolveLiveCompass(us50Live, 'from_mountain', null, 'US-50', caCfg).status, 'FLOWING');
    // Reno approaching US-50 WB (opposite default to_mountain EB) resolves to 'eb' (WB telemetry)
    assert.equal(resolveLiveCompass(us50Live, 'to_mountain', 'wb', 'US-50', caCfg).status, 'FLOWING');

    // 2. SR-89 resort (Palisades) approached via I-80 Applegate (winningCompass='eb') must NOT flip to 'eb'
    const sr89Live = {
      wb: { status: 'SLOW', mean_mph: 25 },
      eb: { status: 'FLOWING', mean_mph: 45 },
    };
    assert.equal(resolveLiveCompass(sr89Live, 'to_mountain', 'eb', 'SR-89', caCfg).status, 'SLOW');
    assert.equal(resolveLiveCompass(sr89Live, 'from_mountain', 'wb', 'SR-89', caCfg).status, 'FLOWING');

    // 3. Explicit trip_directions overrides legacy guessing (including two-sided catchments)
    const i80WithTd = {
      wb: { status: 'CONGESTED', mean_mph: 18 },
      eb: { status: 'FLOWING', mean_mph: 62 },
      trip_directions: {
        to_mountain: { key: 'wb', compass: 'EB', status: 'CONGESTED' },
        from_mountain: { key: 'eb', compass: 'WB', status: 'FLOWING' },
        catchments: {
          west_slope: {
            to_mountain: { key: 'wb', compass: 'EB' },
            from_mountain: { key: 'eb', compass: 'WB' },
          },
          reno_carson: {
            to_mountain: { key: 'eb', compass: 'WB' },
            from_mountain: { key: 'wb', compass: 'EB' },
          },
        },
      },
    };
    assert.equal(resolveLiveCompass(i80WithTd, 'to_mountain', 'eb', 'I-80', caCfg).status, 'CONGESTED');
    assert.equal(resolveLiveCompass(i80WithTd, 'to_mountain', 'wb', 'I-80', caCfg).status, 'FLOWING');
    assert.equal(resolveLiveCompass(i80WithTd, 'from_mountain', null, 'I-80', caCfg).status, 'FLOWING');

    // 4. buildTripViewModel resolves BOTH liveCorridor and liveRoutes without polarity inversion even when winningCompass='eb'
    const feeders = {
      bounds: { lat_min: 38.5, lat_max: 39.6, lon_min: -121.6, lon_max: -119.7, step_deg: 1.1, rows: 2, cols: 2 },
      gateways: [{ id: 'g_us50_placerville', short: 'US-50 Placerville' }],
      places: CA_HUBS,
      dur_min: [40, 80, 50, 90],
      dist_km: [60, 120, 75, 135],
    };
    const heavenlyFeed = {
      generated_at_utc: '2026-12-18T14:00:00Z',
      local_time: '2026-12-18 06:00 PST',
      resort: {
        slug: 'heavenly', name: 'Heavenly', short: 'Heavenly', corridor_id: 'US-50',
        lift_open: '09:00', lift_close: '16:00', park_to_lift_min: 15,
        data_provenance: { data_quality: 'high' },
      },
      active_alerts: [],
      live_corridor: { wb: { status: 'SLOW', coverage_pct: 90 }, eb: { status: 'FLOWING', coverage_pct: 90 } },
      live_routes: {
        wb: { g_us50_placerville: { corridor_id: 'US-50', label: 'US-50 Placerville', status: 'SLOW', measured: true, mean_mph: 31 } },
        eb: { g_us50_placerville: { corridor_id: 'US-50', label: 'US-50 Placerville', status: 'FLOWING', measured: true, mean_mph: 58 } },
      },
      route_days: [{
        date: '2026-12-18', day_label: 'Fri Dec 18', horizon_days: 0, day_kind: 'weekday',
        wb: {
          g_us50_placerville: {
            route: 'US-50 Placerville', compass: 'eb', dist_m: 95000,
            hours: [{ h: 6, m_s: 5400, lo_s: 5000, hi_s: 6000, d_m: 20, st: 'SLOW', cl: false, cf: 80, past: false }],
          },
        },
        eb: {
          g_us50_placerville: {
            route: 'US-50 Placerville', compass: 'wb', dist_m: 95000,
            hours: [{ h: 16, m_s: 4200, lo_s: 4000, hi_s: 4500, d_m: 0, st: 'OPEN', cl: false, cf: 82, past: false }],
          },
        },
      }],
    };
    const sacHash = getRegionHubs()[0].geohash;
    const vmUp = buildTripViewModel({ resortFeed: heavenlyFeed, feeders, geohash: sacHash, dir: 'to_mountain' });
    const vmDown = buildTripViewModel({ resortFeed: heavenlyFeed, feeders, geohash: sacHash, dir: 'from_mountain' });
    assert.equal(vmUp.liveCorridor.status, 'SLOW', 'to_mountain liveCorridor must select semantic wb (SLOW), not physical eb');
    assert.equal(vmUp.liveRoutes.g_us50_placerville.status, 'SLOW', 'to_mountain liveRoutes must select semantic wb (SLOW)');
    assert.equal(vmDown.liveCorridor.status, 'FLOWING', 'from_mountain liveCorridor must select semantic eb (FLOWING)');
    assert.equal(vmDown.liveRoutes.g_us50_placerville.status, 'FLOWING', 'from_mountain liveRoutes must select semantic eb');

    // 5. CO polarity preserved 100%
    resetRegionConfig();
    const coLive = { wb: { status: 'SLOW' }, eb: { status: 'FLOWING' } };
    assert.equal(resolveLiveCompass(coLive, 'wb', null, 'I-70').status, 'SLOW');
    assert.equal(resolveLiveCompass(coLive, 'eb', null, 'I-70').status, 'FLOWING');
  } finally {
    resetRegionConfig();
  }
});

test('CRITICAL #2: CA cold boot never crashes with empty hubs, hydrates full __dsRegion, and index.html uses resort_slugs', () => {
  try {
    // 1. Minimal CA bootstrap with ZERO hubs and ZERO feeders never throws in resolveOriginZone
    hydrateBootRegion({ id: 'ca', name: 'California: Tahoe', short_name: 'California · Tahoe', default_resort: 'palisades', default_hub: 'sacramento' });
    assert.equal(getRegionHubs().length, 0);
    const zone = resolveOriginZone('', null);
    assert.equal(typeof zone.displayLabel, 'string');
    assert.ok(zone.displayLabel.length > 0);
    assert.equal(zone.snapped, false);
    assert.equal(zone.hubId, 'sacramento');

    // 2. Full __dsRegion bootstrap hydrates hubs, coverage_bounds, resort_slugs, resort_aliases, default_geohash, corridors, direction_semantics
    hydrateBootRegion({
      region: { id: 'ca', short_name: 'California · Tahoe', timezone: 'America/Los_Angeles', default_resort: 'palisades' },
      hubs: CA_HUBS,
      coverage_bounds: CA_REGION.coverage_bounds,
      resort_slugs: ['palisades', 'northstar', 'heavenly'],
      resort_aliases: { 'palisades-tahoe': 'palisades' },
      default_geohash: '9qce2x',
      corridors: ['I-80', 'US-50', 'SR-89'],
      direction_semantics: CA_REGION.direction_semantics,
    });
    const cfg = getRegionConfig();
    assert.equal(cfg.region_id, 'ca');
    assert.equal(cfg.hubs.length, 2);
    assert.equal(cfg.default_geohash, '9qce2x');
    assert.deepEqual([...getRegionResortSlugs()], ['palisades', 'northstar', 'heavenly']);
    assert.equal(cfg.resort_aliases['palisades-tahoe'], 'palisades');
    assert.ok(cfg.corridors.includes('US-50'));
    assert.equal(cfg.direction_semantics.corridors['US-50'].to_mountain, 'EB');

    // 3. Inline prefetcher in index.html respects window.__dsRegion.resort_slugs and does NOT fall back to CO slugs on CA
    const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
    const prefetcherMatch = indexHtml.match(/<script>\s*\(function \(\) \{[\s\S]*?window\.__dsBoot = \{[\s\S]*?\}\)\(\);\s*<\/script>/);
    assert.ok(prefetcherMatch, 'index.html inline prefetcher script must exist');
    const scriptBody = prefetcherMatch[0].replace(/^<script>|<\/script>$/g, '');
    const fetchedUrls = [];
    const runPrefetch = (dsRegion, search) => {
      fetchedUrls.length = 0;
      const win = { __dsRegion: dsRegion };
      vm.runInNewContext(scriptBody, {
        window: win,
        location: { search, hash: '', pathname: '/' },
        URLSearchParams,
        localStorage: { getItem: () => JSON.stringify({ resort: 'breck' }) },
        fetch: (u) => {
          fetchedUrls.push(u);
          return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
        },
      });
      return win.__dsBoot;
    };
    const caBoot = runPrefetch(
      { id: 'ca', default_resort: 'palisades', resort_slugs: ['palisades', 'northstar'], resort_aliases: { 'northstar-california': 'northstar' } },
      '?northstar-california/to_mountain',
    );
    assert.equal(caBoot.slug, 'northstar');
    assert.ok(fetchedUrls.includes('api/v1/resorts/northstar.json'));

    // Minimal CA boot ignores stale CO localStorage ('breck') and prefetches palisades
    const caMinBoot = runPrefetch({ id: 'ca', default_resort: 'palisades' }, '');
    assert.equal(caMinBoot.slug, 'palisades');

    // 4. app.js dynamically updates #ds-address-input placeholder per region and re-hydrates onIndex
    const appSrc = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');
    assert.match(appSrc, /function syncRegionChrome\(\)/);
    assert.match(appSrc, /addrInput\.placeholder\s*=\s*label/);
    assert.match(appSrc, /initialBootIncomplete/);
  } finally {
    resetRegionConfig();
  }
});

test('HIGH #5 (SECURITY): Service Worker bypasses /_billing/, /_p, /_feedback, /mcp and NEVER caches no-store requests or responses', async () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const listeners = {};
  const stores = new Map();
  const origin = 'https://drive.ski';
  const toKey = (reqOrUrl) => new URL(typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url, origin).href;
  const openStore = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const map = stores.get(name);
    return { put: async (k, v) => { map.set(toKey(k), v); } };
  };
  let nextHeaders = { 'Content-Type': 'application/json' };
  const sandbox = {
    URL,
    Request: class FakeRequest {
      constructor(input, init = {}) {
        this.url = typeof input === 'string' ? input : input.url;
        this.method = init.method || input?.method || 'GET';
        this.mode = init.mode || input?.mode || 'cors';
        this.cache = init.cache || input?.cache || 'default';
      }
    },
    Response,
    Headers,
    caches: {
      open: async (name) => openStore(name),
      keys: async () => [...stores.keys()],
      delete: async (k) => stores.delete(k),
      match: async () => undefined,
    },
    fetch: async () => new Response(JSON.stringify({ api_key: 'sk_live_secret_123' }), { status: 200, headers: nextHeaders }),
    self: {
      location: { origin },
      skipWaiting: () => Promise.resolve(),
      clients: { claim: () => Promise.resolve() },
      addEventListener: (type, fn) => { listeners[type] = fn; },
    },
  };
  vm.runInNewContext(swSrc, sandbox);

  // 1. Sensitive endpoints bypass SW interception completely (respondWith is NOT called)
  for (const bypassPath of ['/_billing/session?id=cs_123', '/_billing', '/_p', '/_p/beacon', '/_feedback', '/mcp', '/mcp/health']) {
    let responded = false;
    listeners.fetch({
      request: { url: `${origin}${bypassPath}`, method: 'GET', mode: 'cors', cache: 'default' },
      respondWith: () => { responded = true; },
      waitUntil: () => {},
    });
    assert.equal(responded, false, `SW must bypass ${bypassPath} completely`);
  }

  // 2. Request with cache: 'no-store' bypasses SW completely
  let noStoreReqResponded = false;
  listeners.fetch({
    request: { url: `${origin}/billing-success.html`, method: 'GET', mode: 'cors', cache: 'no-store' },
    respondWith: () => { noStoreReqResponded = true; },
    waitUntil: () => {},
  });
  assert.equal(noStoreReqResponded, false, 'SW must bypass req.cache === no-store');

  // 3. Response with Cache-Control: private, no-store is served live but NEVER written to Cache Storage
  nextHeaders = { 'Content-Type': 'text/html', 'Cache-Control': 'private, no-store, max-age=0' };
  let respP = null;
  const waits = [];
  listeners.fetch({
    request: { url: `${origin}/pro.html`, method: 'GET', mode: 'navigate', cache: 'default' },
    respondWith: (p) => { respP = p; },
    waitUntil: (p) => { waits.push(p); },
  });
  const res = await respP;
  await Promise.all(waits);
  assert.equal(res.status, 200);
  const totalCached = [...stores.values()].reduce((acc, m) => acc + m.size, 0);
  assert.equal(totalCached, 0, 'Response with Cache-Control: no-store must NEVER be stored in Cache Storage');
});

test('HIGH #7 & #8: resortFeed.active_alerts flows into solveAdaptiveRouteDay and VMS full-lot alert is gated strictly to Today', () => {
  const turnover = {
    wkdy: { 10: 0.96, 11: 1.0, 12: 0.95, 13: 0.80, 14: 0.55, 15: 0.25 },
    wknd: { 10: 0.94, 11: 0.99, 12: 1.0, 13: 0.92, 14: 0.78, 15: 0.55 },
    peak_hr_wkdy: 11,
    peak_hr_wknd: 12,
    reopen_rel_occ: 0.92,
    clear_rel_occ: 0.80,
    corral_relief_max_min: 4,
    boot_floor_min: 8,
  };
  const opsWithVms = {
    hard_lockout_policy: 'full_lot_turnaround',
    vms_parking_alert: 'LOTS FULL - TURN AROUND',
    lot_cascade: [
      { stage: 1, lot_name: 'Main Lot', portal_id: 'main_base', transit_mode: 'walk', fee_tier: 'free', access_min: 18, typical_cutoff: '08:15', typical_cutoff_peak: '07:50' },
      { stage: 2, lot_name: 'Overflow Lot', portal_id: 'main_base', transit_mode: 'shuttle', fee_tier: 'free', access_min: 30, delta_min: 12 },
    ],
    parking_turnover: turnover,
  };
  const mkHours = () => [6, 7, 8, 9, 10, 11, 12, 13, 14].map((h) => ({
    h, m_s: 3000, lo_s: 2800, hi_s: 3400, d_m: 0, st: 'OPEN', cl: false, cf: 85, sn: 0, tc: -2, r: 'clear', past: false,
  }));
  const resortFeed = {
    generated_at_utc: '2026-12-18T14:00:00Z',
    local_time: '2026-12-18 07:00 MST',
    active_alerts: [{ event: 'Winter Storm Warning', severity: 'Severe' }],
    resort: {
      slug: 'breck', name: 'Breckenridge', short: 'Breck', corridor_id: 'I-70',
      lift_open: '08:55', lift_close: '16:00', resort_type: 'destination',
      park_to_lift_min: 18, park_to_lift_weekend_min: 22,
      access_profile: { quiet_weekday_min: 18, normal_weekend_min: 22, high_demand_min: 30, lot_cutoff_weekend_local: '08:15', lot_cutoff_peak_local: '07:50', parking_turnover: turnover },
      ops_context: opsWithVms,
      data_provenance: { data_quality: 'high' },
    },
    route_days: [
      { date: '2026-12-18', day_label: 'Fri', day_kind: 'weekday', horizon_days: 0, is_holiday: false, wb: { g_i70: { route: 'I-70', dist_m: 80000, hours: mkHours() } } },
      { date: '2026-12-19', day_label: 'Sat', day_kind: 'weekend', horizon_days: 1, is_holiday: false, wb: { g_i70: { route: 'I-70', dist_m: 80000, hours: mkHours() } } },
    ],
  };
  const feeders = {
    bounds: { lat_min: 39.0, lat_max: 40.5, lon_min: -105.5, lon_max: -104.5, step_deg: 1.5, rows: 2, cols: 2 },
    gateways: [{ id: 'g_i70', short: 'I-70' }],
    places: [{ id: 'denver', label: 'Denver', short: 'Denver', lat: 39.7392, lon: -104.9903, geohash: '9xj64f' }],
    dur_min: [15, 15, 15, 15],
    dist_km: [20, 20, 20, 20],
  };

  // 1. Top-level resortFeed.active_alerts upgrades solveAdaptiveRouteDay (Winter Storm Warning -> high_demand_peak)
  const solvedDirect = solveAdaptiveRouteDay(
    resortFeed.route_days[1], 'wb', { g_i70: { feederS: 900, feederM: 20000 } }, resortFeed.resort, resortFeed.local_time, resortFeed.active_alerts,
  );
  assert.ok(solvedDirect.bestHour !== null);
  const vmTmw = buildTripViewModel({ resortFeed, feeders, geohash: '9xj64f', dir: 'wb', dateIso: '2026-12-19' });
  assert.equal(vmTmw.resort.demandTier, 'high_demand_peak');

  // 2. On Tomorrow (isToday=false), live VMS full-lot sign MUST NOT suppress midday parking turnover or trigger lockout
  const hourlyTmw = vmTmw.hourly;
  const selTmw = selectSkiDayWindow(hourlyTmw, {
    dir: 'wb', liftOpen: '08:55', liftClose: '16:00', hasEveningTown: true, isToday: false,
    parkToLiftMin: 30, opsContext: opsWithVms, accessProfile: resortFeed.resort.access_profile, isWeekend: true,
  });
  assert.ok(selTmw.best !== null);

  // Explicit vmsParkingAlert: null in computeGoldenWindows suppresses opsContext.vms_parking_alert (midday turnover stays enabled!)
  const middayCurve = [6, 7, 8, 9, 10, 11, 12, 13, 14].map((h) => ({ hour: h, durationS: 3600, delayMin: 0, past: false, closed: false }));
  const winsTomorrow = computeGoldenWindows(middayCurve, {
    dir: 'wb', liftOpen: '08:55', liftClose: '16:00', parkToLiftMin: 30,
    demandTier: 'high_demand_peak', lotCutoffLocal: '07:50',
    opsContext: opsWithVms, accessProfile: resortFeed.resort.access_profile, isWeekend: true,
    vmsParkingAlert: null,
  });
  assert.ok(winsTomorrow.some((w) => w.turnoverOpen), 'Tomorrow must allow midday turnover when vmsParkingAlert is gated null');
  const winsTodayVms = computeGoldenWindows(middayCurve, {
    dir: 'wb', liftOpen: '08:55', liftClose: '16:00', parkToLiftMin: 30,
    demandTier: 'high_demand_peak', lotCutoffLocal: '07:50',
    opsContext: opsWithVms, accessProfile: resortFeed.resort.access_profile, isWeekend: true,
    vmsParkingAlert: opsWithVms.vms_parking_alert,
  });
  assert.equal(winsTodayVms.some((w) => w.turnoverOpen), false, 'Today live VMS full-lot must suppress midday turnover');

  // Why sheet on Tomorrow must NOT show Highway sign / turnaround lockout or suppress turnover
  const tmwBody = { innerHTML: '', querySelector: () => null };
  const pmPt = vmTmw.hourly.find((h) => h.hour === 13);
  renderWhySheetContent({ titleEl: { textContent: '' }, subEl: { textContent: '' }, bodyEl: tmwBody, vm: vmTmw, activePt: pmPt });
  assert.doesNotMatch(tmwBody.innerHTML, /LOTS FULL|Turn-around|Highway sign/);
  assert.match(tmwBody.innerHTML, /close lots opening/, 'Tomorrow afternoon Why sheet must not have turnover suppressed by Today VMS');

  // Today full_lot_turnaround formats cleanly in both hero cue and Why sheet
  const todayLot = resolveLotForArrival(opsWithVms, 9.0, { demandTier: 'normal_weekend', fallbackAccessMin: 22, isWeekend: true });
  assert.equal(todayLot.lockoutActive, true);
  const todayCue = resolveOpsCueForDate(opsWithVms, '2026-12-18', { isToday: true, activeLot: todayLot });
  assert.equal(todayCue.cue.text, 'Lots full · turn around');
  const vmToday = buildTripViewModel({ resortFeed, feeders, geohash: '9xj64f', dir: 'wb', dateIso: '2026-12-18' });
  const todayBody = { innerHTML: '', querySelector: () => null };
  renderWhySheetContent({ titleEl: { textContent: '' }, subEl: { textContent: '' }, bodyEl: todayBody, vm: vmToday, activePt: vmToday.hourly[1] });
  assert.match(todayBody.innerHTML, /Turn-around at 100% full/);

  // buildGoldenWindowSummary on Tomorrow does not leak Today's VMS alert
  const tmwSummary = buildGoldenWindowSummary(
    {
      dir: 'wb', goldenWindows: [], goldenWindowStatus: 'passed',
      date: { key: 'tomorrow', horizonDays: 1, dayKind: 'weekday', isHoliday: false },
      resort: { liftOpen: '08:55', liftClose: '16:00', parkToLiftMin: 30, opsContext: opsWithVms, accessProfile: resortFeed.resort.access_profile },
    },
    { hour: 13, label: '1:00 PM', durationS: 3600 },
  );
  assert.ok(tmwSummary.includes('lift ~'));
  assert.equal(resolveGoldenWindowStatus({ goldenWindows: [], pastWindow: false, hourly: [], date: { key: 'tomorrow' } }), 'none');
});

test('HIGH #9 & #10: compare.mjs consumes ops_summary + compareFeed.active_alerts, resolveRegionBaseUrl maps co->drive.ski, and CA MCP resources/prompts work', async () => {
  // 1. resolveRegionBaseUrl maps 'co' -> 'https://drive.ski'
  assert.equal(resolveRegionBaseUrl('co'), 'https://drive.ski');
  assert.equal(resolveRegionBaseUrl('colorado'), 'https://drive.ski');
  assert.equal(resolveRegionBaseUrl('ca'), 'https://ca.drive.ski');
  const coFromCa = resolveToolBaseUrls('co', 'https://ca.drive.ski');
  assert.equal(coFromCa.publicBaseUrl, 'https://drive.ski');
  assert.equal(coFromCa.fetchBaseUrl, 'https://drive.ski');

  // 2. compare.mjs consumes top-level compareFeed.active_alerts and meta.ops_summary (while gating VMS to Today)
  const cmpDayTmw = { date: '2026-12-19', day_label: 'Sat', day_kind: 'weekend', horizon_days: 1, is_holiday: false };
  const opsSummary = {
    daily_events: [{ title: 'Big Air Finals', start_date: '2026-12-19', end_date: '2026-12-19' }],
    wind_hold_risk: 'HIGH',
    vms_parking_alert: 'LOT FULL',
    lot_cascade: [
      { stage: 1, lot_name: 'Main Lot', access_min: 20, typical_cutoff: '08:00', typical_cutoff_peak: '07:45' },
      { stage: 2, lot_name: 'Shuttle Lot', access_min: 35, delta_min: 15 },
    ],
  };
  const solvedCmp = solveCompareResortOnDay(
    'breck',
    {
      name: 'Breckenridge', lift_open: '08:55', lift_close: '16:00', resort_type: 'destination',
      park_to_lift_min: 20, park_to_lift_weekend_min: 24, routes: { i70: 'I-70' },
      access_profile: { quiet_weekday_min: 20, normal_weekend_min: 24, high_demand_min: 32, lot_cutoff_peak_local: '07:45' },
      ops_summary: opsSummary,
    },
    cmpDayTmw,
    { wb: { i70: [[6, 3600, 3400, 3900, 0, 0, 80, 0], [7, 3600, 3400, 3900, 0, 0, 80, 0]] } },
    { i70: { feederS: 600, feederM: 5000 } },
    '2026-12-18 12:00 MST',
    { dir: 'wb', arriveByHour: null, confidenceLevel: 'typical', activeAlerts: [{ event: 'Winter Storm Warning' }] },
  );
  assert.equal(solvedCmp.liftTiming.demandTier, 'high_demand_peak', 'compare top-level activeAlerts must upgrade demandTier');

  // End-to-end executeCompareResorts with top-level active_alerts + meta.trip_directions
  const cmpFetch = async (url) => {
    const s = String(url);
    if (s.endsWith('/api/v1/compare.json')) {
      return new Response(JSON.stringify({
        generated_at_utc: '2026-12-18T14:00:00Z',
        local_time: '2026-12-18 06:00 PST',
        valid_dates: ['2026-12-18'],
        active_alerts: [{ event: 'Winter Storm Warning' }],
        resorts: {
          heavenly: {
            name: 'Heavenly', short: 'Heavenly', corridor_id: 'US-50', passes: ['epic'],
            lift_open: '09:00', lift_close: '16:00', park_to_lift_min: 18, data_quality: 'high',
            live_corridor_status: { wb: 'SLOW', eb: 'FLOWING' },
            trip_directions: { to_mountain: { key: 'wb', compass: 'EB' }, from_mountain: { key: 'eb', compass: 'WB' } },
            ops_summary: opsSummary,
            routes: { g_us50_placerville: 'US-50 Placerville' },
          },
        },
        days: [{
          date: '2026-12-18', day_label: 'Fri', day_kind: 'weekday', horizon_days: 0, is_holiday: false,
          resorts: { heavenly: { wb: { g_us50_placerville: [[6, 4800, 4500, 5200, 12, 0, 80, 0]] } } },
        }],
      }), { status: 200 });
    }
    if (s.endsWith('/api/v1/feeders.json')) {
      return new Response(JSON.stringify({
        bounds: { lat_min: 38.5, lat_max: 39.6, lon_min: -121.6, lon_max: -119.7, step_deg: 1.1, rows: 2, cols: 2 },
        gateways: [{ id: 'g_us50_placerville', short: 'US-50' }],
        places: CA_HUBS,
        dur_min: [40, 80, 50, 90],
        dist_km: [60, 120, 75, 135],
      }), { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  };
  const caCfg = hydrateBootRegion({ region: CA_REGION, hubs: CA_HUBS, resorts: CA_RESORTS });
  resetRegionConfig();
  const cmpRes = await executeCompareResorts(
    { origin: 'Sacramento', direction: 'to_mountain' },
    { baseUrl: 'https://ca.drive.ski', regionCfg: caCfg, fetchImpl: cmpFetch },
  );
  assert.equal(cmpRes.resorts[0].corridor_status, 'SLOW');
  assert.equal(cmpRes.resorts[0].wind_hold_risk, 'HIGH');

  // 3. Host-derived regionCfg flows into readMcpResource (drive://resorts/palisades on ca.drive.ski) and getMcpPrompt
  const caResFetch = async (url) => {
    const s = String(url);
    if (s === 'https://ca.drive.ski/api/v1/index.json') {
      return new Response(JSON.stringify({ region: CA_REGION, hubs: CA_HUBS, resorts: CA_RESORTS }), { status: 200 });
    }
    if (s === 'https://ca.drive.ski/api/v1/resorts/palisades.json') {
      return new Response(JSON.stringify({ resort: { slug: 'palisades', name: 'Palisades Tahoe' } }), { status: 200 });
    }
    return new Response('Not Found', { status: 404 });
  };
  const resRead = await handleMcpRequest(
    { jsonrpc: '2.0', id: 10, method: 'resources/read', params: { uri: 'drive://resorts/palisades' } },
    { baseUrl: 'https://ca.drive.ski', fetchImpl: caResFetch },
  );
  assert.equal(resRead.error, undefined);
  assert.equal(JSON.parse(resRead.result.contents[0].text).resort.slug, 'palisades');

  const depPrompt = await handleMcpRequest(
    { jsonrpc: '2.0', id: 11, method: 'prompts/get', params: { name: 'plan_ski_departure', arguments: { resort: 'Palisades Tahoe' } } },
    { baseUrl: 'https://ca.drive.ski', fetchImpl: caResFetch },
  );
  assert.match(depPrompt.result.description, /California · Tahoe/);
  assert.doesNotMatch(depPrompt.result.description, /Colorado|CDOT/);
  assert.match(depPrompt.result.messages[0].content.text, /resort="palisades"/);
  assert.match(depPrompt.result.messages[0].content.text, /origin="Sacramento"/);

  const retPrompt = await handleMcpRequest(
    { jsonrpc: '2.0', id: 12, method: 'prompts/get', params: { name: 'plan_ski_return', arguments: { resort: 'palisades' } } },
    { baseUrl: 'https://ca.drive.ski', fetchImpl: caResFetch },
  );
  assert.match(retPrompt.result.messages[0].content.text, /direction="from_mountain"/);
  assert.match(retPrompt.result.messages[0].content.text, /origin="Sacramento"/);
  assert.doesNotMatch(retPrompt.result.description, /Colorado|eastbound/i);

  const pickPrompt = await handleMcpRequest(
    { jsonrpc: '2.0', id: 13, method: 'prompts/get', params: { name: 'pick_fastest_resort', arguments: {} } },
    { baseUrl: 'https://ca.drive.ski', fetchImpl: caResFetch },
  );
  assert.match(pickPrompt.result.messages[0].content.text, /origin="Sacramento"/);
  assert.match(pickPrompt.result.messages[0].content.text, /California · Tahoe/);
});

test('HIGH #11 & LOW #20: CA detours, dynamic liveRoutes display meta, chain_control dedup, resort trunkLabel, and metric formatSpeed', () => {
  try {
    setRegionConfig(CA_REGION, CA_HUBS, CA_RESORTS);

    // 1. CA detour detection: Palisades (SR-89 spur off I-80 trunk) detours to US-50 when I-80 closes
    const palisadesVm = {
      dir: 'to_mountain',
      date: { key: 'today', date: '2026-12-18', shortLabel: 'Today' },
      origin: { displayLabel: 'Sacramento' },
      resort: { slug: 'palisades', short: 'Palisades', corridorId: 'SR-89' },
      liveCorridor: { has_closure: false },
    };
    const detourPt = {
      hour: 7, closed: false, past: false, route: 'US-50 Placerville', routeShort: 'US-50',
      candidates: [
        { route: 'US-50 Placerville', routeShort: 'US-50', closed: false, totalS: 7200 },
        { route: 'I-80 Applegate', routeShort: 'I-80', closed: true, totalS: 5400 },
      ],
    };
    assert.equal(hasPrimaryClosureAtHour(palisadesVm, detourPt), true);
    const notice = resolveDetourNotice(palisadesVm, detourPt);
    assert.ok(notice, 'CA SR-89 resort must detect detour when primary trunk I-80 is closed');
    assert.equal(notice.detourName, 'US-50');
    assert.match(notice.closedLabel, /I-80 Applegate Closed/);

    // 2. Dynamic liveRoutes metadata powers CA US-50 ribbon, road condition, and Why sheet operational controls
    const dynamicLiveRoutes = {
      g_us50_placerville: {
        corridor_id: 'US-50',
        label: 'US-50 Placerville',
        from_label: 'Placerville',
        mid_label: 'Echo Summit',
        to_label: 'South Lake Tahoe',
        measured: true,
        status: 'SLOW',
        mean_mph: 31,
        min_mph: 18,
        freshness_s: 60,
        road_condition: 'snow_packed',
        operational_controls: { chain_control_level: 'R-2' },
        stations: [
          { label: 'Placerville', mp: 46, mph: 52, status: 'FLOWING' },
          { label: 'Echo Summit', mp: 95, mph: 22, status: 'SLOW' },
        ],
        incidents: [{ type: 'Caltrans R-2 Chain Control', mp: 68, end_mp: 95, is_closure: false }],
      },
    };
    const dynMeta = resolveRouteDisplayMeta('g_us50_placerville', dynamicLiveRoutes, { short: 'Heavenly', corridorId: 'US-50' });
    assert.equal(dynMeta.corridorId, 'US-50');
    assert.equal(dynMeta.fromLabel, 'Placerville');
    assert.equal(dynMeta.midLabel, 'Echo Summit');

    const seg = buildCorridorSegments(
      null,
      { slug: 'heavenly', short: 'Heavenly', corridorId: 'US-50' },
      'to_mountain',
      { activePt: { gateway: 'g_us50_placerville', route: 'US-50 Placerville' }, liveRoutes: dynamicLiveRoutes },
    );
    assert.equal(seg.unmeasured, false);
    assert.equal(seg.leftLabel, 'Placerville');
    assert.equal(seg.rightLabel, 'South Lake Tahoe');
    assert.match(seg.title, /Live US-50 Placerville to Heavenly/);

    const cond = resolveRouteRoadCondition(
      { resort: { corridorId: 'US-50' }, liveRoutes: dynamicLiveRoutes, liveCorridor: null },
      'g_us50_placerville',
      true,
    );
    assert.equal(cond, 'snow_packed');

    // 3. Why sheet deduplicates 'chain_control' pill when ribbon already renders Caltrans R-2 traction overlay
    const i80Vm = {
      dir: 'to_mountain',
      date: { key: 'today', date: '2026-12-18', shortLabel: 'Today' },
      origin: { displayLabel: 'Sacramento' },
      resort: { slug: 'sugarbowl', short: 'Sugar Bowl', corridorId: 'I-80' },
      liveCompass: 'eb',
      liveCorridor: {
        status: 'SLOW', has_closure: false, coverage_pct: 90, freshness_s: 60,
        operational_controls: { chain_control_level: 'R-2' },
        worst_stretches: [
          { mp_from: 119, mp_to: 155, status: 'FLOWING', mean_speed_mph: 62, min_speed_mph: 58 },
          { mp_from: 155, mp_to: 185, status: 'SLOW', mean_speed_mph: 30, min_speed_mph: 20 },
        ],
        incidents: [{ type: 'Caltrans R-2 Chain Control', mp: 160, end_mp: 182, is_closure: false }],
      },
      activeAlerts: [],
      hourly: [{ hour: 7, label: '7:00 AM', durationS: 5400, durationHuman: '1h30m', delayMin: 15, past: false, closed: false }],
    };
    const pills = extractRoadPills(i80Vm, i80Vm.hourly[0]);
    assert.ok(pills.some((p) => p.kind === 'chain_control'));
    const bodyEl = { innerHTML: '', querySelector: () => null };
    renderWhySheetContent({ titleEl: { textContent: '' }, subEl: { textContent: '' }, bodyEl, vm: i80Vm, activePt: i80Vm.hourly[0] });
    assert.match(bodyEl.innerHTML, /R-2 chain control · MP 160-182/, 'Ribbon key must show R-2 chain control');
    assert.doesNotMatch(bodyEl.innerHTML, /R-2: Chains or 4WD\/AWD/, 'Duplicate chain_control pill must be suppressed when ribbon traction halo is active');

    // 4. resortMeta.corridor_id passed as trunkLabel for Heavenly (US-50) instead of primary I-80
    const us50PastVm = {
      resort: { corridorId: 'US-50' },
      hourly: [{ hour: 6, past: true, actualS: 5400, actualState: 'settled', actualCovPct: 82, actualScope: 'trunk', actualSpurPct: 12 }],
    };
    assert.equal(buildReliabilityMeter(us50PastVm, us50PastVm.hourly[0]).text, 'Measured 82% · US-50 + 12% spur est.');
    const solvedUs50 = solveAdaptiveRouteDay(
      {
        date: '2026-12-18', horizon_days: 0, day_kind: 'weekday',
        wb: {
          g_us50: {
            route: 'US-50 Placerville', dist_m: 90000,
            hours: [{ h: 6, m_s: 4500, lo_s: 4200, hi_s: 4900, d_m: 0, st: 'OPEN', cl: false, cf: 80, past: true, act_s: 4600, act_st: 'settled', act_scope: 'trunk', act_cov: 84, act_mph: 45 }],
          },
        },
      },
      'to_mountain',
      { g_us50: { feederS: 600, feederM: 10000 } },
      { slug: 'heavenly', corridor_id: 'US-50', lift_open: '09:00', lift_close: '16:00' },
      '2026-12-18 09:00 PST',
    );
    assert.equal(solvedUs50.hourly[0].actualTag, 'US-50 actual');

    // 5. Metric unit_system formats speeds as km/h across parking_ops, why_sheet, and corridor_ribbon
    setRegionConfig({ ...CA_REGION, region_id: 'bc', unit_system: 'metric' }, CA_HUBS, CA_RESORTS);
    assert.equal(formatSpeed(50), '80 km/h');
    assert.equal(formatSpeedRange(20, 30), '32-48 km/h');
    const metricCue = resolveOpsCueForDate(
      { wind_hold: { expected_risk: 'HIGH', max_gust_ms: 20.6 } },
      '2026-12-18',
      { isToday: true },
    );
    assert.match(metricCue.cue.text, /74 km\/h gusts/);
    const metricMiss = buildPastMissExplanation(
      { resort: { corridorId: 'HWY-99' } },
      { past: true, actualS: 5400, durationS: 3600, actualMeanMph: 30, actualState: 'settled', actualScope: 'trunk' },
    );
    assert.match(metricMiss, /48 km\/h observed/);
    const metricSeg = buildCorridorSegments(
      {
        status: 'SLOW', coverage_pct: 90, freshness_s: 60,
        worst_stretches: [{ mp_from: 10, mp_to: 30, status: 'SLOW', mean_speed_mph: 30, min_speed_mph: 20 }],
      },
      { slug: 'whistler', short: 'Whistler', corridorId: 'HWY-99' },
      'to_mountain',
    );
    assert.equal(metricSeg.highlights[0].speedText, '32-48 km/h');
  } finally {
    resetRegionConfig();
  }
});

test('MEDIUM #14, #15, #16 & LOW #17, #18: analytics unhandledrejection, worker 405 SSE/headers/feedback loop guard, index.html a11y, receipts direction', async () => {
  // 1. analytics bindAppLinkAndErrorTracking binds unhandledrejection
  const winListeners = {};
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  try {
    globalThis.window = { addEventListener: (ev, fn) => { winListeners[ev] = fn; } };
    globalThis.document = { querySelectorAll: () => [] };
    const tracked = [];
    const fakeClient = { track: (ev, props) => tracked.push({ ev, props }), flush: () => {} };
    bindAppLinkAndErrorTracking(fakeClient, () => ({ resort: 'palisades' }));
    assert.equal(typeof winListeners.error, 'function');
    assert.equal(typeof winListeners.unhandledrejection, 'function');
    winListeners.unhandledrejection({ reason: new TypeError('boom') });
    assert.equal(tracked.length, 1);
    assert.equal(tracked[0].ev, 'client_error');
    assert.equal(tracked[0].props.error_kind, 'unhandled_rejection');
    assert.equal(tracked[0].props.error_name, 'TypeError');
    assert.equal(tracked[0].props.resort, 'palisades');
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }

  // 2. worker.mjs returns 405 on GET /mcp with Accept: text/event-stream + sets X-Frame-Options & HSTS
  const sseRes = await worker.fetch(
    new Request('https://drive.ski/mcp', { method: 'GET', headers: { Accept: 'text/event-stream' } }),
    {},
  );
  assert.equal(sseRes.status, 405);
  assert.equal(sseRes.headers.get('X-Frame-Options'), 'DENY');
  assert.match(sseRes.headers.get('Strict-Transport-Security'), /max-age=31536000/);

  const okGet = await worker.fetch(new Request('https://drive.ski/mcp', { method: 'GET' }), {});
  assert.equal(okGet.status, 200);
  assert.equal(okGet.headers.get('X-Frame-Options'), 'DENY');
  assert.match(okGet.headers.get('Strict-Transport-Security'), /max-age=31536000/);

  // 3. submit_feedback refuses self-POST loop when onSubmitFeedback is absent
  let relayCalled = false;
  const selfLoopRep = await handleMcpRequest(
    {
      jsonrpc: '2.0', id: 77, method: 'tools/call',
      params: { name: 'submit_feedback', arguments: { category: 'tool_bug', summary: 'Loop check' } },
    },
    {
      baseUrl: 'https://drive.ski',
      requestUrl: 'https://drive.ski/mcp',
      fetchImpl: async () => { relayCalled = true; return new Response('{}', { status: 200 }); },
    },
  );
  assert.equal(relayCalled, false, 'submit_feedback must never self-POST to same /mcp endpoint');
  assert.equal(selfLoopRep.result.isError, true);

  const workerFeedbackRes = await worker.fetch(
    new Request('https://drive.ski/mcp', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 78, method: 'tools/call',
        params: { name: 'submit_feedback', arguments: { category: 'tool_bug', summary: 'Worker loop check' } },
      }),
    }),
    {},
  );
  const workerFeedbackJson = await workerFeedbackRes.json();
  assert.equal(workerFeedbackJson.result.isError, true);

  // 4. index.html a11y: all 6 .ds-sheet popovers have role="dialog" + aria-labelledby pointing to real h2 IDs; #ds-address-input is a combobox
  const indexHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const sheets = [...indexHtml.matchAll(/<div id="(ds-[a-z-]+-pop)" class="ds-sheet" popover([^>]*)>/g)];
  assert.equal(sheets.length, 6, 'index.html must contain all 6 .ds-sheet popovers');
  for (const [, popId, attrs] of sheets) {
    assert.match(attrs, /role="dialog"/, `${popId} must have role="dialog"`);
    const lblMatch = attrs.match(/aria-labelledby="([^"]+)"/);
    assert.ok(lblMatch, `${popId} must have aria-labelledby`);
    assert.ok(indexHtml.includes(`id="${lblMatch[1]}"`), `${popId} aria-labelledby target #${lblMatch[1]} must exist`);
  }
  const addrTag = indexHtml.match(/<input[^>]*id="ds-address-input"[^>]*>/)?.[0] || '';
  assert.match(addrTag, /role="combobox"/);
  assert.match(addrTag, /aria-controls="ds-suggest"/);
  assert.match(addrTag, /aria-expanded="false"/);
  assert.match(addrTag, /aria-label=/);

  // 5. receipts.js passes p.direction || p.dir to shortTripTitle (CA I-80 EB Going-Up pending call is NOT mislabeled Going Home)
  try {
    setRegionConfig(CA_REGION, CA_HUBS, CA_RESORTS);
    const rcVm = buildReceiptsViewModel({
      local_time: '2026-12-18 06:00 PST',
      pending_calls: [
        { target_date: '2026-12-18', label: 'I-80 EB -> Palisades', best_window: '7:00 AM - 8:00 AM', direction: 'to_mountain', predicted_trunk_human: '1h15m' },
        { target_date: '2026-12-18', label: 'Palisades WB', best_window: '4:00 PM - 5:00 PM', dir: 'from_mountain', predicted_trunk_human: '1h25m' },
      ],
      graded_receipts: [],
    });
    assert.equal(rcVm.pendingItems[0].title, 'Palisades · 7 AM');
    assert.equal(rcVm.pendingItems[1].title, 'Palisades → Home · 4 PM');
  } finally {
    resetRegionConfig();
  }
});
