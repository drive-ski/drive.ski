import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  buildShortPath,
  decodeGeohash,
  encodeGeohash,
  hasOutOfRangeGeohashParam,
  haversineKm,
  isInColoradoBounds,
  isInColoradoGeohash,
  isInRegionBounds,
  isInRegionGeohash,
  isValidGeohash,
  isValidIsoDate,
  normalizeDirection,
  normalizeResortSlug,
  parseLatLonString,
  parseRouteUrl,
} from '../js/geohash.js';
import {
  buildHeroJourney,
  buildReliabilityMeter,
  buildTripViewModel,
  computeAsymmetricUncertaintyBands,
  computeGoldenWindows,
  formatDurationHuman,
  formatHeroBounds,
  formatHeroDuration,
  formatHourParts,
  formatSnowLabel,
  formatSpeed,
  formatTemp,
  hasPrimaryClosureAtHour,
  interpFeeders,
  isVolatileRange,
  resolveDefaultActiveHour,
  resolveDefaultDate,
  resolveDetourNotice,
  resolveEffectiveLiftTiming,
  resolveFeedFreshness,
  resolveHourAlert,
  resolveLotForArrival,
  resolveMinDepartHour,
  resolveOpsCueForDate,
  resolveOriginZone,
  resolvePointAtHour,
  shortRouteLabel,
} from '../js/view_model.js';
import { looksLikeStreetQuery, searchLocalPlaces } from '../js/places_search.js';
import { buildGoldenWindowSummary } from '../js/core/golden.js';
import { selectSkiDayWindow } from '../js/uncertainty.js';
import { solveCompareResortOnDay } from '../mcp/compare.mjs';
import {
  buildAttributionLines,
  buildCorridorSegments,
  buildPastMissExplanation,
  buildTimeBreakdown,
  extractRoadPills,
  formatRoadCondition,
  renderWhySheetContent,
} from '../js/why_sheet.js';
import { attachCurveScrub, buildWaveCurveSvg, renderWaveCurve } from '../js/curve.js';
import { buildReceiptsSupplements, renderReceiptsSupplementsHtml } from '../js/sheets/receipts_supplements.js';
import {
  buildErrorHistogramBins,
  clusterDotObservations,
  shortCorridorGroup,
  shortTripTitle,
  summarizeReceiptsScope,
} from '../js/sheets/receipts_data.js';
import {
  formatActualScopeNote,
  formatActualScopeSuffix,
  resolveObservedActual,
} from '../js/core/observed_actuals.js';
import {
  getRegionConfig,
  getRegionDefaultGeohash,
  getRegionHubs,
  getRegionTimezone,
  resetRegionConfig,
  setRegionConfig,
} from '../js/core/region.js';
import { getMountainClockParts } from '../js/analytics.js';
import { buildEarlyBouncePayload } from '../js/core/live_refresh.js';
import {
  buildReceiptsPlotSvg,
  buildReceiptsViewModel,
  renderReceiptsSheetContent,
} from '../js/sheets/receipts.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeSyntheticFeeders() {
  // 2x2 synthetic grid:
  // (0,0) SW (Littleton/Morrison): closer to US-285 (8m) than I-70 (18m) & US-6 (24m), closer to CO-72 (22m) than CO-119 (40m)
  // (0,1) SE (Parker/COS): closer to US-24 (12m)
  // (1,0) NW (Boulder): closer to US-6 (22m) than I-70 (32m), closer to CO-119 (5m) than CO-72 (20m)
  // (1,1) NE (Denver/DIA): closer to I-70 (20m) than US-6 (26m)
  return {
    bounds: { lat_min: 39.5, lat_max: 40.0, lon_min: -105.3, lon_max: -104.8, step_deg: 0.5, rows: 2, cols: 2 },
    gateways: [
      { id: 'g_i70_morrison', short: 'I-70 Floyd Hill' },
      { id: 'g_us6_golden', short: 'US-6 Clear Creek' },
      { id: 'g_us285_morrison', short: 'US-285 Hoosier' },
      { id: 'g_co119_boulder', short: 'CO-119 Boulder Cyn' },
      { id: 'g_co72_arvada', short: 'CO-72 Coal Creek' },
      { id: 'g_us24_cos', short: 'US-24 Ute Pass' },
    ],
    places: [
      { id: 'boulder', label: 'Boulder', lat: 40.0, lon: -105.3 },
      { id: 'littleton', label: 'Littleton / Englewood', lat: 39.5, lon: -105.3 },
      { id: 'denver', label: 'Denver', lat: 40.0, lon: -104.8 },
    ],
    dur_min: [
      18, 24, 8, 40, 22, 60,   // (0,0) SW Littleton
      40, 48, 35, 70, 55, 12,  // (0,1) SE South/COS
      32, 22, 42, 5, 20, 90,   // (1,0) NW Boulder
      20, 26, 28, 35, 24, 65,  // (1,1) NE Denver
    ],
    dist_km: [
      20, 28, 10, 45, 25, 70,
      45, 55, 40, 80, 65, 15,
      36, 24, 48, 6, 22, 105,
      24, 30, 32, 40, 28, 75,
    ],
  };
}

function makeSyntheticResortFeed(overrides = {}) {
  return {
    schema_version: '2.0',
    local_time: '2026-12-05 21:35 MST',
    resort: {
      slug: 'breck',
      name: 'Breckenridge',
      short: 'Breck',
      corridor_id: 'I-70',
      lat: 39.4802,
      lon: -106.0667,
      resort_type: 'destination_town',
      has_evening_town: true,
      lift_open: '08:55',
      lift_close: '16:00',
      escape_note: 'US-285 via Hoosier Pass is only viable if I-70 is closed.',
      data_provenance: {
        data_quality: 'high',
        traffic_model: 'live_radar_and_historical_counts',
        caveat: '',
      },
      ...(overrides.resort || {}),
    },
    live_corridor: {
      wb: { status: 'FLOWING', has_closure: false, mean_mph: 58.0, coverage_pct: 95.0 },
      eb: { status: 'SLOW', has_closure: false, mean_mph: 42.0, coverage_pct: 91.0 },
    },
    active_alerts: overrides.active_alerts ?? [
      { event: 'Winter Storm Warning', headline: 'Winter Storm Warning until 11 AM' },
    ],
    route_days: overrides.route_days ?? [
      {
        date: '2026-12-05',
        day_label: 'Sat Dec 05',
        horizon_days: 0,
        day_kind: 'weekend',
        is_holiday: false,
        wb: {
          g_i70_morrison: {
            route: 'I-70 Floyd Hill',
            dist_m: 100000,
            hours: [
              { h: 6, m_s: 6000, lo_s: 5700, hi_s: 6400, d_m: 30, st: 'CONGESTED', cl: false, cf: 85, sn: 2.0, tc: -8.0, r: 'peak', past: true },
            ],
          },
        },
        eb: {},
      },
      {
        date: '2026-12-06',
        day_label: 'Sun Dec 06',
        horizon_days: 1,
        day_kind: 'weekend',
        is_holiday: false,
        wb: {
          // At 6 AM I-70 is jammed (+45m, 7600s); US-285 is 7300s (so Littleton flips to US-285 even after 18m causal shift!);
          // At 7 AM I-70 clears to 5400s (so Littleton switches back to I-70!)
          g_i70_morrison: {
            route: 'I-70 Floyd Hill',
            dist_m: 100000,
            hours: [
              { h: 6, m_s: 7600, lo_s: 7200, hi_s: 8200, d_m: 45, st: 'CONGESTED', cl: false, cf: 82, sn: 4.0, tc: -10.0, r: 'peak surge', past: false },
              { h: 7, m_s: 5400, lo_s: 5100, hi_s: 5800, d_m: 15, st: 'SLOW', cl: false, cf: 82, sn: 1.0, tc: -9.0, r: 'snow', past: false },
            ],
          },
          g_us6_golden: {
            route: 'US-6 Clear Creek',
            dist_m: 98000,
            hours: [
              { h: 6, m_s: 7660, lo_s: 7300, hi_s: 8250, d_m: 44, st: 'CONGESTED', cl: false, cf: 82, sn: 4.0, tc: -10.0, r: 'peak surge', past: false },
              { h: 7, m_s: 5460, lo_s: 5150, hi_s: 5850, d_m: 14, st: 'SLOW', cl: false, cf: 82, sn: 1.0, tc: -9.0, r: 'snow', past: false },
            ],
          },
          g_us285_morrison: {
            route: 'US-285 Hoosier',
            dist_m: 131200,
            hours: [
              { h: 6, m_s: 7300, lo_s: 6900, hi_s: 7900, d_m: 20, st: 'SLOW', cl: false, cf: 80, sn: 3.0, tc: -10.0, r: 'snow', past: false },
              { h: 7, m_s: 7200, lo_s: 6800, hi_s: 7700, d_m: 18, st: 'SLOW', cl: false, cf: 80, sn: 2.0, tc: -9.0, r: 'snow', past: false },
            ],
          },
          g_us24_cos: {
            route: 'US-24 Ute Pass',
            dist_m: 154500,
            hours: [
              { h: 6, m_s: 8400, lo_s: 7600, hi_s: 9500, d_m: 20, st: 'SLOW', cl: false, cf: 30, sn: 2.0, tc: -10.0, r: 'snow', past: false },
              { h: 7, m_s: 8400, lo_s: 7600, hi_s: 9500, d_m: 20, st: 'SLOW', cl: false, cf: 30, sn: 2.0, tc: -9.0, r: 'snow', past: false },
            ],
          },
        },
        eb: {},
      },
    ],
  };
}

test('geohash round-trip and Front Range accuracy', () => {
  const hash = encodeGeohash(40.015, -105.2705, 6);
  assert.equal(hash.length, 6);
  assert.equal(isValidGeohash(hash), true);
  assert.equal(isValidGeohash('invalid!'), false);

  const pt = decodeGeohash(hash);
  assert.ok(haversineKm(40.015, -105.2705, pt.lat, pt.lon) < 0.8);
});

test('short URL parser and builder cover anonymous geohash formats', () => {
  const parsed = parseRouteUrl('?breck/eb/9xj5ss/2026-12-07', '', '/');
  assert.deepEqual(parsed, { resort: 'breck', dir: 'eb', geohash: '9xj5ss', date: '2026-12-07' });

  const queryForm = parseRouteUrl('?to=winter-park&dir=home&at=9xj64f', '', '/');
  assert.equal(queryForm.resort, 'wp');
  assert.equal(queryForm.dir, 'eb');
  assert.equal(queryForm.geohash, '9xj64f');

  assert.equal(
    buildShortPath({ resort: 'breck', dir: 'wb', geohash: '9xj5ss', date: '2026-12-06', includeDate: false }),
    '?breck/wb/9xj5ss',
  );
  assert.equal(
    buildShortPath({ resort: 'breck', dir: 'eb', geohash: '9xj5ss', date: '2026-12-07', includeDate: true }),
    '?breck/eb/9xj5ss/2026-12-07',
  );

  assert.equal(normalizeResortSlug('breckenridge'), 'breck');
  assert.equal(normalizeDirection('home'), 'eb');
  assert.deepEqual(parseLatLonString('40.015, -105.27'), { lat: 40.015, lon: -105.27 });
  assert.equal(parseLatLonString('0, 0'), null);
});

test('per-location OSRM feeder + route_days dynamically adapts routes by location AND hour', () => {
  const feeders = makeSyntheticFeeders();
  const feed = makeSyntheticResortFeed();

  // Boulder NW (40.0, -105.3): picks US-6 Clear Creek
  const boulderHash = encodeGeohash(40.0, -105.3, 6);
  assert.equal(resolveDefaultDate(feed, 'wb', boulderHash, feeders), '2026-12-06');
  const vmBoulder = buildTripViewModel({ resortFeed: feed, feeders, geohash: boulderHash, dir: 'wb' });
  assert.equal(vmBoulder.origin.displayLabel, 'Boulder');
  assert.equal(vmBoulder.date.shortLabel, 'Tomorrow');
  assert.equal(vmBoulder.hourly[0].routeShort, 'US-6');
  assert.ok(vmBoulder.hourly[0].candidates.length >= 3);

  // Denver NE (40.0, -104.8): picks I-70 Floyd Hill
  const denverHash = encodeGeohash(40.0, -104.8, 6);
  const vmDenver = buildTripViewModel({ resortFeed: feed, feeders, geohash: denverHash, dir: 'wb' });
  assert.equal(vmDenver.hourly[0].routeShort, 'I-70');

  // Littleton SW (39.5, -105.3): dynamically flips to US-285 at jammed 6 AM, then switches back to I-70 at clear 7 AM!
  const littletonHash = encodeGeohash(39.5, -105.3, 6);
  const vmLittleton = buildTripViewModel({ resortFeed: feed, feeders, geohash: littletonHash, dir: 'wb' });
  assert.equal(vmLittleton.origin.displayLabel, 'Littleton');
  assert.equal(vmLittleton.hourly[0].hour, 6);
  assert.equal(vmLittleton.hourly[0].routeShort, 'US-285');
  assert.equal(vmLittleton.hourly[1].hour, 7);
  assert.equal(vmLittleton.hourly[1].routeShort, 'I-70');
});

test('closed primary gateway automatically fails over to fastest open alternate', () => {
  const feeders = makeSyntheticFeeders();
  const feed = makeSyntheticResortFeed({
    route_days: [
      {
        date: '2026-12-06',
        day_label: 'Sun Dec 06',
        horizon_days: 1,
        day_kind: 'weekend',
        is_holiday: false,
        wb: {
          g_us6_golden: {
            route: 'US-6 Clear Creek',
            dist_m: 98000,
            hours: [{ h: 7, m_s: 5400, lo_s: 5100, hi_s: 5800, d_m: 10, st: 'CLOSED', cl: true, cf: 45, sn: 2, tc: -8, r: 'closure', past: false }],
          },
          g_i70_morrison: {
            route: 'I-70 Floyd Hill',
            dist_m: 100000,
            hours: [{ h: 7, m_s: 5800, lo_s: 5400, hi_s: 6200, d_m: 15, st: 'SLOW', cl: false, cf: 82, sn: 2, tc: -8, r: 'snow', past: false }],
          },
        },
        eb: {},
      },
    ],
  });

  const boulderHash = encodeGeohash(40.0, -105.3, 6);
  const vm = buildTripViewModel({ resortFeed: feed, feeders, geohash: boulderHash, dir: 'wb', dateIso: '2026-12-06' });
  assert.equal(vm.verdict, 'GO');
  assert.equal(vm.hourly[0].routeShort, 'I-70');
  assert.equal(vm.hourly[0].candidates[1].closed, true);

  // Detour notice clarifies open detour route ONLY when the primary corridor is closed
  const detourVm = { date: { key: 'today' }, resort: { corridorId: 'I-70' }, liveCorridor: { has_closure: true }, verdict: 'GO' };
  const detour = resolveDetourNotice(
    detourVm,
    { route: 'US-285 Hoosier', routeShort: 'US-285', closed: false, candidates: [{ route: 'I-70 Floyd Hill', routeShort: 'I-70', closed: true }] },
  );
  assert.deepEqual(detour, { detourName: 'Hoosier Pass', closedLabel: 'I-70 Closure Active' });
  assert.equal(resolveDetourNotice({ date: { key: 'today' }, verdict: 'DONT_GO' }, { closed: true }), null);
  // When primary I-70 wins and ONLY an alternate (e.g. US-285 or US-6) is closed, MUST NOT show a detour!
  assert.equal(resolveDetourNotice(vm, vm.hourly[0]), null);
  assert.equal(
    resolveDetourNotice(detourVm, {
      hour: 8,
      route: 'I-70 Floyd Hill',
      routeShort: 'I-70',
      closed: false,
      candidates: [
        { route: 'I-70 Floyd Hill', routeShort: 'I-70', closed: false },
        { route: 'US-285 Hoosier', routeShort: 'US-285', closed: true },
      ],
    }),
    null,
  );
  assert.equal(
    hasPrimaryClosureAtHour(detourVm, {
      hour: 8,
      route: 'I-70 Floyd Hill',
      routeShort: 'I-70',
      closed: false,
      candidates: [
        { route: 'I-70 Floyd Hill', routeShort: 'I-70', closed: false },
        { route: 'US-285 Hoosier', routeShort: 'US-285', closed: true },
      ],
    }),
    false,
  );
  // Future open hour (e.g. 5 PM EB) with no closed candidate MUST NOT claim closure active!
  assert.equal(
    resolveDetourNotice(detourVm, {
      hour: 17,
      route: 'I-70 Floyd Hill',
      routeShort: 'I-70',
      closed: false,
      candidates: [{ route: 'I-70 Floyd Hill', routeShort: 'I-70', closed: false }],
    }),
    null,
  );

  // Hour-accurate alert suppresses morning closure & expired morning warning at 5 PM,
  // while matching mid-hour onsets cleanly
  const alertVm = {
    date: { key: 'today', date: '2026-12-06' },
    resort: { corridorId: 'I-70', dataQuality: 'high' },
    liveCorridor: { has_closure: true },
    verdict: 'GO',
    activeAlerts: [{ event: 'Winter Storm Warning', onset: '2026-12-06T08:15:00-07:00', ends: '2026-12-06T11:00:00-07:00' }],
  };
  assert.equal(resolveHourAlert(alertVm, { hour: 7, closed: false }).headline, '');
  assert.equal(resolveHourAlert(alertVm, { hour: 8, closed: false }).headline, 'Winter Storm Warning');
  assert.equal(resolveHourAlert(alertVm, { hour: 11, closed: false }).headline, '');
  assert.equal(resolveHourAlert(alertVm, { hour: 17, closed: false }).headline, '');
  assert.equal(resolveHourAlert(alertVm, { hour: 8, closed: true }).headline, 'I-70 Closure Active');
});

test('bilinear feeder interpolation agrees smoothly across grid interior', () => {
  const feeders = makeSyntheticFeeders();
  const mid = interpFeeders(feeders, 39.75, -105.05);
  assert.ok(mid.g_i70_morrison.feederS > 18 * 60 && mid.g_i70_morrison.feederS < 40 * 60);
});

test('low_unmeasured resort surfaces honest caveat and warning metadata', () => {
  const feeders = makeSyntheticFeeders();
  const feed = makeSyntheticResortFeed({
    resort: {
      slug: 'eldora',
      name: 'Eldora',
      short: 'Eldora',
      corridor_id: 'CO-119',
      data_provenance: {
        data_quality: 'low_unmeasured',
        traffic_model: 'free_flow_unmeasured',
        caveat: 'No live CDOT radar speed sensors on CO-119.',
      },
    },
    active_alerts: [],
  });
  const vm = buildTripViewModel({ resortFeed: feed, feeders, geohash: encodeGeohash(40.0, -105.3, 6), dir: 'wb', dateIso: '2026-12-06' });
  assert.equal(vm.resort.dataQuality, 'low_unmeasured');
  assert.equal(vm.alertHeadline, 'Unmeasured canyon');
  assert.match(vm.resort.caveat, /No live CDOT radar/);
});

test('formatting helpers obey XhYm and short route rules', () => {
  assert.equal(formatDurationHuman(7200), '2h00m');
  assert.equal(formatDurationHuman(2880), '48m');
  assert.deepEqual(formatHourParts(5), { main: '5:00', ampm: 'AM', short: '5a' });
  assert.deepEqual(formatHourParts(6.25), { main: '6:15', ampm: 'AM', short: '6:15a' });
  assert.deepEqual(formatHourParts(7.5), { main: '7:30', ampm: 'AM', short: '7:30a' });
  assert.deepEqual(formatHourParts(16), { main: '4:00', ampm: 'PM', short: '4p' });
  assert.equal(shortRouteLabel('US-6 Clear Creek'), 'US-6');
  assert.equal(shortRouteLabel('I-70 Floyd Hill'), 'I-70');
  assert.equal(shortRouteLabel('CO-119 Boulder Cyn'), 'CO-119');
});

test('self-hosted Colorado places autocomplete resolves ZIPs, cities, pasted addresses, and street detection offline', () => {
  const bundle = {
    p: [
      ['Arvada', 'City', '9xj4x5'],
      ['Boulder', 'City', '9xj5ss'],
      ['Gunbarrel', 'Area', '9xj5vq'],
      ['80002', 'Arvada ZIP', '9xj62h'],
      ['80302', 'Boulder ZIP', '9xj5sk'],
    ],
  };

  assert.equal(searchLocalPlaces(bundle, '80302')[0].geohash, '9xj5sk');
  assert.equal(searchLocalPlaces(bundle, 'arv')[0].label, 'Arvada');
  assert.equal(searchLocalPlaces(bundle, '7500 Grandview Ave, Arvada, CO 80002')[0].label, '80002');
  assert.equal(searchLocalPlaces(bundle, '7500 Grandview Ave, Arvada')[0].label, 'Arvada');
  assert.equal(searchLocalPlaces(bundle, '40.015, -105.27')[0].label, 'Use coordinates');
  assert.equal(looksLikeStreetQuery('7500 Grandview Ave'), true);
  assert.equal(looksLikeStreetQuery('Boulder'), false);
});

test('why_sheet slices live I-70 zones cleanly to resort exit and ranks warnings + traction laws', () => {
  const liveWb = {
    status: 'STOPPED',
    has_closure: false,
    coverage_pct: 97.8,
    freshness_s: 120,
    blocked_stretches: [{ mp_from: 250, mp_to: 252 }],
    worst_stretches: [
      { status: 'SLOW', mp_from: 235, mp_to: 250, mean_speed_mph: 29, min_speed_mph: 15, provenance: 'MEASURED' },
      { status: 'FLOWING', mp_from: 163, mp_to: 235, mean_speed_mph: 55, min_speed_mph: 47, provenance: 'MEASURED' },
      { status: 'FLOWING', mp_from: 252, mp_to: 259, mean_speed_mph: 46, min_speed_mph: 43, provenance: 'MEASURED' },
    ],
    incidents: [
      { type: 'Traction Law Code 15', is_closure: false, mp: 241, end_mp: 259 },
      { type: 'Chain Law Code 18', is_closure: false, mp: 241, end_mp: 259 },
    ],
  };

  const segs = buildCorridorSegments(liveWb, { slug: 'breck', corridorId: 'I-70' }, 'wb');
  assert.equal(segs.unmeasured, false);
  // Clipped to Silverthorne MP 205 (never includes MP 163 Vail/Glenwood!)
  assert.equal(Math.min(...segs.ribbon.map((r) => r.mpLo)), 205);
  assert.equal(segs.highlights[0].status, 'STOPPED');
  assert.equal(segs.highlights[0].speedText, 'Standstill');
  assert.equal(segs.highlights[1].speedText, '15-29 mph');

  // Unmeasured CO-119 never shows fake green bars
  const unm = buildCorridorSegments({ coverage_pct: 0, has_closure: false, blocked_stretches: [] }, { slug: 'eldora', corridorId: 'CO-119' }, 'wb');
  assert.equal(unm.unmeasured, true);

  // Severity ranking picks Winter Storm Warning over Plains Advisory + extracts Traction/Chain pills
  const pills = extractRoadPills(
    {
      date: { key: 'today', date: '2026-12-06' },
      resort: { slug: 'breck', corridorId: 'I-70' },
      liveCorridor: {
        ...liveWb,
        incidents: [
          ...liveWb.incidents,
          { type: 'Road Closure', is_closure: true, mp: 225, end_mp: 225 },
        ],
      },
      activeAlerts: [
        { event: 'Winter Weather Advisory', onset: '2026-12-06T03:28:00-07:00', ends: '2026-12-06T11:00:00-07:00' },
        { event: 'Winter Storm Warning', onset: '2026-12-06T03:28:00-07:00', ends: '2026-12-06T11:00:00-07:00' },
      ],
    },
    { hour: 8, closed: false, candidates: [{ route: 'I-70 Floyd Hill', routeShort: 'I-70', closed: true }], tempC: -13.3, snowMmH: 5.0 },
  );
  assert.match(pills[0].text, /^Winter Storm Warning/);
  assert.ok(pills.some((p) => p.text === 'Closure near MP 225'));
  assert.ok(pills.some((p) => p.text === 'AWD/4WD or winter tires required (MP 241-259)'));
  assert.ok(pills.some((p) => p.text === 'Commercial chain law active'));
  assert.ok(pills.some((p) => /°F/.test(p.text)));
  assert.equal(pills.some((p) => /Code 15|\bCMV\b/i.test(p.text)), false);

  // At 5 PM open hour, expired morning warning & morning closure pill are suppressed
  const pmPills = extractRoadPills(
    {
      date: { key: 'today', date: '2026-12-06' },
      resort: { slug: 'breck', corridorId: 'I-70' },
      liveCorridor: {
        ...liveWb,
        incidents: [{ type: 'Road Closure', is_closure: true, mp: 225, end_mp: 225 }],
      },
      activeAlerts: [{ event: 'Winter Storm Warning', onset: '2026-12-06T03:28:00-07:00', ends: '2026-12-06T11:00:00-07:00' }],
    },
    { hour: 17, closed: false, candidates: [{ route: 'I-70 Floyd Hill', closed: false }], tempC: -8.0, snowMmH: 0 },
  );
  assert.equal(pmPills.some((p) => /Warning|Closure/.test(p.text)), false);

  // When only an alternate is closed and primary I-70 is open, Closure pill is suppressed
  const altClosedPills = extractRoadPills(
    {
      date: { key: 'today', date: '2026-12-06' },
      resort: { slug: 'breck', corridorId: 'I-70' },
      liveCorridor: {
        ...liveWb,
        incidents: [{ type: 'Road Closure', is_closure: true, mp: 225, end_mp: 225 }],
      },
      activeAlerts: [],
    },
    {
      hour: 8,
      closed: false,
      candidates: [
        { route: 'I-70 Floyd Hill', routeShort: 'I-70', closed: false },
        { route: 'US-285 Hoosier', routeShort: 'US-285', closed: true },
      ],
      tempC: -8.0,
      snowMmH: 0,
    },
  );
  assert.equal(altClosedPills.some((p) => /Closure/.test(p.text)), false);

  // On Tomorrow, live CDOT incidents are never carried forward
  const tomPills = extractRoadPills(
    {
      date: { key: 'tomorrow', date: '2026-12-07' },
      resort: { slug: 'breck', corridorId: 'I-70' },
      liveCorridor: liveWb,
      activeAlerts: [],
    },
    { hour: 8, closed: false, candidates: [], tempC: -5.0, snowMmH: 0 },
  );
  assert.equal(tomPills.some((p) => /Traction|Chain|Closure/.test(p.text)), false);
});

test('why_sheet builds route-aware ribbons for US-6, I-70, US-285, US-24, CO-119, CO-72, and US-40', () => {
  const liveI70Wb = {
    status: 'CLOSED',
    has_closure: true,
    coverage_pct: 97.8,
    freshness_s: 90,
    blocked_stretches: [{ mp_from: 250, mp_to: 252 }],
    worst_stretches: [
      { status: 'SLOW', mp_from: 239, mp_to: 250, mean_speed_mph: 29, min_speed_mph: 19, provenance: 'MEASURED' },
      { status: 'FLOWING', mp_from: 163, mp_to: 239, mean_speed_mph: 56, min_speed_mph: 45, provenance: 'MEASURED' },
      { status: 'FLOWING', mp_from: 252, mp_to: 259, mean_speed_mph: 49, min_speed_mph: 44, provenance: 'MEASURED' },
    ],
    incidents: [
      { type: 'Road Closure', is_closure: true, mp: 251, end_mp: 252 },
      { type: 'Traction Law Code 15', is_closure: false, mp: 225, end_mp: 243 },
    ],
  };

  const liveRoutes = {
    g_us6_golden: {
      corridor_id: 'US-6',
      label: 'US-6 Clear Creek',
      from_label: 'Golden',
      to_label: 'Floyd Hill (MP 244)',
      status: 'SLOW',
      has_closure: false,
      measured: true,
      mean_mph: 23,
      min_mph: 20,
      freshness_s: 120,
      stations: [
        { label: 'Golden Canyon', mp: 260, mph: 23, ff_mph: 42, status: 'SLOW' },
        { label: 'Tunnel 1', mp: 255, mph: 20, ff_mph: 40, status: 'SLOW' },
      ],
      incidents: [],
    },
    g_us285_morrison: {
      corridor_id: 'US-285',
      label: 'US-285 Hoosier',
      from_label: 'Morrison',
      mid_label: 'Hoosier Pass',
      to_label: 'Breck',
      status: 'FLOWING',
      has_closure: false,
      measured: true,
      mean_mph: 46,
      min_mph: 41,
      freshness_s: 180,
      stations: [
        { label: 'Conifer', mp: 234, mph: 48, ff_mph: 50, status: 'FLOWING' },
        { label: 'Hoosier Summit', mp: 81.5, mph: 41, ff_mph: 42, status: 'FLOWING' },
      ],
      incidents: [],
    },
    g_co119_boulder: {
      corridor_id: 'CO-119',
      label: 'CO-119 Boulder Cyn',
      from_label: 'Boulder',
      mid_label: 'Nederland',
      to_label: 'Eldora',
      status: 'SLOW',
      has_closure: false,
      measured: true,
      mean_mph: 27,
      min_mph: 22,
      freshness_s: 150,
      stations: [
        { label: 'Boulder Mouth', mp: 22, mph: 34, ff_mph: 40, status: 'FLOWING' },
        { label: 'Boulder Falls', mp: 26, mph: 22, ff_mph: 40, status: 'SLOW' },
      ],
      incidents: [],
    },
    corridor_us40: {
      corridor_id: 'US-40',
      label: 'US-40 Berthoud',
      from_label: 'Empire',
      mid_label: 'Berthoud Pass',
      to_label: 'Winter Park',
      status: 'FLOWING',
      has_closure: false,
      measured: true,
      mean_mph: 39,
      min_mph: 36,
      freshness_s: 210,
      stations: [{ label: 'Berthoud Summit', mp: 243, mph: 39, ff_mph: 42, status: 'FLOWING' }],
      incidents: [],
    },
  };

  // 1. US-6 Clear Creek with live virtual detector speed: Golden -> US-6 Jct (MP 244) -> Silverthorne (MP 205), ZERO Floyd Hill or El Rancho!
  const us6Live = buildCorridorSegments(liveI70Wb, { slug: 'breck', short: 'Breck', corridorId: 'I-70' }, 'wb', {
    activePt: { gateway: 'g_us6_golden', route: 'US-6 Clear Creek', routeShort: 'US-6' },
    liveRoutes,
  });
  assert.equal(us6Live.unmeasured, false);
  assert.equal(us6Live.leftLabel, 'Golden (US-6)');
  assert.equal(us6Live.midLabel, 'US-6 Jct (MP 244)');
  assert.equal(us6Live.rightLabel, 'Silverthorne (MP 205)');
  assert.ok(!us6Live.highlights.some((h) => String(h.label).includes('Floyd Hill') || String(h.mpRange).includes('Floyd Hill')),
    'US-6 Clear Creek bypass ribbon must never label stretches or junction as Floyd Hill');
  assert.equal(us6Live.ribbon[0].isUs6, true);
  assert.equal(us6Live.ribbon[0].status, 'SLOW');
  const i70Parts = us6Live.ribbon.filter((s) => !s.isUs6);
  assert.ok(i70Parts.length > 0);
  assert.ok(Math.max(...i70Parts.map((s) => s.mpHi)) <= 244);
  assert.equal(us6Live.ribbon.some((s) => s.status === 'CLOSED' || s.status === 'STOPPED'), false);
  assert.equal(us6Live.highlights[0].label, 'US-6 Clear Creek');
  assert.match(us6Live.highlights[0].speedText, /23 mph/);
  assert.doesNotMatch(JSON.stringify(us6Live), /bypass|\u2014/i);

  // 1b. US-6 Clear Creek EB reverses order (I-70 first, US-6 last)
  const us6Eb = buildCorridorSegments(liveI70Wb, { slug: 'breck', short: 'Breck', corridorId: 'I-70' }, 'eb', {
    activePt: { gateway: 'g_us6_golden', route: 'US-6 Clear Creek', routeShort: 'US-6' },
    liveRoutes,
  });
  assert.equal(us6Eb.ribbon[us6Eb.ribbon.length - 1].isUs6, true);
  assert.equal(us6Eb.rightLabel, 'Golden (US-6)');

  // 2. US-6 Clear Creek when virtual detectors absent: honest modeled US-6 status + live I-70 MP 244->205
  const us6Muted = buildCorridorSegments(liveI70Wb, { slug: 'breck', short: 'Breck', corridorId: 'I-70' }, 'wb', {
    activePt: { gateway: 'g_us6_golden', route: 'US-6 Clear Creek', routeShort: 'US-6', note: 'I-70 diversion spillover' },
    liveRoutes: {},
  });
  assert.equal(us6Muted.ribbon[0].status, 'UNMEASURED');
  assert.equal(us6Muted.highlights[0].speedText, 'Open · I-70 spillover');
  assert.equal(us6Muted.ribbon.some((s) => s.status === 'CLOSED'), false);

  // 2b. Regression: EB I-70 -> US-6 with 97% live coverage but only >MP 244 stretches in worst_stretches
  // NEVER falls back to 'No live speed sensors'; renders EB title + measured I-70 fallback ribbon + US-6 leg
  const liveI70EastOnly = {
    status: 'SLOW',
    has_closure: false,
    coverage_pct: 97.1,
    mean_mph: 61.2,
    freshness_s: 20,
    blocked_stretches: [],
    worst_stretches: [
      { status: 'SLOW', mp_from: 244, mp_to: 249, mean_speed_mph: 33.9, min_speed_mph: 28.3, provenance: 'MEASURED' },
      { status: 'SLOW', mp_from: 255, mp_to: 260, mean_speed_mph: 31.6, min_speed_mph: 7.9, provenance: 'MEASURED' },
    ],
  };
  const us6EbFallback = buildCorridorSegments(liveI70EastOnly, { slug: 'breck', short: 'Breck', corridorId: 'I-70' }, 'eb', {
    activePt: { gateway: 'g_us6_golden', route: 'US-6 Clear Creek', routeShort: 'US-6' },
    liveRoutes: { g_us6_golden: { measured: false, has_closure: false, road_condition: 'icy', incidents: [] } },
  });
  assert.equal(us6EbFallback.unmeasured, false);
  assert.equal(us6EbFallback.title, 'Live I-70 → US-6 from Breck');
  assert.equal(us6EbFallback.ribbon.length, 2);
  assert.equal(us6EbFallback.highlights[0].speedText, '61 mph flowing');
  assert.equal(us6EbFallback.highlights[1].speedText, 'Open · Icy');

  // 3. I-70 Floyd Hill shows full C-470 (MP 259) -> resort exit including El Rancho MP 250-252
  const i70Full = buildCorridorSegments(liveI70Wb, { slug: 'breck', short: 'Breck', corridorId: 'I-70' }, 'wb', {
    activePt: { gateway: 'g_i70_morrison', route: 'I-70 Floyd Hill', routeShort: 'I-70' },
    liveRoutes,
  });
  assert.equal(i70Full.leftLabel, 'C-470 (MP 259)');
  assert.equal(i70Full.ribbon.some((s) => s.status === 'CLOSED'), true);

  // 4. US-285 Hoosier on Breck NEVER shows I-70 bar
  const us285Seg = buildCorridorSegments(liveI70Wb, { slug: 'breck', short: 'Breck', corridorId: 'I-70' }, 'wb', {
    activePt: { gateway: 'g_us285_morrison', route: 'US-285 Hoosier', routeShort: 'US-285' },
    liveRoutes,
  });
  assert.equal(us285Seg.corridorId, 'US-285');
  assert.equal(us285Seg.leftLabel, 'Morrison');
  assert.equal(us285Seg.ribbon.some((s) => s.status === 'CLOSED'), false);

  // 4b. Unmeasured US-24 Ute Pass on Breck NEVER falls back to I-70's bar
  const us24Unm = buildCorridorSegments(liveI70Wb, { slug: 'breck', short: 'Breck', corridorId: 'I-70' }, 'wb', {
    activePt: { gateway: 'g_us24_cos', route: 'US-24 Ute Pass', routeShort: 'US-24' },
    liveRoutes,
  });
  assert.equal(us24Unm.unmeasured, true);
  assert.equal(us24Unm.corridorId, 'US-24');

  // 5. CO-119 Boulder Canyon on Eldora renders live virtual detector ribbon; unmeasured CO-72 stays honest
  const co119Seg = buildCorridorSegments({ coverage_pct: 0, has_closure: false }, { slug: 'eldora', short: 'Eldora', corridorId: 'CO-119' }, 'wb', {
    activePt: { gateway: 'g_co119_boulder', route: 'CO-119 Boulder Cyn', routeShort: 'CO-119' },
    liveRoutes,
  });
  assert.equal(co119Seg.unmeasured, false);
  assert.equal(co119Seg.corridorId, 'CO-119');
  assert.equal(co119Seg.leftLabel, 'Boulder');
  assert.equal(co119Seg.highlights[0].label, 'Boulder Falls');

  const co72Unm = buildCorridorSegments({ coverage_pct: 0, has_closure: false }, { slug: 'eldora', short: 'Eldora', corridorId: 'CO-119' }, 'wb', {
    activePt: { gateway: 'g_co72_arvada', route: 'CO-72 Coal Creek', routeShort: 'CO-72' },
    liveRoutes,
  });
  assert.equal(co72Unm.unmeasured, true);
  assert.equal(co72Unm.corridorId, 'CO-72');
  assert.match(co72Unm.message, /Open \(no closures\)/);
  assert.doesNotMatch(co72Unm.message, /No live speed sensors/i);

  // 6. US-40 Berthoud renders ONLY US-40 live bar
  const us40Seg = buildCorridorSegments({ coverage_pct: 0, has_closure: false }, { slug: 'wp', short: 'Winter Park', corridorId: 'US-40' }, 'wb', {
    activePt: { route: 'US-40 Berthoud', routeShort: 'US-40' },
    liveRoutes,
  });
  assert.equal(us40Seg.unmeasured, false);
  assert.equal(us40Seg.corridorId, 'US-40');
  assert.equal(us40Seg.leftLabel, 'Empire');

  // 7. US-6 road pills exclude El Rancho MP 251 closure while preserving MP 225-243 traction law
  const us6Pills = extractRoadPills(
    {
      date: { key: 'today', date: '2026-12-06' },
      resort: { slug: 'breck', corridorId: 'I-70' },
      liveCorridor: liveI70Wb,
      liveRoutes,
      activeAlerts: [],
    },
    { hour: 11, gateway: 'g_us6_golden', route: 'US-6 Clear Creek', routeShort: 'US-6', closed: false, candidates: [{ route: 'I-70 Floyd Hill', routeShort: 'I-70', closed: true }] },
  );
  assert.equal(us6Pills.some((p) => /Closure near MP 251/.test(p.text)), false);
  assert.ok(us6Pills.some((p) => p.text === 'AWD/4WD or winter tires required (MP 225-243)'));
});

test('observed actuals resolve door-to-door per geohash and render Option 3 solid reality + forecast ghost', () => {
  const feeders = makeSyntheticFeeders();
  const feed = makeSyntheticResortFeed({
    route_days: [
      {
        date: '2026-12-06',
        day_label: 'Sun Dec 06',
        horizon_days: 0,
        day_kind: 'weekend',
        is_holiday: false,
        wb: {
          g_i70_morrison: {
            route: 'I-70 Floyd Hill',
            dist_m: 108400,
            hours: [
              { h: 4, m_s: 5400, lo_s: 5000, hi_s: 5900, d_m: 18, st: 'SLOW', cl: false, cf: 90, sn: 1, tc: -10, r: 'early', past: true, act_s: 5250, act_st: 'settled', act_cov: 96 },
              { h: 5, m_s: 5800, lo_s: 5400, hi_s: 6300, d_m: 26, st: 'CONGESTED', cl: false, cf: 90, sn: 2, tc: -10, r: 'snow', past: true, act_s: 5200, act_st: 'settled', act_cov: 96 },
              { h: 6, m_s: 7200, lo_s: 6700, hi_s: 7800, d_m: 49, st: 'CONGESTED', cl: false, cf: 90, sn: 3, tc: -11, r: 'peak', past: true, act_s: 5100, act_st: 'settled', act_cov: 96 },
              { h: 7, m_s: 9000, lo_s: 8400, hi_s: 9800, d_m: 90, st: 'CLOSED', cl: true, cf: 45, sn: 4, tc: -11, r: 'closed', past: true, act_s: 6200, act_st: 'inflight', act_cov: 82 },
              { h: 8, m_s: 9000, lo_s: 8400, hi_s: 9800, d_m: 90, st: 'CLOSED', cl: true, cf: 45, sn: 4, tc: -11, r: 'closed', past: false },
              { h: 9, m_s: 6600, lo_s: 6100, hi_s: 7200, d_m: 40, st: 'CONGESTED', cl: false, cf: 88, sn: 2, tc: -10, r: 'snow', past: false },
            ],
          },
          g_us285_morrison: {
            route: 'US-285 Hoosier',
            dist_m: 131200,
            hours: [
              { h: 4, m_s: 6800, lo_s: 6400, hi_s: 7300, d_m: 8, st: 'OPEN', cl: false, cf: 75, sn: 1, tc: -10, r: 'early', past: true },
              { h: 5, m_s: 6900, lo_s: 6500, hi_s: 7400, d_m: 10, st: 'OPEN', cl: false, cf: 75, sn: 2, tc: -10, r: 'snow', past: true },
              { h: 6, m_s: 7500, lo_s: 7100, hi_s: 8000, d_m: 20, st: 'SLOW', cl: false, cf: 75, sn: 3, tc: -11, r: 'snow', past: true },
              { h: 7, m_s: 7800, lo_s: 7300, hi_s: 8400, d_m: 28, st: 'SLOW', cl: false, cf: 54, sn: 4, tc: -11, r: 'detour', past: true },
              { h: 8, m_s: 7800, lo_s: 7300, hi_s: 8400, d_m: 28, st: 'SLOW', cl: false, cf: 54, sn: 4, tc: -11, r: 'detour', past: false },
              { h: 9, m_s: 7500, lo_s: 7100, hi_s: 8000, d_m: 20, st: 'SLOW', cl: false, cf: 75, sn: 2, tc: -10, r: 'snow', past: false },
            ],
          },
        },
        eb: {},
      },
    ],
  });

  const denverHash = encodeGeohash(40.0, -104.8, 6);
  const vm = buildTripViewModel({ resortFeed: feed, feeders, geohash: denverHash, dir: 'wb', dateIso: '2026-12-06' });
  const i70FeederS = interpFeeders(feeders, vm.origin.lat, vm.origin.lon).g_i70_morrison.feederS;
  assert.equal(vm.hasObservedActuals, true);

  const h5 = vm.hourly.find((h) => h.hour === 5);
  const h6 = vm.hourly.find((h) => h.hour === 6);
  const h7 = vm.hourly.find((h) => h.hour === 7);
  const h8 = vm.hourly.find((h) => h.hour === 8);

  // 5a & 6a: causal outbound shift evaluates Morrison at h + i70FeederS / 3600 (~20.15m -> frac ~0.336)
  const frac = i70FeederS / 3600;
  const expH5ActS = i70FeederS + Math.round(5200 + frac * (5100 - 5200));
  const expH6ActS = i70FeederS + Math.round(5100 + frac * (6200 - 5100));
  assert.equal(h5.actualS, expH5ActS);
  assert.equal(h5.actualState, 'settled');
  assert.equal(h5.actualCovPct, 96);
  // 6a forecast stays open at 7200s via closure-boundary guard (6 open / 7 closed, frac <= 0.5 -> lo); actual interpolates 6 (settled) & 7 (inflight)
  assert.equal(h6.actualS, expH6ActS);
  assert.equal(h6.actualState, 'inflight');
  assert.equal(h6.actualDeltaMin, Math.round((expH6ActS - (i70FeederS + 7200)) / 60));
  // 7a: winning forecast detoured to US-285, yet I-70 observed inflight actual is surfaced honestly without bogus cross-route delta
  assert.equal(h7.routeShort, 'US-285');
  assert.equal(h7.actualS, i70FeederS + 6200);
  assert.equal(h7.actualState, 'inflight');
  assert.equal(h7.actualGateway, 'g_i70_morrison');
  assert.equal(h7.actualRoute, 'I-70');
  assert.equal(h7.actualMatchesWin, false);
  assert.equal(h7.actualForecastRoute, 'US-285');
  assert.equal(h7.actualDeltaMin, null);
  // Same-route pairing: curveForecastS pairs on observed I-70 gateway on past 7a, while upcoming 8a keeps winning US-285 detour duration
  assert.equal(h7.curveForecastS, i70FeederS + 9000);
  assert.equal(h8.curveForecastS, h8.durationS);
  assert.equal(h6.actualMatchesWin, true);
  // Detour pill suppressed when inspecting observed past hour 7a, active on upcoming 8a
  assert.equal(resolveDetourNotice(vm, h7), null);
  assert.ok(resolveDetourNotice(vm, h8));
  assert.equal(h8.actualS, null);

  // Default state (selected 8a): Option 3 solid slate observed past + dashed forecast ghost + micro-key
  const defRes = buildWaveCurveSvg({ vm, activePt: h8, isScrubbed: false });
  assert.equal(defRes.hasObserved, true);
  assert.match(defRes.svg, /height="194"/);
  assert.match(defRes.svg, /id="dsClipPast"/);
  assert.match(defRes.svg, /stroke="#334155" stroke-width="3\.0"/);
  assert.match(defRes.svg, /stroke-dasharray="4 3\.5"/);
  assert.match(defRes.svg, />Observed</);
  assert.match(defRes.svg, />Forecast</);
  assert.match(defRes.svg, /class="ds-key-forecast-smear"/);
  const defFcKeyLine = defRes.svg.match(/<line class="ds-key-forecast-line"[^>]*>/);
  assert.ok(defFcKeyLine, 'forecast key line must render');
  assert.doesNotMatch(defFcKeyLine[0], /stroke-dasharray/);
  assert.match(defRes.svg, /text-anchor="start"[^>]*>Free flow /);
  assert.doesNotMatch(defRes.svg, /actual</);
  assert.doesNotMatch(defRes.svg, />Now</); // suppressed because selector sits on 8a boundary!

  // Proportional Y-axis: a ~30-min gap on a ~2h drive must NOT fill >65% of the plot height
  const h6Pt = defRes.pts.find((p) => p.hour === 6);
  const gapPx = Math.abs(h6Pt.actY - h6Pt.y);
  assert.ok(gapPx < 65, `Expected proportional gap < 65px, got ${gapPx.toFixed(1)}px`);
  assert.match(defRes.svg, /Free flow /);

  // Scrubbed to past settled 5a: solid slate dot on observed + hollow reference ring on forecast + Now divider + no colliding 5a label
  const scrubRes = buildWaveCurveSvg({ vm, activePt: h5, isScrubbed: true });
  assert.match(scrubRes.svg, /r="7\.5" fill="#334155"/);
  assert.match(scrubRes.svg, /r="5\.5" fill="#faf9f6"/);
  assert.match(scrubRes.svg, />Now</);
  assert.doesNotMatch(scrubRes.svg, new RegExp(`${formatDurationHuman(h5.actualS)} actual`));
  assert.doesNotMatch(scrubRes.svg, /\u2014/);

  // Unmeasured/Tomorrow curve (no actuals): compact 178px SVG with zero Observed key or clip split
  const noObsFeed = makeSyntheticResortFeed();
  const vmTmrw = buildTripViewModel({ resortFeed: noObsFeed, feeders, geohash: denverHash, dir: 'wb', dateIso: '2026-12-06' });
  assert.equal(vmTmrw.hasObservedActuals, false);
  const plainRes = buildWaveCurveSvg({ vm: vmTmrw, activePt: vmTmrw.hourly[0], isScrubbed: false });
  assert.equal(plainRes.hasObserved, false);
  assert.match(plainRes.svg, /height="178"/);
  assert.doesNotMatch(plainRes.svg, /dsClipPast/);
  assert.doesNotMatch(plainRes.svg, />Observed</);

  // Boulder user: US-6 wins overall, yet past observed actual is on g_i70_morrison -> curveForecastS pairs on I-70 (NOT US-6) on past hours,
  // while preserving faster US-6 on upcoming hours
  const us6VsI70Feed = makeSyntheticResortFeed({
    route_days: [
      {
        date: '2026-12-06',
        day_label: 'Sun Dec 06',
        horizon_days: 0,
        day_kind: 'weekend',
        is_holiday: false,
        wb: {
          g_us6_golden: {
            route: 'US-6 Clear Creek',
            dist_m: 98000,
            hours: [
              { h: 6, m_s: 5200, lo_s: 4900, hi_s: 5500, d_m: 12, st: 'OPEN', cl: false, cf: 82, sn: 1, tc: -8, r: 'light snow', past: true },
              { h: 7, m_s: 5300, lo_s: 5000, hi_s: 5600, d_m: 14, st: 'OPEN', cl: false, cf: 82, sn: 1, tc: -8, r: 'light snow', past: false },
            ],
          },
          g_i70_morrison: {
            route: 'I-70 Floyd Hill',
            dist_m: 100000,
            hours: [
              { h: 6, m_s: 5600, lo_s: 5300, hi_s: 6000, d_m: 22, st: 'SLOW', cl: false, cf: 86, sn: 1, tc: -8, r: 'floyd hill', past: true, act_s: 5500, act_st: 'settled', act_cov: 77 },
              { h: 7, m_s: 5700, lo_s: 5400, hi_s: 6100, d_m: 24, st: 'SLOW', cl: false, cf: 86, sn: 1, tc: -8, r: 'floyd hill', past: false },
            ],
          },
        },
        eb: {},
      },
    ],
  });
  const boulderHash = encodeGeohash(40.0, -105.3, 6);
  const vmBoulderObs = buildTripViewModel({ resortFeed: us6VsI70Feed, feeders, geohash: boulderHash, dir: 'wb', dateIso: '2026-12-06' });
  const bFeeders = interpFeeders(feeders, vmBoulderObs.origin.lat, vmBoulderObs.origin.lon);
  const b6 = vmBoulderObs.hourly.find((h) => h.hour === 6);
  const b7 = vmBoulderObs.hourly.find((h) => h.hour === 7);
  const bI70Frac = bFeeders.g_i70_morrison.feederS / 3600;
  assert.equal(b6.routeShort, 'US-6');
  assert.equal(b6.actualGateway, 'g_i70_morrison');
  assert.equal(b6.curveForecastS, bFeeders.g_i70_morrison.feederS + Math.round(5600 + bI70Frac * (5700 - 5600)));
  assert.equal(b6.curveDelayMin, Math.round(22 + bI70Frac * (24 - 22)));
  assert.notEqual(b6.curveForecastS, b6.durationS);
  assert.equal(b7.routeShort, 'US-6');
  assert.equal(b7.curveForecastS, b7.durationS);
  assert.equal(b7.curveDelayMin, 14);

  // All-past Passed view: Free flow dashed line aligns with the plotted radar route (I-70), not faster unmeasured US-6
  const allPastFeed = makeSyntheticResortFeed({
    route_days: [
      {
        date: '2026-12-06',
        day_label: 'Sun Dec 06',
        horizon_days: 0,
        day_kind: 'weekend',
        is_holiday: false,
        wb: {
          g_us6_golden: {
            route: 'US-6 Clear Creek',
            dist_m: 98000,
            hours: [
              { h: 6, m_s: 5200, lo_s: 4900, hi_s: 5500, d_m: 12, st: 'OPEN', cl: false, cf: 82, sn: 1, tc: -8, r: 'light snow', past: true },
              { h: 7, m_s: 5300, lo_s: 5000, hi_s: 5600, d_m: 14, st: 'OPEN', cl: false, cf: 82, sn: 1, tc: -8, r: 'light snow', past: true },
            ],
          },
          g_i70_morrison: {
            route: 'I-70 Floyd Hill',
            dist_m: 100000,
            hours: [
              { h: 6, m_s: 5600, lo_s: 5300, hi_s: 6000, d_m: 10, st: 'OPEN', cl: false, cf: 86, sn: 1, tc: -8, r: 'floyd hill', past: true, act_s: 5200, act_st: 'settled', act_cov: 86 },
              { h: 7, m_s: 5700, lo_s: 5400, hi_s: 6100, d_m: 12, st: 'OPEN', cl: false, cf: 86, sn: 1, tc: -8, r: 'floyd hill', past: true, act_s: 5150, act_st: 'settled', act_cov: 86 },
            ],
          },
        },
        eb: {},
      },
    ],
  });
  const vmAllPast = buildTripViewModel({ resortFeed: allPastFeed, feeders, geohash: boulderHash, dir: 'wb', dateIso: '2026-12-06' });
  const expectedI70FfHuman = formatDurationHuman(bFeeders.g_i70_morrison.feederS + 5600 - 10 * 60);
  const wrongUs6FfHuman = formatDurationHuman(bFeeders.g_us6_golden.feederS + 5200 - 12 * 60);
  assert.notEqual(expectedI70FfHuman, wrongUs6FfHuman);
  const passedSvg = buildWaveCurveSvg({ vm: vmAllPast, activePt: null, isScrubbed: false });
  assert.match(passedSvg.svg, new RegExp(`Free flow ${expectedI70FfHuman}`));
});

test('receipts sheet globs observations within 10m on Today and switches to 5m Scale B histogram at volume', () => {
  const clusters = clusterDotObservations([-12, -6, 4, 21]);
  assert.equal(clusters.length, 3);
  assert.equal(clusters[0].count, 2);
  assert.equal(clusters[1].count, 1);
  assert.equal(clusters[2].count, 1);
  for (let i = 1; i < clusters.length; i += 1) {
    assert.ok(clusters[i].x - clusters[i - 1].x >= clusters[i].r + clusters[i - 1].r);
  }

  const todayPlot = buildReceiptsPlotSvg([-12, -6, 4, 21], 'today');
  assert.equal(todayPlot.mode, 'dots');
  assert.match(todayPlot.svg, />2</);

  const manyErrors = Array.from({ length: 24 }, (_, i) => ((i % 7) - 3) * 5);
  const bins = buildErrorHistogramBins(manyErrors);
  assert.equal(bins.length, 12);
  assert.equal(bins.reduce((s, b) => s + b.count, 0), 24);
  const monthPlot = buildReceiptsPlotSvg(manyErrors, 'month');
  assert.equal(monthPlot.mode, 'histogram');
  assert.match(monthPlot.svg, /<rect /);

  const syntheticReceipts = {
    local_time: '2026-12-06 12:15 MST',
    summary: { model_rev: 'rev2' },
    graded_receipts: [
      { target_date: '2026-12-06', label: 'I-70 WB -> Vail', freeze_tag: 'd0_am', best_window: '6:00 AM - 7:00 AM', predicted_trunk_human: '1h32m', actual_trunk_human: '1h22m', error_min: -10 },
      { target_date: '2026-12-06', label: 'I-70 WB -> Vail', freeze_tag: 'd1_eve', best_window: '6:00 AM - 7:00 AM', predicted_trunk_human: '1h35m', actual_trunk_human: '1h22m', error_min: -13 },
      { target_date: '2026-12-03', label: 'I-70 WB -> Breckenridge', freeze_tag: 'd0_am', best_window: '7:00 AM - 8:00 AM', predicted_trunk_human: '1h35m', actual_trunk_human: '1h30m', error_min: -5 },
      { target_date: '2026-11-20', label: 'Breckenridge -> I-70 EB', freeze_tag: 'd0_am', best_window: '4:00 PM - 5:00 PM', predicted_trunk_human: '1h40m', actual_trunk_human: '1h58m', error_min: 18 },
    ],
    hourly_postmortems: [
      { target_date: '2026-12-06', label: 'I-70 WB -> Breckenridge', hour_label: '9:00 AM', error_min: -140, model_rev: '' },
    ],
    pending_calls: [],
  };
  const vmToday = buildReceiptsViewModel(syntheticReceipts, 'today');
  const vmWeek = buildReceiptsViewModel(syntheticReceipts, 'week');
  const vmMonth = buildReceiptsViewModel(syntheticReceipts, 'month');
  assert.equal(vmToday.count, 1);
  assert.equal(vmWeek.count, 2);
  assert.equal(vmMonth.count, 3);
  assert.equal(vmMonth.within15Count, 2);
});

test('3-state reliability meter, honest coverage, and stale-feed guard avoid fake precision', () => {
  // Upcoming hours: explicit rel and numeric cf fallback map to 3 crisp states with zero % confidence
  const highM = buildReliabilityMeter({ confidencePct: 93 }, { past: false, rel: 'high', confidence: 93 });
  assert.equal(highM.text, 'High reliability');
  assert.equal(highM.barClass, '');
  assert.doesNotMatch(highM.text, /%/);

  const modM = buildReliabilityMeter({ confidencePct: 55 }, { past: false, rel: 'moderate', confidence: 55 });
  assert.equal(modM.text, 'Moderate reliability');
  assert.equal(modM.barClass, 'ds-hairline--mid');

  const lowM = buildReliabilityMeter({ confidencePct: 30 }, { past: false, confidence: 30 });
  assert.equal(lowM.text, 'Low reliability');
  assert.equal(lowM.barClass, 'ds-hairline--low');

  // Past observed: Breck 77% measured must set bar.value = 77 (NEVER 100% Observed!)
  const breckObs = buildReliabilityMeter(
    { pastWindow: false, hourly: [] },
    { past: true, actualS: 5400, actualCovPct: 77, actualState: 'settled' },
  );
  assert.equal(breckObs.value, 77);
  assert.equal(breckObs.text, 'Measured 77% of route');
  assert.equal(breckObs.barClass, 'ds-hairline--mid');

  const inflightObs = buildReliabilityMeter(
    { pastWindow: false, hourly: [] },
    { past: true, actualS: 6000, actualCovPct: 82, actualState: 'inflight' },
  );
  assert.equal(inflightObs.value, 82);
  assert.equal(inflightObs.text, 'Measured 82% · en route');
  assert.equal(inflightObs.barClass, '');

  // Past unmeasured corridor (Eldora/WP): bar.value = 0, muted gray class, honest text
  const unmeasuredPast = buildReliabilityMeter(
    { pastWindow: true, hasObservedActuals: false, hourly: [{ past: true, actualS: null, actualClosed: false }] },
    null,
  );
  assert.equal(unmeasuredPast.value, 0);
  assert.equal(unmeasuredPast.barClass, 'ds-conf-bar--muted');
  assert.equal(unmeasuredPast.text, 'Window passed · unmeasured');

  const unmeasuredHour = buildReliabilityMeter(
    { pastWindow: false, hasObservedActuals: false, hourly: [] },
    { past: true, actualS: null, actualClosed: false },
  );
  assert.equal(unmeasuredHour.value, 0);
  assert.equal(unmeasuredHour.barClass, 'ds-conf-bar--muted');
  assert.equal(unmeasuredHour.text, 'Window passed · unmeasured');

  // Stale-feed guard: > 20 min (1200s) triggers amber stale state; <= 20 min stays normal clock
  const baseUtc = '2026-12-06T20:00:00Z';
  const fresh15m = resolveFeedFreshness({
    generatedAtUtc: baseUtc,
    localTime: '2026-12-06 13:00 MST',
    nowMs: Date.parse(baseUtc) + 15 * 60 * 1000,
  });
  assert.equal(fresh15m.isStale, false);
  assert.equal(fresh15m.text, '1:00 PM');

  const stale35m = resolveFeedFreshness({
    generatedAtUtc: baseUtc,
    localTime: '2026-12-06 13:00 MST',
    nowMs: Date.parse(baseUtc) + 35 * 60 * 1000,
  });
  assert.equal(stale35m.isStale, true);
  assert.equal(stale35m.text, 'Updated 35m ago');

  const stale2h = resolveFeedFreshness({
    generatedAtUtc: baseUtc,
    localTime: '2026-12-06 13:00 MST',
    nowMs: Date.parse(baseUtc) + 2 * 3600 * 1000,
  });
  assert.equal(stale2h.isStale, true);
  assert.equal(stale2h.text, 'Updated 2h ago');
});

test('asymmetric uncertainty bands clamp at free-flow, skew by slope, format clean human bounds, and render Take 1+2 SVG', () => {
  const feeders = makeSyntheticFeeders();
  const denverHash = encodeGeohash(40.0, -104.8, 6);

  // Free-flow floor invariant: delayMin === 0 -> zero downside uncertainty, upside-only bound
  const ffBands = computeAsymmetricUncertaintyBands(
    [
      { hour: 5, durationS: 6900, delayMin: 0, loS: 6400, hiS: 7440, rel: 'low', confidence: 40, past: false, closed: false },
      { hour: 6, durationS: 6900, delayMin: 0, loS: 6400, hiS: 7440, rel: 'low', confidence: 40, past: false, closed: false },
    ],
    { confidencePct: 40, dataQuality: 'low_unmeasured', horizonDays: 3 },
  );
  assert.equal(ffBands[0].s2LoS, 6900);
  assert.equal(ffBands[0].dnBoundMin, 0);
  assert.ok(ffBands[0].upBoundMin >= 15);
  assert.match(formatHeroBounds(ffBands[0]), /^\+\d+m$/);
  assert.doesNotMatch(formatHeroDuration(ffBands[0]), /stddev|sigma|~/i);

  // Slope asymmetry: rising congestion skews upside wider; clearing ramp skews downside wider
  const rampBands = computeAsymmetricUncertaintyBands(
    [
      { hour: 5, durationS: 5400, delayMin: 15, loS: 5040, hiS: 5760, rel: 'moderate', confidence: 58, past: false, closed: false },
      { hour: 6, durationS: 6600, delayMin: 35, loS: 6120, hiS: 7080, rel: 'moderate', confidence: 58, past: false, closed: false },
      { hour: 7, durationS: 7800, delayMin: 55, loS: 7320, hiS: 8280, rel: 'moderate', confidence: 58, past: false, closed: false },
      { hour: 8, durationS: 6600, delayMin: 35, loS: 6120, hiS: 7080, rel: 'moderate', confidence: 58, past: false, closed: false },
      { hour: 9, durationS: 5400, delayMin: 15, loS: 5040, hiS: 5760, rel: 'moderate', confidence: 58, past: false, closed: false },
    ],
    { confidencePct: 58, dataQuality: 'high', horizonDays: 1 },
  );
  const risingPt = rampBands[1];
  const clearingPt = rampBands[3];
  assert.ok(risingPt.upBoundMin > risingPt.dnBoundMin, 'rising ramp must skew upward');
  assert.ok(clearingPt.dnBoundMin > risingPt.dnBoundMin, 'clearing ramp must widen downward bound');
  assert.ok(clearingPt.upBoundMin < risingPt.upBoundMin, 'clearing ramp must tighten upward bound');
  assert.match(formatHeroBounds(risingPt), /^\+\d+m \/ -\d+m$/);

  // Tight calm forecast (< 5m bounds) omits noisy +/- text in hero
  const tightCalm = formatHeroBounds({ durationS: 5400, upBoundMin: 3, dnBoundMin: 1, past: false, closed: false });
  assert.equal(tightCalm, '');

  // Wide server P90 tail on Day-6 low reliability must NOT be double-multiplied to +4h+
  const wideServerTail = computeAsymmetricUncertaintyBands(
    [
      { hour: 5, durationS: 7620, delayMin: 11, loS: 7140, hiS: 13540, rel: 'low', confidence: 65, past: false, closed: false },
      { hour: 6, durationS: 7860, delayMin: 16, loS: 7340, hiS: 13780, rel: 'low', confidence: 65, past: false, closed: false },
      { hour: 7, durationS: 8040, delayMin: 18, loS: 7460, hiS: 13960, rel: 'low', confidence: 65, past: false, closed: false },
    ],
    { confidencePct: 65, dataQuality: 'high', horizonDays: 6 },
  );
  assert.ok(wideServerTail[1].upBoundMin <= 120, `server P90 tail must stay <= 2h, got +${wideServerTail[1].upBoundMin}m`);
  assert.ok(wideServerTail[1].upBoundMin >= 95, `server P90 tail must preserve >= 95m signal, got +${wideServerTail[1].upBoundMin}m`);
  assert.doesNotMatch(formatHeroBounds(wideServerTail[1]), /\+[34]h/);

  // Storm vs calm reliability scaling & Take 1+2 SVG output (ribbon + scrub calliper + no dsFill)
  const stormFeed = makeSyntheticResortFeed({
    route_days: [
      {
        date: '2026-12-07',
        day_label: 'Mon Dec 07',
        horizon_days: 1,
        day_kind: 'weekday',
        is_holiday: false,
        wb: {
          g_i70_morrison: {
            route: 'I-70 Floyd Hill',
            dist_m: 100000,
            hours: [
              { h: 6, m_s: 6900, lo_s: 6600, hi_s: 8400, d_m: 35, st: 'CONGESTED', cl: false, cf: 55, rel: 'moderate', sn: 6.0, tc: -12.0, r: 'heavy snow', past: false },
              { h: 7, m_s: 7200, lo_s: 6600, hi_s: 8700, d_m: 40, st: 'CONGESTED', cl: false, cf: 50, rel: 'low', sn: 7.0, tc: -12.0, r: 'heavy snow', past: false },
              { h: 8, m_s: 5400, lo_s: 5100, hi_s: 5700, d_m: 10, st: 'OPEN', cl: false, cf: 78, rel: 'high', sn: 1.0, tc: -10.0, r: 'clearing', past: false },
            ],
          },
        },
        eb: {},
      },
    ],
  });
  const vmStorm = buildTripViewModel({ resortFeed: stormFeed, feeders, geohash: denverHash, dir: 'wb', dateIso: '2026-12-07' });
  const stormPt = vmStorm.hourly[0];
  const lowRelPeak = vmStorm.hourly[1];
  const calmPt = vmStorm.hourly[2];
  assert.equal(isVolatileRange(stormPt), true);
  assert.equal(isVolatileRange(calmPt), false);
  assert.ok(lowRelPeak.upBoundMin > calmPt.upBoundMin, 'low reliability storm peak must have wider envelope than calm high-reliability hour');
  assert.match(formatHeroDuration(stormPt), /^\d+h\d{2}m \+\d+m(?: \/ -\d+m)?$/);
  const stormSvg = buildWaveCurveSvg({ vm: vmStorm, activePt: stormPt, isScrubbed: false });
  assert.match(stormSvg.svg, /class="ds-uncertainty-ribbon"/);
  assert.match(stormSvg.svg, /class="ds-scrub-calliper"/);
  assert.match(stormSvg.svg, /gradientUnits="userSpaceOnUse"/);
  assert.match(stormSvg.svg, /filterUnits="userSpaceOnUse"/);
  assert.doesNotMatch(stormSvg.svg, /id="dsFill"/);

  // Separate bottom reliability progress bar is removed from index.html
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.equal(htmlSrc.includes('ds-conf-bar'), false);
  assert.equal(htmlSrc.includes('ds-conf-text'), false);
  assert.match(htmlSrc, /id="ds-meta-section"/);
});

test('unified client/server verdicts emit LEAVE_NOW, WAIT, EXPECT_DELAYS (>=30m), and aligned out-of-grid feeder', () => {
  const feeders = makeSyntheticFeeders();
  const denverHash = encodeGeohash(40.0, -104.8, 6);

  // Today at 6 AM: 6 AM is best (delay 10m < 30m) -> LEAVE_NOW
  const leaveNowFeed = makeSyntheticResortFeed({
    route_days: [
      {
        date: '2026-12-06',
        day_label: 'Sun Dec 06',
        horizon_days: 0,
        day_kind: 'weekend',
        is_holiday: false,
        wb: {
          g_i70_morrison: {
            route: 'I-70 Floyd Hill',
            dist_m: 100000,
            hours: [
              { h: 5, m_s: 4800, lo_s: 4500, hi_s: 5100, d_m: 5, st: 'OPEN', cl: false, cf: 85, sn: 0, tc: -8, r: 'clear', past: true },
              { h: 6, m_s: 5100, lo_s: 4800, hi_s: 5400, d_m: 10, st: 'OPEN', cl: false, cf: 85, sn: 0, tc: -8, r: 'clear', past: false },
              { h: 7, m_s: 6900, lo_s: 6500, hi_s: 7300, d_m: 38, st: 'CONGESTED', cl: false, cf: 85, sn: 0, tc: -7, r: 'peak', past: false },
            ],
          },
        },
        eb: {},
      },
    ],
  });
  leaveNowFeed.local_time = '2026-12-06 06:15 MST';
  const vmLeaveNow = buildTripViewModel({ resortFeed: leaveNowFeed, feeders, geohash: denverHash, dir: 'wb', dateIso: '2026-12-06' });
  assert.equal(vmLeaveNow.bestHour, 6);
  assert.equal(vmLeaveNow.verdict, 'LEAVE_NOW');

  // Today at 6 AM: 6 AM has 40m delay while 7 AM clears to 10m delay (diff 30m >= 15m) -> WAIT
  const waitFeed = makeSyntheticResortFeed({
    route_days: [
      {
        date: '2026-12-06',
        day_label: 'Sun Dec 06',
        horizon_days: 0,
        day_kind: 'weekend',
        is_holiday: false,
        wb: {
          g_i70_morrison: {
            route: 'I-70 Floyd Hill',
            dist_m: 100000,
            hours: [
              { h: 6, m_s: 7200, lo_s: 6900, hi_s: 7600, d_m: 40, st: 'CONGESTED', cl: false, cf: 80, sn: 2, tc: -9, r: 'peak', past: false },
              { h: 7, m_s: 5100, lo_s: 4800, hi_s: 5400, d_m: 10, st: 'OPEN', cl: false, cf: 85, sn: 0, tc: -8, r: 'clear', past: false },
            ],
          },
        },
        eb: {},
      },
    ],
  });
  waitFeed.local_time = '2026-12-06 06:10 MST';
  const vmWait = buildTripViewModel({ resortFeed: waitFeed, feeders, geohash: denverHash, dir: 'wb', dateIso: '2026-12-06' });
  assert.equal(vmWait.bestHour, 7);
  assert.equal(vmWait.verdict, 'WAIT');

  // Tomorrow with 28m delay (< 30m) is GO; with 30m delay (>= 30m) is EXPECT_DELAYS
  const delay28Feed = makeSyntheticResortFeed({
    route_days: [
      {
        date: '2026-12-07',
        day_label: 'Mon Dec 07',
        horizon_days: 1,
        day_kind: 'weekday',
        is_holiday: false,
        wb: {
          g_i70_morrison: {
            route: 'I-70 Floyd Hill',
            dist_m: 100000,
            hours: [{ h: 7, m_s: 6400, lo_s: 6100, hi_s: 6800, d_m: 28, st: 'SLOW', cl: false, cf: 80, sn: 1, tc: -8, r: 'snow', past: false }],
          },
        },
        eb: {},
      },
    ],
  });
  assert.equal(
    buildTripViewModel({ resortFeed: delay28Feed, feeders, geohash: denverHash, dir: 'wb', dateIso: '2026-12-07' }).verdict,
    'GO',
  );
  delay28Feed.route_days[0].wb.g_i70_morrison.hours[0].d_m = 30;
  assert.equal(
    buildTripViewModel({ resortFeed: delay28Feed, feeders, geohash: denverHash, dir: 'wb', dateIso: '2026-12-07' }).verdict,
    'EXPECT_DELAYS',
  );

  // Out-of-grid feeder uses 20.1168 m/s (45 mph) and 1.28 circuity
  const edge = interpFeeders(feeders, 40.0, -104.8);
  const outside = interpFeeders(feeders, 40.5, -104.8);
  const outKm = haversineKm(40.5, -104.8, 40.0, -104.8);
  const expectedExtraS = Math.round((outKm * 1.28 * 1000) / 20.1168);
  assert.equal(outside.g_i70_morrison.feederS - edge.g_i70_morrison.feederS, expectedExtraS);
});

test('plain-English Why sheet renders road conditions, Attributed minutes, and past-hour miss explanation', () => {
  // Road condition pill formatting ignores dry/unknown and humanizes snow/ice
  assert.equal(formatRoadCondition('dry'), null);
  assert.equal(formatRoadCondition('unknown'), null);
  assert.deepEqual(formatRoadCondition('snow_packed'), { text: 'Snow packed', tone: 'warn' });
  assert.deepEqual(formatRoadCondition('Icy Spots'), { text: 'Icy spots', tone: 'warn' });
  assert.deepEqual(formatRoadCondition('slushy'), { text: 'Slushy', tone: 'warn' });

  const condPills = extractRoadPills(
    {
      date: { key: 'today', date: '2026-12-06' },
      resort: { slug: 'breck', corridorId: 'I-70' },
      liveCorridor: { road_condition: 'snow_packed', incidents: [] },
      activeAlerts: [],
    },
    { hour: 7, closed: false, candidates: [], tempC: -7, snowMmH: 0 },
  );
  assert.ok(condPills.some((p) => p.text === 'Snow packed'));

  // Attributed minutes: rounded to 5m, max 3 lines, explains Tomorrow 6 AM vs 5 AM
  const attrLines = buildAttributionLines({ attr: { t: 18, w: 14, l: 11 } });
  assert.deepEqual(
    attrLines.map((a) => a.text),
    ['Typical traffic ~+20m', 'Weather ~+15m', 'Live slowdown ~+10m'],
  );
  assert.deepEqual(buildAttributionLines({ attr: { t: 2, w: 0, l: 0 } }), []);

  // Past-hour miss explanation triggers >= 900s (15m) and stays silent < 900s
  const bigMiss = buildPastMissExplanation(
    {},
    {
      past: true,
      actualS: 5100,
      curveForecastS: 7200,
      actualHuman: '1h25m',
      actualForecastS: 7200,
      actualForecastHuman: '2h00m',
      actualState: 'settled',
      actualMeanMph: 52,
      reason: 'peak surge',
    },
  );
  assert.match(bigMiss, /-35m faster than forecast/);
  assert.match(bigMiss, /52 mph observed/);
  assert.equal(
    buildPastMissExplanation({}, { past: true, actualS: 5100, curveForecastS: 5700, actualState: 'settled' }),
    null,
  );

  // Full renderWhySheetContent on Tomorrow renders the subtle stacked divider bar without jargon or API links
  const mockBody = { innerHTML: '', querySelector: () => null };
  const mockTitle = { textContent: '' };
  const mockSub = { textContent: '' };
  renderWhySheetContent({
    titleEl: mockTitle,
    subEl: mockSub,
    bodyEl: mockBody,
    vm: {
      dir: 'wb',
      origin: { displayLabel: 'Denver', geohash: '9xj64f' },
      resort: { slug: 'breck', short: 'Breck', corridorId: 'I-70', caveat: '' },
      date: { key: 'tomorrow', date: '2026-12-07', shortLabel: 'Tomorrow', dayKind: 'weekday' },
      activeAlerts: [],
      liveCorridor: null,
      liveRoutes: null,
      bestHour: 6,
      strategyOptions: [],
      hourly: [],
    },
    activePt: {
      hour: 6,
      label: '6:00 AM',
      durationS: 7200,
      durationHuman: '2h00m',
      delayMin: 35,
      past: false,
      closed: false,
      tempC: -10,
      snowMmH: 3.0,
      attr: { t: 21, w: 14, l: 0 },
      candidates: [
        { route: 'US-6 Clear Creek', totalS: 5880, durationHuman: '1h38m', deltaMin: 0, closed: false },
        { route: 'US-285 Hoosier', totalS: 7860, durationHuman: '2h11m', deltaMin: 33, closed: false },
      ],
    },
  });
  assert.equal(mockSub.textContent, 'Tomorrow · 2h00m (35m slower than clear roads)');
  assert.match(mockBody.innerHTML, />Drive Breakdown</);
  assert.match(mockBody.innerHTML, /ds-tick-bar/);
  assert.match(mockBody.innerHTML, /ds-tick-mark/);
  assert.match(mockBody.innerHTML, /Clear road<\/span><span class="ds-bd-val">1h25m</);
  assert.match(mockBody.innerHTML, /Typical traffic<\/span><span class="ds-bd-val">\+21m</);
  assert.match(mockBody.innerHTML, /Snow \(0\.1 in\/hr\) · 14°F<\/span><span class="ds-bd-val">\+14m</);
  assert.match(mockBody.innerHTML, /2h11m <span class="ds-route-delta">\(\+33m\)<\/span>/);
  assert.doesNotMatch(mockBody.innerHTML, /~\+|Zone 9xj|free-flow|Attributed|Road Rules &amp; Weather|ds-bar-track|resort\.json|feeders\.json|llms\.txt|Code 15|\bCMV\b|\u2014/);

  // Reconciled stacked breakdown on Saturday sums exactly to totalMin and labels weekend + light snow
  const satBreakdown = buildTimeBreakdown(
    { durationS: 5880, durationHuman: '1h38m', delayMin: 18, tempC: -15.0, snowMmH: 1.3, attr: { t: 10, w: 5, l: 0 } },
    { date: { key: 'outlook', date: '2026-12-12', shortLabel: 'Sat Dec 12', dayKind: 'weekend' } },
  );
  assert.equal(satBreakdown.segments.reduce((s, x) => s + x.minutes, 0), satBreakdown.totalMin);
  assert.deepEqual(
    satBreakdown.segments.map((s) => s.label),
    ['Clear road 1h20m', 'Weekend traffic +12m', 'Light snow · 5°F +6m'],
  );

  // Friday dayKind labels traffic explicitly as Friday traffic
  const friBreakdown = buildTimeBreakdown(
    { durationS: 5400, durationHuman: '1h30m', delayMin: 10, tempC: -4.0, snowMmH: 0, attr: { t: 10, w: 0, l: 0 } },
    { date: { key: 'outlook', date: '2026-12-11', shortLabel: 'Fri Dec 11', dayKind: 'friday' } },
  );
  assert.deepEqual(
    friBreakdown.segments.map((s) => s.label),
    ['Clear road · 25°F 1h20m', 'Friday traffic +10m'],
  );

  // Sensible jump suppresses 4h wait to save 13m, allows 20m+ savings
  const satBody = { innerHTML: '', querySelector: () => null };
  const satHourly = [
    { hour: 7, label: '7:00 AM', durationS: 5880, durationHuman: '1h38m', delayMin: 18, past: false, closed: false, tempC: -15, snowMmH: 1.3, attr: { t: 10, w: 5, l: 0 }, candidates: [] },
    { hour: 11, label: '11:00 AM', durationS: 5100, durationHuman: '1h25m', delayMin: 5, past: false, closed: false, tempC: -13, snowMmH: 0.4, attr: { t: 0, w: 0, l: 0 }, candidates: [] },
  ];
  renderWhySheetContent({
    titleEl: mockTitle,
    subEl: mockSub,
    bodyEl: satBody,
    vm: {
      dir: 'wb',
      origin: { displayLabel: 'Golden', geohash: '9xj4jt' },
      resort: { slug: 'breck', short: 'Breck', corridorId: 'I-70', caveat: '' },
      date: { key: 'outlook', date: '2026-12-12', shortLabel: 'Sat Dec 12', dayKind: 'weekend' },
      activeAlerts: [],
      liveCorridor: null,
      liveRoutes: null,
      bestHour: 7,
      strategyOptions: [{ key: 'relaxed_morning', hour: 11 }],
      hourly: satHourly,
    },
    activePt: satHourly[0],
  });
  assert.doesNotMatch(satBody.innerHTML, /Wait until 11:00 AM/);

  // Live ribbon outlines traction control spans accurately and folds icy surface inline on the ribbon key
  const liveTractionWb = {
    status: 'SLOW',
    has_closure: false,
    coverage_pct: 98,
    freshness_s: 60,
    blocked_stretches: [{ mp_from: 250, mp_to: 252 }],
    worst_stretches: [
      { status: 'FLOWING', mp_from: 252, mp_to: 259, mean_speed_mph: 55, min_speed_mph: 50, provenance: 'MEASURED' },
      { status: 'SLOW', mp_from: 241, mp_to: 250, mean_speed_mph: 29, min_speed_mph: 22, provenance: 'MEASURED' },
      { status: 'FLOWING', mp_from: 205, mp_to: 241, mean_speed_mph: 58, min_speed_mph: 52, provenance: 'MEASURED' },
    ],
    incidents: [{ type: 'Traction Law Code 15', is_closure: false, mp: 214, end_mp: 244 }],
    road_condition: 'icy',
  };
  const liveSeg = buildCorridorSegments(liveTractionWb, { slug: 'breck', short: 'Breck', corridorId: 'I-70' }, 'wb');
  assert.equal(liveSeg.tractionOverlays.length, 1);
  assert.equal(liveSeg.tractionOverlays[0].mpLo, 214);
  assert.equal(liveSeg.tractionOverlays[0].mpHi, 244);
  assert.equal(liveSeg.tractionLabel, 'AWD / winter tires · MP 214-244');
  assert.equal(liveSeg.midLabel, 'Idaho Springs');
  assert.ok(Math.abs(liveSeg.midPct - 35.2) < 0.2, `Idaho Springs MP 240 must align at 35.2%, got ${liveSeg.midPct}`);

  const liveBody = { innerHTML: '', querySelector: () => null };
  renderWhySheetContent({
    titleEl: mockTitle,
    subEl: mockSub,
    bodyEl: liveBody,
    vm: {
      dir: 'wb',
      origin: { displayLabel: 'Golden', geohash: '9xj4jt' },
      resort: { slug: 'breck', short: 'Breck', corridorId: 'I-70', caveat: '' },
      date: { key: 'today', date: '2026-12-06', shortLabel: 'Today', dayKind: 'weekend' },
      activeAlerts: [],
      liveCorridor: liveTractionWb,
      liveRoutes: null,
      bestHour: 7,
      strategyOptions: [],
      hourly: [],
    },
    activePt: satHourly[0],
  });
  assert.match(liveBody.innerHTML, /ds-ribbon-traction/);
  assert.match(liveBody.innerHTML, /AWD \/ winter tires · MP 214-244/);
  assert.match(liveBody.innerHTML, /ds-ribbon-key__warn">Icy</);
  assert.doesNotMatch(liveBody.innerHTML, /ds-pills|AWD\/4WD or winter tires required/);
  assert.equal(mockSub.textContent, 'Today · 1h38m (18m slower than normal traffic)');
  assert.match(liveBody.innerHTML, /Base drive<\/span><span class="ds-bd-val">1h20m</);

  const icyCalmSub = { textContent: '' };
  const icyCalmBody = { innerHTML: '', querySelector: () => null };
  renderWhySheetContent({
    titleEl: mockTitle,
    subEl: icyCalmSub,
    bodyEl: icyCalmBody,
    vm: {
      dir: 'wb',
      origin: { displayLabel: 'Boulder', geohash: '9xj5s2' },
      resort: { slug: 'breck', short: 'Breck', corridorId: 'I-70', caveat: '' },
      date: { key: 'today', date: '2026-12-07', shortLabel: 'Today', dayKind: 'weekday' },
      activeAlerts: [],
      liveCorridor: liveTractionWb,
      liveRoutes: null,
      bestHour: 8,
      strategyOptions: [],
      hourly: [],
    },
    activePt: { hour: 8, label: '8:00 AM', durationS: 7140, durationHuman: '1h59m', delayMin: 0, past: false, closed: false, tempC: -20, snowMmH: 0, attr: { t: 0, w: 0, l: 0 }, candidates: [] },
  });
  assert.equal(icyCalmSub.textContent, 'Today · 1h59m · Normal traffic');
  assert.match(icyCalmBody.innerHTML, /Base drive · -4°F/);
  assert.doesNotMatch(icyCalmBody.innerHTML, /Clear road/);
  // Geographic mid-label renders on its own dedicated .ds-ribbon-geo row below .ds-ribbon-wrap,
  // never overlaid inside .ds-ribbon-ends where it can collide with endpoint labels.
  assert.match(
    liveBody.innerHTML,
    /<div class="ds-ribbon-ends"><span>C-470 \(MP 259\)<\/span><span>Silverthorne \(MP 205\)<\/span><\/div>/,
  );
  assert.match(
    liveBody.innerHTML,
    /<div class="ds-ribbon-geo"><span class="ds-ribbon-mid-tick" style="left:35\.2%"[^>]*><\/span><span class="ds-ribbon-geo-sp" style="flex-grow:35\.2"[^>]*><\/span><span class="ds-ribbon-mid">Idaho Springs<\/span><span class="ds-ribbon-geo-sp" style="flex-grow:64\.8"[^>]*><\/span><\/div>/,
  );

  // Regression: Vail via US-6 Clear Creek has midPct=15.0% WB (85.0% EB); US-6 Jct (MP 244) must
  // sit on its own .ds-ribbon-geo row so it can never collide with Golden (US-6) at any viewport width.
  const vailLiveWb = {
    status: 'SLOW',
    has_closure: false,
    coverage_pct: 98,
    freshness_s: 120,
    blocked_stretches: [],
    worst_stretches: [
      { status: 'FLOWING', mp_from: 176, mp_to: 212, mean_speed_mph: 58, min_speed_mph: 50, provenance: 'MEASURED' },
      { status: 'SLOW', mp_from: 212, mp_to: 215, mean_speed_mph: 31, min_speed_mph: 29, provenance: 'MEASURED' },
      { status: 'FLOWING', mp_from: 215, mp_to: 241, mean_speed_mph: 57, min_speed_mph: 52, provenance: 'MEASURED' },
      { status: 'SLOW', mp_from: 241, mp_to: 244, mean_speed_mph: 35, min_speed_mph: 35, provenance: 'MEASURED' },
    ],
    incidents: [{ type: 'Traction Law Code 15', is_closure: false, mp: 241, end_mp: null }],
    road_condition: 'icy',
  };
  const vailRoutes = {
    g_us6_golden: {
      corridor_id: 'US-6',
      label: 'US-6 Clear Creek',
      status: 'FLOWING',
      has_closure: false,
      measured: true,
      mean_mph: 50,
      min_mph: 48,
      freshness_s: 180,
      stations: [
        { label: 'Tunnel 1', mp: 266, mph: 50, ff_mph: 45, status: 'FLOWING' },
        { label: 'Tunnel 5', mp: 261, mph: 48, ff_mph: 45, status: 'FLOWING' },
      ],
      incidents: [],
    },
  };
  for (const [dir, expectedLeft, expectedRight, expectedPct, expectedRem] of [
    ['wb', 'Golden (US-6)', 'Vail (MP 176)', '15.0', '85.0'],
    ['eb', 'Vail (MP 176)', 'Golden (US-6)', '85.0', '15.0'],
  ]) {
    const vailBody = { innerHTML: '', querySelector: () => null };
    renderWhySheetContent({
      titleEl: mockTitle,
      subEl: mockSub,
      bodyEl: vailBody,
      vm: {
        dir,
        origin: { displayLabel: 'Monument', geohash: '9wvqms' },
        resort: { slug: 'vail', short: 'Vail', corridorId: 'I-70', caveat: '' },
        date: { key: 'today', date: '2026-12-07', shortLabel: 'Today', dayKind: 'weekday' },
        activeAlerts: [],
        liveCorridor: vailLiveWb,
        liveRoutes: vailRoutes,
        bestHour: 5,
        strategyOptions: [],
        hourly: [],
      },
      activePt: { ...satHourly[0], gateway: 'g_us6_golden', route: 'US-6 Clear Creek', routeShort: 'US-6' },
    });
    assert.ok(
      vailBody.innerHTML.includes(`<div class="ds-ribbon-ends"><span>${expectedLeft}</span><span>${expectedRight}</span></div>`),
      `Vail ${dir} endpoint header must contain only endpoints with zero mid-label collision`,
    );
    assert.ok(
      vailBody.innerHTML.includes(
        `<div class="ds-ribbon-geo"><span class="ds-ribbon-mid-tick" style="left:${expectedPct}%" aria-hidden="true"></span>` +
          `<span class="ds-ribbon-geo-sp" style="flex-grow:${expectedPct}" aria-hidden="true"></span>` +
          `<span class="ds-ribbon-mid">US-6 Jct (MP 244)</span>` +
          `<span class="ds-ribbon-geo-sp" style="flex-grow:${expectedRem}" aria-hidden="true"></span></div>`,
      ),
      `Vail ${dir} must place US-6 Jct (MP 244) on dedicated .ds-ribbon-geo track at ${expectedPct}%`,
    );
    assert.ok(
      vailBody.innerHTML.indexOf('ds-ribbon-wrap') < vailBody.innerHTML.indexOf('ds-ribbon-geo'),
      `Vail ${dir} .ds-ribbon-geo must follow .ds-ribbon-wrap`,
    );
  }
  const appCss = fs.readFileSync(path.join(ROOT, 'styles', 'app.css'), 'utf8');
  const midCssBlock = appCss.match(/\.ds-ribbon-mid\s*\{[^}]*\}/)?.[0] || '';
  assert.doesNotMatch(midCssBlock, /position:\s*absolute/, '.ds-ribbon-mid must stay in flex flow, never position:absolute');

  // Point-only traction incident renders compact marker without fabricating a corridor-wide span
  const pointSeg = buildCorridorSegments(
    { ...liveTractionWb, incidents: [{ type: 'Traction Law Code 15', is_closure: false, mp: 241, end_mp: null }] },
    { slug: 'breck', short: 'Breck', corridorId: 'I-70' },
    'wb',
  );
  assert.equal(pointSeg.tractionOverlays.length, 1);
  assert.equal(pointSeg.tractionOverlays[0].isPoint, true);
  assert.equal(pointSeg.tractionLabel, 'AWD / winter tires · near MP 241');
});

test('consumer Receipts supplements show horizon split, quiet closure notice, and daily summaries without ML jargon', () => {
  const richReceipts = {
    graded_receipts: [
      { target_date: '2026-12-06', label: 'I-70 WB -> Breck', freeze_tag: 'd1_eve', error_min: -12 },
      { target_date: '2026-12-06', label: 'I-70 WB -> Breck', freeze_tag: 'd0_am', error_min: -6 },
    ],
    closure_scorecard: { quarantined_closure_slots: 2, closure_hits: 2 },
    daily_summaries: [
      { date: '2026-12-06', label: 'Sun Dec 06 · Breck', predicted_human: '1h02m', actual_human: '1h11m', error_min: 9 },
    ],
  };
  const supp = buildReceiptsSupplements(richReceipts);
  assert.equal(supp.horizons.length, 2);
  assert.equal(supp.horizons[0].label, 'Night-before');
  assert.equal(supp.horizons[1].label, 'Morning-of');
  assert.match(supp.closureNotice, /Closures graded separately: caught 2 of 2 highway closure windows/);
  assert.equal(supp.dailySummaries[0].sentence, 'Called 1h02m, drove 1h11m (+9m)');

  const { horizonHtml, closureHtml, dailyHtml } = renderReceiptsSupplementsHtml(richReceipts);
  const combined = `${horizonHtml}${closureHtml}${dailyHtml}`;
  assert.match(combined, /Night-before/);
  assert.match(combined, /Morning-of/);
  assert.match(combined, /Closures graded separately/);
  assert.match(combined, /Called 1h02m, drove 1h11m \(\+9m\)/);
  assert.doesNotMatch(combined, /Loop 1|Loop 2|Bayesian|cal_rev|overlap|\u2014/i);
});

test('public repository files contain zero em-dashes, PII, or banned vendor/ML/CDOT jargon', () => {
  const files = [
    'index.html',
    'about.html',
    'agents.html',
    'SKILL.md',
    'llms.txt',
    'README.md',
    'robots.txt',
    'sitemap.xml',
    '404.html',
    'manifest.webmanifest',
    'sw.js',
    'styles/app.css',
    'js/analytics.js',
    'js/geohash.js',
    'js/uncertainty.js',
    'js/view_model.js',
    'js/curve.js',
    'js/places_search.js',
    'js/sheets/corridor_ribbon.js',
    'js/sheets/receipts.js',
    'js/sheets/receipts_data.js',
    'js/why_sheet.js',
    'js/app.js',
    'mcp/tools.mjs',
    'mcp/server.mjs',
    'mcp/package.json',
    'package.json',
    'server.json',
    'SECURITY.md',
    '.well-known/security.txt',
    '.well-known/mcp/server-card.json',
    '.well-known/mcp.json',
    '.well-known/ai-catalog.json',
    '.well-known/agent-card.json',
  ];
  const banned = [
    /\u2014/,
    /&mdash;/i,
    /\bpoplar\b/i,
    /thomasset/i,
    /open-meteo/i,
    /cotrip\.org/i,
    /\bRWIS\b/,
    /photon\.komoot\.io/i,
    /honest disclosure/i,
    /Search exact street via OpenStreetMap/i,
    /TOMTOM_API_KEY|HERE_API_KEY/i,
  ];
  for (const rel of files) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const rx of banned) {
      assert.equal(rx.test(text), false, `Forbidden pattern ${rx} matched in ${rel}`);
    }
  }

  // Consumer UI files must additionally contain zero ML jargon, CDOT codes, or commercial vendor names
  const consumerFiles = [
    'index.html',
    'about.html',
    'styles/app.css',
    'js/app.js',
    'js/core/region.js',
    'js/uncertainty.js',
    'js/view_model.js',
    'js/curve.js',
    'js/why_sheet.js',
    'js/sheets/receipts.js',
    'js/sheets/receipts_data.js',
  ];
  const consumerBanned = [
    /Loop 1/i,
    /Loop 2/i,
    /Bayesian/i,
    /Code 15/i,
    /\bCMV\b/,
    /TomTom/i,
    /\bHERE\b/,
    /100% · Observed/,
    /% confidence/,
    /\bstddev\b/i,
    /\bsigma\b/i,
    /no analytics scripts/i,
    /live highway flow feeds/i,
  ];
  for (const rel of consumerFiles) {
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const rx of consumerBanned) {
      assert.equal(rx.test(text), false, `Consumer jargon pattern ${rx} matched in ${rel}`);
    }
  }

  // Hero in app.js/index.html/app.css must not repeat numeric confidence dot or re-introduce the "Best" or "Tomorrow" pills
  const appSrc = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');
  assert.equal(appSrc.includes('ds-conf-dot'), false);
  assert.equal(appSrc.includes("dataset.action = 'best'"), false);
  assert.equal(appSrc.includes("textContent = 'Best'"), false);
  assert.equal(appSrc.includes('ds-reset-best'), false);
  assert.equal(appSrc.includes("dataset.action = 'tomorrow'"), false);
  const indexSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.equal(indexSrc.includes('ds-reset-best'), false);
  assert.equal(indexSrc.includes('ds-reset-pill'), false);
  const cssSrc = fs.readFileSync(path.join(ROOT, 'styles', 'app.css'), 'utf8');
  assert.equal(cssSrc.includes('ds-reset-pill'), false);

  // Clean chrome invariant: no redundant Copy link button, no visible clock in header, Receipts & Install live in footer
  assert.equal(indexSrc.includes('ds-copy-btn'), false);
  assert.equal(appSrc.includes('ds-copy-btn'), false);
  assert.match(indexSrc, /<header class="ds-top">[\s\S]*ds-brand-mark[\s\S]*id="ds-fresh"[^>]*hidden[\s\S]*<\/header>/);
  assert.match(indexSrc, /<footer class="ds-foot">[\s\S]*popovertarget="ds-receipts-pop"[\s\S]*id="ds-install-btn"[\s\S]*<\/footer>/);

  // about.html lists clean-room public sources explicitly
  const aboutSrc = fs.readFileSync(path.join(ROOT, 'about.html'), 'utf8');
  assert.match(aboutSrc, /Wavetronix Radar/);
  assert.match(aboutSrc, /OpenTMS Incidents/);
  assert.match(aboutSrc, /CDOT Road Conditions/);
  assert.match(aboutSrc, /OTIS 3-yr Counts/);
  assert.match(aboutSrc, /US Census Places/);
  assert.match(aboutSrc, /OpenStreetMap \/ OSRM Road Baselines/);
});

test('golden windows balance slope time vs road delay across unimodal, bimodal, closure, and storm regimes', () => {
  const mkHr = (hour, durMin, delayMin, extra = {}) => ({
    hour,
    label: `${hour % 12 || 12}:00 ${hour >= 12 ? 'PM' : 'AM'}`,
    shortAxis: `${hour % 12 || 12}${hour >= 12 ? 'p' : 'a'}`,
    durationS: durMin * 60,
    durationHuman: formatDurationHuman(durMin * 60),
    delayMin,
    past: false,
    closed: false,
    status: delayMin >= 33 ? 'CONGESTED' : delayMin >= 15 ? 'SLOW' : 'OPEN',
    ...extra,
  });

  // 1. Flat clear weekday WB -> single golden window centered on first-chair arrival
  const flatWb = [5, 6, 7, 8, 9, 10, 11].map((h) => mkHr(h, 95, 3));
  const flatWins = computeGoldenWindows(flatWb, { dir: 'wb', liftOpen: '08:55', liftClose: '16:00', hasEveningTown: true });
  assert.equal(flatWins.length, 1);
  assert.equal(flatWins[0].kind, 'golden');
  assert.ok(flatWins[0].startHr >= 5.75 && flatWins[0].endHr <= 7.5);

  // 2. Heavy I-70 weekend WB -> bimodal early (first chair) + later (post-rush) separated >= 0.75h
  const heavyWb = [
    mkHr(5, 100, 5),
    mkHr(6, 113, 18),
    mkHr(7, 137, 42),
    mkHr(8, 143, 48),
    mkHr(9, 119, 24),
    mkHr(10, 104, 9),
    mkHr(11, 99, 4),
  ];
  const heavyWbWins = computeGoldenWindows(heavyWb, { dir: 'wb', liftOpen: '08:55', liftClose: '16:00', hasEveningTown: true });
  assert.equal(heavyWbWins.length, 2);
  assert.equal(heavyWbWins[0].kind, 'early');
  assert.equal(heavyWbWins[1].kind, 'late');
  assert.ok(heavyWbWins[0].endHr <= 6.25, `Early window should finish ahead of rush: ${JSON.stringify(heavyWbWins[0])}`);
  assert.ok(heavyWbWins[1].startHr >= 9.25, `Later window should begin after rush clears: ${JSON.stringify(heavyWbWins[1])}`);
  assert.ok(heavyWbWins[1].startHr - heavyWbWins[0].endHr >= 0.75);

  // 3. Heavy Sunday EB exodus with evening town -> early beat-the-rush + later apres/dinner
  const heavyEb = [
    mkHr(12, 105, 10),
    mkHr(13, 109, 14),
    mkHr(14, 119, 24),
    mkHr(15, 143, 48),
    mkHr(16, 151, 56),
    mkHr(17, 139, 44),
    mkHr(18, 113, 18),
    mkHr(19, 101, 6),
  ];
  const heavyEbWins = computeGoldenWindows(heavyEb, { dir: 'eb', liftOpen: '08:55', liftClose: '16:00', hasEveningTown: true });
  assert.equal(heavyEbWins.length, 2);
  assert.equal(heavyEbWins[0].kind, 'early');
  assert.equal(heavyEbWins[1].kind, 'late');
  assert.ok(heavyEbWins[0].endHr <= 2.25 + 12);
  assert.ok(heavyEbWins[1].startHr >= 18.0);

  // 4. Winter Park style EB with congested 1p (+38m) -> rejects congested early window, highlights evening clear
  const congestedEarlyEb = [
    mkHr(12, 112, 32),
    mkHr(13, 118, 38),
    mkHr(14, 131, 51),
    mkHr(15, 132, 52),
    mkHr(16, 132, 52),
    mkHr(17, 120, 40),
    mkHr(18, 98, 18),
    mkHr(19, 84, 4),
  ];
  const wpEbWins = computeGoldenWindows(congestedEarlyEb, { dir: 'eb', liftOpen: '08:30', liftClose: '16:00', hasEveningTown: true });
  assert.equal(wpEbWins.length, 1);
  assert.ok(wpEbWins[0].startHr >= 18.0);

  // 5. Local day-area hill (Eldora 46m, 9:00 AM weekday / 15m park-to-lift) vs destination mega-resort (Vail 1h45m, 8:30 AM / 30m park-to-lift)
  const eldoraWb = [5, 6, 7, 8, 9, 10, 11].map((h) => mkHr(h, 46, 1));
  const eldoraWkday = resolveEffectiveLiftTiming({
    liftOpen: '09:00', liftOpenWeekend: '08:30', parkToLiftMin: 15, parkToLiftWeekendMin: 25,
    resortType: 'day_area', dayKind: 'weekday',
  });
  const eldoraWins = computeGoldenWindows(eldoraWb, {
    dir: 'wb', liftOpen: eldoraWkday.liftOpen, liftClose: '16:00', hasEveningTown: false, parkToLiftMin: eldoraWkday.parkToLiftMin,
  });
  assert.equal(eldoraWins.length, 1);
  assert.equal(eldoraWins[0].peakHr, 7.75, `Boulder->Eldora weekday 46m + 15m access must target 7:45 AM (8:46 AM at lift), got ${eldoraWins[0].peakHr}`);
  assert.ok(eldoraWins[0].startHr >= 7.25 && eldoraWins[0].endHr <= 7.75);
  assert.equal(
    resolveDefaultActiveHour({ hourly: eldoraWb, bestHour: 8, pastWindow: false, goldenWindows: eldoraWins }),
    7.75,
  );

  // Weekend Eldora (8:30 AM open, 25m park-to-lift) shifts earlier to 7:15 AM (:15 increment, 8:26 AM at lift!)
  const eldoraWknd = resolveEffectiveLiftTiming({
    liftOpen: '09:00', liftOpenWeekend: '08:30', parkToLiftMin: 15, parkToLiftWeekendMin: 25,
    resortType: 'day_area', dayKind: 'weekend',
  });
  const eldoraWkndWins = computeGoldenWindows(eldoraWb, {
    dir: 'wb', liftOpen: eldoraWknd.liftOpen, liftClose: '16:00', hasEveningTown: false, parkToLiftMin: eldoraWknd.parkToLiftMin,
  });
  assert.equal(eldoraWkndWins[0].peakHr, 7.25, `Boulder->Eldora weekend must pin to 7:15 AM, got ${eldoraWkndWins[0].peakHr}`);
  assert.equal(
    resolveDefaultActiveHour({ hourly: eldoraWb, bestHour: 7, pastWindow: false, goldenWindows: eldoraWkndWins }),
    7.25,
  );

  // Destination resort (Denver->Vail 1h45m flat, 8:30 AM open, 30m garage+village walk) pins to 6:15 AM (:15 increment!)
  const vailFlatWb = [5, 6, 7, 8, 9, 10, 11].map((h) => mkHr(h, 105, 0));
  const vailFlatWins = computeGoldenWindows(vailFlatWb, {
    dir: 'wb', liftOpen: '08:30', liftClose: '15:30', hasEveningTown: true, parkToLiftMin: 30,
  });
  assert.equal(vailFlatWins[0].peakHr, 6.25, `Denver->Vail 1h45m + 30m walk must pin to 6:15 AM, got ${vailFlatWins[0].peakHr}`);
  assert.equal(vailFlatWins[0].windowLabel, '5:45-6:15a');
  const qPt = resolvePointAtHour(vailFlatWb, 6.25);
  assert.equal(qPt.hour, 6.25);
  assert.equal(qPt.label, '6:15 AM');
  const qSvg = buildWaveCurveSvg({
    vm: { hourly: vailFlatWb, goldenWindows: vailFlatWins, confidencePct: 75, date: { horizonDays: 1 }, resort: { dataQuality: 'high' } },
    activePt: qPt,
    isScrubbed: false,
  });
  assert.ok(qSvg.svg.includes('r="6.8"'), 'Quarter-hour optimal point must render active marker dot on SVG curve');

  // Curved :15 marker dot must evaluate along the smooth cubic Bezier, not a straight chord
  const bentWb = [
    mkHr(5, 60, 0),
    mkHr(6, 60, 0),
    mkHr(7, 110, 45),
    mkHr(8, 110, 45),
    mkHr(9, 60, 0),
  ];
  const bentMidPt = resolvePointAtHour(bentWb, 6.25);
  const bentSvg = buildWaveCurveSvg({
    vm: { hourly: bentWb, goldenWindows: [], confidencePct: 75, date: { horizonDays: 1 }, resort: { dataQuality: 'high' } },
    activePt: bentMidPt,
    isScrubbed: true,
  });
  const dotMatch = bentSvg.svg.match(/<circle cx="([\d.]+)" cy="([\d.]+)" r="6\.8"/);
  assert.ok(dotMatch, 'Bent curve :15 marker dot must render');
  const linearY = bentSvg.pts[1].y + (bentSvg.pts[2].y - bentSvg.pts[1].y) * 0.25;
  assert.ok(
    Math.abs(Number(dotMatch[2]) - linearY) > 0.5,
    `Curved :15 marker cy=${dotMatch[2]} should follow smooth cubic Bezier rather than straight chord y=${linearY.toFixed(1)}`,
  );

  // Today at 7:40 AM must NEVER recommend or scrub to a past :15 (7:15 AM / 7:30 AM) -> clamps to >= 7:45 AM
  const todayMinDep = resolveMinDepartHour('2026-12-14 07:40 MST', { date: '2026-12-14', key: 'today', horizonDays: 0 });
  assert.equal(todayMinDep, 7.75);
  assert.equal(
    resolveMinDepartHour('2026-12-14 07:40 MST', { date: '2026-12-15', key: 'tomorrow', horizonDays: 1 }),
    null,
  );
  const eldoraToday740 = eldoraWb.map((h) => ({ ...h, past: h.hour < 7 }));
  const eldoraTodayWins = computeGoldenWindows(eldoraToday740, {
    dir: 'wb',
    liftOpen: eldoraWknd.liftOpen,
    liftClose: '16:00',
    hasEveningTown: false,
    parkToLiftMin: eldoraWknd.parkToLiftMin,
    minDepartHr: todayMinDep,
  });
  // At 7:40 AM on flat weekend Eldora (8:30 AM open, 71m door-to-lift), first-chair golden window vanished cleanly!
  assert.deepEqual(eldoraTodayWins, [], 'Missed first-chair golden window on flat day must vanish rather than sliding late');
  const todayDefaultHr = resolveDefaultActiveHour({
    hourly: eldoraToday740,
    bestHour: 7,
    pastWindow: false,
    localTime: '2026-12-14 07:40 MST',
    date: { date: '2026-12-14', key: 'today', horizonDays: 0 },
    minDepartHr: todayMinDep,
    goldenWindows: eldoraTodayWins,
  });
  assert.equal(todayDefaultHr, 7.75, `Today at 7:40 AM must recommend 7:45 AM (7.75), never 7:15/7:30, got ${todayDefaultHr}`);
  // Even if goldenWindows were precomputed without minDepartHr (e.g. peakHr=7.25), resolveDefaultActiveHour still clamps >= 7.75
  assert.equal(
    resolveDefaultActiveHour({
      hourly: eldoraToday740,
      bestHour: 7,
      pastWindow: false,
      localTime: '2026-12-14 07:40 MST',
      date: { date: '2026-12-14', key: 'today', horizonDays: 0 },
      goldenWindows: [{ kind: 'golden', label: 'Golden', startHr: 7.0, endHr: 8.0, peakHr: 7.25 }],
    }),
    7.75,
  );

  // Curve scrub on Today at 7:40 AM clamps 7:15 drag forward to 7:45 AM while preserving 8:15 drag
  const scrubListeners = {};
  const scrubHost = {
    getBoundingClientRect: () => ({ left: 0, width: 412 }),
    addEventListener: (ev, fn) => { scrubListeners[ev] = fn; },
    setPointerCapture: () => {},
  };
  const scrubPicks = [];
  const todayCurvePts = buildWaveCurveSvg({
    vm: { hourly: eldoraToday740, goldenWindows: eldoraTodayWins, confidencePct: 75, date: { horizonDays: 0 }, resort: { dataQuality: 'high' } },
    activePt: resolvePointAtHour(eldoraToday740, 7.75),
    isScrubbed: false,
  }).pts;
  attachCurveScrub(scrubHost, () => todayCurvePts, (hr) => scrubPicks.push(hr), () => todayMinDep);
  const pt7 = todayCurvePts.find((p) => p.hour === 7);
  const pt8 = todayCurvePts.find((p) => p.hour === 8);
  const pt9 = todayCurvePts.find((p) => p.hour === 9);
  scrubListeners.pointerdown({ pointerId: 1, clientX: pt7.x + (pt8.x - pt7.x) * 0.25 });
  scrubListeners.pointermove({ pointerId: 1, clientX: pt8.x + (pt9.x - pt8.x) * 0.25 });
  scrubListeners.pointerup({});
  assert.deepEqual(scrubPicks, [7.75, 8.25], `Scrubbing 7:15 on Today@7:40 must clamp to 7:45 (7.75); got ${JSON.stringify(scrubPicks)}`);

  // EB return :15 optimal departure and point interpolation
  const ebSmooth = [
    mkHr(12, 80, 2),
    mkHr(13, 82, 4),
    mkHr(14, 86, 8),
    mkHr(15, 90, 12),
    mkHr(16, 86, 8),
    mkHr(17, 80, 2),
    mkHr(18, 78, 0),
  ];
  const ebSmoothWins = computeGoldenWindows(ebSmooth, { dir: 'eb', liftOpen: '08:30', liftClose: '15:45', hasEveningTown: true });
  const ebOptHr = resolveDefaultActiveHour({ hourly: ebSmooth, bestHour: 16, pastWindow: false, goldenWindows: ebSmoothWins });
  assert.ok(Number.isFinite(ebOptHr) && Math.abs(ebOptHr * 4 - Math.round(ebOptHr * 4)) < 1e-6, `EB optimal departure must be on :15 grid, got ${ebOptHr}`);
  const ebQuarterPt = resolvePointAtHour(ebSmooth, 15.75);
  assert.equal(ebQuarterPt.hour, 15.75);
  assert.equal(ebQuarterPt.label, '3:45 PM');
  assert.equal(ebQuarterPt.durationS, 5220);

  // Quarter-hour point interpolation must keep Why-sheet route candidate durations aligned with hero durationS
  const breckPair = [
    {
      ...mkHr(6, 98, 6),
      candidates: [
        { gateway: 'g_i70', route: 'I-70 Floyd Hill', totalS: 5880, durationHuman: '1h38m', delayMin: 6, closed: false, deltaMin: 0 },
        { gateway: 'g_us6', route: 'US-6 Clear Creek', totalS: 6120, durationHuman: '1h42m', delayMin: 6, closed: false, deltaMin: 4 },
      ],
    },
    {
      ...mkHr(7, 94, 2),
      candidates: [
        { gateway: 'g_i70', route: 'I-70 Floyd Hill', totalS: 5640, durationHuman: '1h34m', delayMin: 2, closed: false, deltaMin: 0 },
        { gateway: 'g_us6', route: 'US-6 Clear Creek', totalS: 5880, durationHuman: '1h38m', delayMin: 2, closed: false, deltaMin: 4 },
      ],
    },
  ];
  const breck615 = resolvePointAtHour(breckPair, 6.25);
  assert.equal(breck615.durationHuman, '1h37m');
  assert.equal(breck615.candidates[0].durationHuman, '1h37m');
  assert.equal(breck615.candidates[1].durationHuman, '1h41m');
  assert.equal(breck615.candidates[1].deltaMin, 4);

  // A-Basin EB Today at 3:48 PM (12p-5p curve, 4:00 PM close + 15m lot) must emit a golden window and recommend 4:15 PM
  const abasinEbToday = [12, 13, 14, 15, 16, 17].map((h) => mkHr(h, 97, 2, { past: h < 15 }));
  const abasinMinDep = resolveMinDepartHour('2026-12-14 15:48 MST', { date: '2026-12-14', key: 'today', horizonDays: 0 });
  assert.equal(abasinMinDep, 16.0);
  const abasinEbWins = computeGoldenWindows(abasinEbToday, {
    dir: 'eb', liftOpen: '09:00', liftClose: '16:00', hasEveningTown: false, parkToLiftMin: 15, minDepartHr: abasinMinDep,
  });
  assert.equal(abasinEbWins.length, 1, 'A-Basin EB at 3:48 PM Today must still show a golden window');
  assert.equal(abasinEbWins[0].peakHr, 16.25, `A-Basin EB must target 4:15 PM (4:00 close + 15m), got ${abasinEbWins[0].peakHr}`);
  // Late afternoon at 4:40 PM Today (final closing slot of 4:00+15m+30m window) shows closing sliver without padding past 4:45 PM
  const abasinLateWins = computeGoldenWindows(abasinEbToday, {
    dir: 'eb', liftOpen: '09:00', liftClose: '16:00', hasEveningTown: false, parkToLiftMin: 15, minDepartHr: 16.75,
  });
  assert.equal(abasinLateWins.length, 1);
  assert.equal(abasinLateWins[0].startHr, 16.75);
  assert.equal(abasinLateWins[0].endHr, 16.75);
  assert.equal(abasinLateWins[0].status, 'closing');
  assert.equal(abasinLateWins[0].windowLabel, 'By 4:45p');
  // Once past 4:45 PM (5:00 PM), mild EB golden window vanishes cleanly
  assert.deepEqual(
    computeGoldenWindows(abasinEbToday, { dir: 'eb', liftOpen: '09:00', liftClose: '16:00', hasEveningTown: false, parkToLiftMin: 15, minDepartHr: 17.0 }),
    [],
  );

  // Lift close drives EB target: Vail (3:30 PM + 30m -> 4:00 PM) vs Breck (4:00 PM + 30m -> 4:30 PM)
  const flatEbTown = [12, 13, 14, 15, 16, 17, 18, 19].map((h) => mkHr(h, 105, 0));
  const vailEbWins = computeGoldenWindows(flatEbTown, { dir: 'eb', liftOpen: '09:00', liftClose: '15:30', hasEveningTown: true, parkToLiftMin: 30 });
  const breckEbWins = computeGoldenWindows(flatEbTown, { dir: 'eb', liftOpen: '08:55', liftClose: '16:00', hasEveningTown: true, parkToLiftMin: 30 });
  assert.equal(vailEbWins[0].peakHr, 16.0, `Vail 3:30 close + 30m must target 4:00 PM, got ${vailEbWins[0].peakHr}`);
  assert.equal(breckEbWins[0].peakHr, 16.5, `Breck 4:00 close + 30m must target 4:30 PM, got ${breckEbWins[0].peakHr}`);

  // Why sheet renders resort-specific WB access note (BreckConnect) and symmetric EB last-chair note
  const whyBodyWb = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  renderWhySheetContent({
    titleEl: { textContent: '' }, subEl: { textContent: '' }, bodyEl: whyBodyWb,
    vm: {
      dir: 'wb', origin: { displayLabel: 'Denver' }, date: { shortLabel: 'Tomorrow', key: 'tomorrow' },
      resort: {
        short: 'Breck', corridorId: 'I-70', liftOpen: '08:55', liftClose: '16:00',
        parkToLiftMin: 30, parkToLiftNote: 'town lot & BreckConnect (shorter at Peak 8 base)',
      },
      hourly: breckPair, activeAlerts: [], strategyOptions: [],
    },
    activePt: breck615,
    onJumpHour: () => {},
  });
  assert.match(whyBodyWb.innerHTML, /First chair 8:55 AM · ~30m via town lot &amp; BreckConnect \(shorter at Peak 8 base\)/);

  const whyBodyEb = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  renderWhySheetContent({
    titleEl: { textContent: '' }, subEl: { textContent: '' }, bodyEl: whyBodyEb,
    vm: {
      dir: 'eb', origin: { displayLabel: 'Boulder' }, date: { shortLabel: 'Today', key: 'today' },
      resort: {
        short: 'A-Basin', corridorId: 'I-70', liftOpen: '09:00', liftClose: '16:00',
        parkToLiftMin: 15, parkToLiftNote: 'lot to lift',
      },
      hourly: abasinEbToday, activeAlerts: [], strategyOptions: [],
    },
    activePt: resolvePointAtHour(abasinEbToday, 16.25),
    onJumpHour: () => {},
  });
  assert.match(whyBodyEb.innerHTML, /Last chair 4:00 PM · ~15m lift to car · home ~/);

  const farDriveWb = [
    mkHr(5, 211, 19),
    mkHr(6, 216, 24),
    mkHr(7, 217, 25),
    mkHr(8, 216, 24),
    mkHr(9, 213, 21),
    mkHr(10, 211, 18),
    mkHr(11, 202, 10),
  ];
  const farDriveWins = computeGoldenWindows(farDriveWb, { dir: 'wb', liftOpen: '08:30', liftClose: '16:00', hasEveningTown: true });
  assert.equal(farDriveWins.length, 0, '3h31m + 30m drive (9:01 AM lift > 8:30 AM open) must emit neither a late-first-chair window nor a bogus <2.75h afternoon window');

  // 6. All-morning severe storm (>= 33m everywhere) -> 0 golden windows (honesty invariant)
  const allStorm = [5, 6, 7, 8, 9, 10, 11].map((h) => mkHr(h, 145, 48));
  assert.deepEqual(computeGoldenWindows(allStorm, { dir: 'wb', liftOpen: '08:55', liftClose: '16:00' }), []);

  // 7. Mid-morning closure splits open islands into early + later windows
  const closedMid = [5, 6, 7, 8, 9, 10, 11].map((h) =>
    mkHr(h, 110, h === 7 || h === 8 ? 0 : 12, { closed: h === 7 || h === 8, status: h === 7 || h === 8 ? 'CLOSED' : 'OPEN' }),
  );
  const closedWins = computeGoldenWindows(closedMid, { dir: 'wb', liftOpen: '08:55', liftClose: '16:00' });
  assert.equal(closedWins.length, 2);
  assert.ok(closedWins[0].endHr <= 6.0 && closedWins[1].startHr >= 9.0);

  // 8. resolveDefaultActiveHour picks inside goldenWindows[0] even if bestHour sits outside, and falls back when empty
  assert.equal(
    resolveDefaultActiveHour({ hourly: congestedEarlyEb, bestHour: 16, pastWindow: false, goldenWindows: wpEbWins }),
    19,
  );
  assert.equal(
    resolveDefaultActiveHour({ hourly: allStorm, bestHour: 6, pastWindow: false, goldenWindows: [] }),
    6,
  );
  assert.equal(
    resolveDefaultActiveHour({ hourly: flatWb, bestHour: 7, pastWindow: true, goldenWindows: [] }),
    null,
  );

  // 9. SVG renders Layer-0 golden bands strictly behind Free flow, uncertainty ribbon, and curve + accessible ARIA
  const svgOut = buildWaveCurveSvg({
    vm: { hourly: heavyWb, goldenWindows: heavyWbWins, confidencePct: 60, date: { horizonDays: 2 }, resort: { dataQuality: 'high' } },
    activePt: heavyWb[0],
    isScrubbed: false,
  });
  const goldenIdx = svgOut.svg.indexOf('class="ds-golden-windows"');
  const freeFlowIdx = svgOut.svg.indexOf('Free flow');
  const ribbonIdx = svgOut.svg.indexOf('class="ds-uncertainty-ribbon"');
  assert.ok(goldenIdx > 0 && freeFlowIdx > goldenIdx && ribbonIdx > goldenIdx, 'Golden bands must render strictly at Layer 0');
  assert.match(svgOut.svg, /id="dsGoldenBand"/);
  assert.match(svgOut.svg, /data-kind="early"/);
  assert.match(svgOut.svg, /data-kind="late"/);
  assert.match(svgOut.svg, /golden window .* and golden window /);
  assert.match(svgOut.svg, /class="ds-golden-lbl"/);

  // Axis render marks golden hours with accessible text and class
  const mockHost = { innerHTML: '' };
  const mockAxis = { innerHTML: '', querySelectorAll: () => [] };
  renderWaveCurve({
    host: mockHost,
    axis: mockAxis,
    vm: { hourly: heavyWb, goldenWindows: heavyWbWins, confidencePct: 60, date: { horizonDays: 2 }, resort: { dataQuality: 'high' } },
    activePt: heavyWb[2],
    isScrubbed: true,
    onSelectHour: () => {},
  });
  assert.match(mockAxis.innerHTML, /early golden window/);
  assert.match(mockAxis.innerHTML, /later golden window/);

  // Observed mode places golden band below Observed/Forecast micro-key (y="34") with room for exact time cap label
  const obsHourly = heavyWb.map((h) => ({
    ...h,
    past: h.hour <= 7,
    actualS: h.hour <= 7 ? h.durationS : null,
    actualHuman: h.hour <= 7 ? h.durationHuman : null,
    actualState: h.hour <= 7 ? 'settled' : null,
  }));
  const obsWins = computeGoldenWindows(obsHourly, { dir: 'wb', liftOpen: '08:55', liftClose: '16:00' });
  const obsSvg = buildWaveCurveSvg({
    vm: { hourly: obsHourly, goldenWindows: obsWins, confidencePct: 75, date: { horizonDays: 0 }, resort: { dataQuality: 'high' } },
    activePt: obsHourly[5],
    isScrubbed: false,
  });
  assert.match(obsSvg.svg, /class="ds-golden-band"[^>]*y="34"/);

  // 10. New human-centric Golden Window invariants: closing sliver (no right-padding), morning-accident late recovery, bimodal EB, and B3 journey chain
  const abasinTodayWb = [5, 6, 7, 8, 9, 10, 11].map((h) => mkHr(h, 97, h === 6 ? 4 : 2, { past: h < 6 }));
  const abasin654Wins = computeGoldenWindows(abasinTodayWb, {
    dir: 'wb', liftOpen: '09:00', liftClose: '16:00', hasEveningTown: false, parkToLiftMin: 18, minDepartHr: 7.0,
  });
  assert.equal(abasin654Wins.length, 1, 'At 6:54 AM Boulder->A-Basin (1h37m + 18m = 8:55 AM lift), 7:00 AM is the closing slot');
  assert.equal(abasin654Wins[0].startHr, 7.0);
  assert.equal(abasin654Wins[0].endHr, 7.0, 'Must NEVER pad closing golden window rightward to 7:45 AM');
  assert.equal(abasin654Wins[0].status, 'closing');
  assert.equal(abasin654Wins[0].windowLabel, 'By 7:00a');
  // By 7:15 AM, 7:15+1h37m+18m = 9:10 AM (> 9:00 AM first chair) -> golden vanishes completely
  assert.deepEqual(
    computeGoldenWindows(abasinTodayWb, { dir: 'wb', liftOpen: '09:00', liftClose: '16:00', hasEveningTown: false, parkToLiftMin: 18, minDepartHr: 7.25 }),
    [],
  );

  // Messed-up morning (closure/accident 6a-9a clearing at 10a-11a) surfaces late-morning afternoon-skiing golden window
  const disruptedMorningWb = [
    mkHr(5, 95, 0, { past: true }),
    mkHr(6, 130, 35, { closed: true }),
    mkHr(7, 140, 45, { closed: true }),
    mkHr(8, 135, 40, { closed: true }),
    mkHr(9, 125, 30),
    mkHr(10, 99, 4),
    mkHr(11, 96, 1),
  ];
  const recoveryWins = computeGoldenWindows(disruptedMorningWb, {
    dir: 'wb', liftOpen: '09:00', liftClose: '16:00', hasEveningTown: false, parkToLiftMin: 18, minDepartHr: 7.0,
  });
  assert.equal(recoveryWins.length, 1, 'Morning accident clearing by 10-11a must surface an afternoon-skiing golden window');
  assert.ok(recoveryWins[0].startHr >= 10.0 && recoveryWins[0].endHr <= 11.0);
  assert.match(recoveryWins[0].windowLabel, /^10:00-11:00a$|^10:00-10:45a$|^10:15-11:00a$/);

  // Busy weekend EB at evening-town resort surfaces BOTH 1:00-1:45p/2:00p beat-the-rush AND 6:00-7:00p evening clear
  const busyWeekendEb = [
    mkHr(12, 95, 2),
    mkHr(13, 97, 4),
    mkHr(14, 102, 9),
    mkHr(15, 128, 35),
    mkHr(16, 145, 52),
    mkHr(17, 132, 39),
    mkHr(18, 103, 10),
    mkHr(19, 96, 3),
  ];
  const busyTownEbWins = computeGoldenWindows(busyWeekendEb, {
    dir: 'eb', liftOpen: '08:55', liftClose: '16:00', hasEveningTown: true, parkToLiftMin: 32, liftToCarMin: 24,
  });
  assert.equal(busyTownEbWins.length, 2, 'Busy town weekend EB must surface both early beat-the-rush and evening clear windows');
  assert.ok(busyTownEbWins[0].endHr <= 14.0 && busyTownEbWins[1].startHr >= 18.0);
  // Same curve at a day area (no evening town) drops the 2+ hour dark-lot wait and surfaces early exit only
  const busyDayAreaEbWins = computeGoldenWindows(busyWeekendEb, {
    dir: 'eb', liftOpen: '08:30', liftClose: '16:00', hasEveningTown: false, parkToLiftMin: 25, liftToCarMin: 20,
  });
  assert.equal(busyDayAreaEbWins.length, 1);
  assert.ok(busyDayAreaEbWins[0].endHr <= 14.0);

  // Access profile demand-tier scaling + Mary Jane portal-gating (+6m when closed)
  const wpAccessProfile = {
    quiet_weekday_min: 20, normal_weekend_min: 30, high_demand_min: 38,
    lift_to_car_wkdy_min: 14, lift_to_car_peak_min: 26,
    lot_cutoff_weekend_local: '07:30', lot_cutoff_peak_local: '07:15',
    portals: [
      { id: 'winter_park', lifts: ['The Gondola'], stalls: 2400, access_delta_when_closed_min: 0 },
      { id: 'mary_jane', lifts: ['Super Gauge Express'], stalls: 2464, access_delta_when_closed_min: 6 },
    ],
  };
  const wpMjOpen = resolveEffectiveLiftTiming({
    liftOpen: '09:00', liftOpenWeekend: '08:00', accessProfile: wpAccessProfile, dayKind: 'weekend',
  });
  const wpMjClosed = resolveEffectiveLiftTiming({
    liftOpen: '09:00', liftOpenWeekend: '08:00', accessProfile: wpAccessProfile, dayKind: 'weekend', closedPortals: ['mary_jane'],
  });
  assert.equal(wpMjOpen.parkToLiftMin, 30);
  assert.equal(wpMjClosed.parkToLiftMin, 36);
  assert.deepEqual(wpMjClosed.activePortals, ['winter_park']);

  // Wire check: resortFeed.resort.closed_portals propagates through buildTripViewModel
  const wpVmFeed = {
    schema_version: '2.0',
    local_time: '2026-12-19 06:00 MST',
    resort: {
      slug: 'wp', name: 'Winter Park', short: 'Winter Park', corridor_id: 'US-40',
      lat: 39.8868, lon: -105.7625, resort_type: 'destination_town', has_evening_town: true,
      lift_open: '09:00', lift_open_weekend: '08:30', lift_close: '16:00',
      park_to_lift_min: 20, park_to_lift_weekend_min: 30,
      access_profile: wpAccessProfile,
      closed_portals: ['mary_jane'],
    },
    route_days: [
      {
        date: '2026-12-19', day_label: 'Sat Dec 19', day_kind: 'weekend', horizon_days: 0, is_holiday: false,
        wb: { g_i70_morrison: { route: 'I-70 + US-40', hours: [5, 6, 7, 8, 9].map((h) => ({ h, m_s: 5400, lo_s: 5100, hi_s: 6000, d_m: 10, cl: false, cf: 75, past: false })) } },
        eb: { g_i70_morrison: { route: 'US-40 + I-70', hours: [13, 14, 15, 16, 17].map((h) => ({ h, m_s: 5400, lo_s: 5100, hi_s: 6000, d_m: 10, cl: false, cf: 75, past: false })) } },
      },
    ],
    active_alerts: [],
  };
  const wpClosedVm = buildTripViewModel({
    resortFeed: wpVmFeed,
    feeders: makeSyntheticFeeders(),
    origin: { geohash: encodeGeohash(39.7392, -104.9903, 6), lat: 39.7392, lon: -104.9903, displayLabel: 'Denver' },
    dir: 'wb',
    dateKey: '2026-12-19',
  });
  assert.equal(wpClosedVm.resort.parkToLiftMin, 36);
  assert.deepEqual(wpClosedVm.resort.activePortals, ['winter_park']);

  // B3 Three-Beat Journey Chain (WB ok vs late warn, EB close vs early)
  const jOk = buildHeroJourney(
    { dir: 'wb', resort: { liftOpen: '08:30', parkToLiftMin: 25, parkToLiftNote: 'boot & lot walk', lotCutoffLocal: '08:00' } },
    { hour: 6.25, durationS: 99 * 60, past: false, closed: false },
  );
  assert.equal(jOk.step1Time, '7:54');
  assert.equal(jOk.step2Time, '8:19');
  assert.equal(jOk.refText, '(8:30)');
  assert.equal(jOk.tone, 'ok');
  const jLate = buildHeroJourney(
    { dir: 'wb', resort: { liftOpen: '09:00', parkToLiftMin: 18, parkToLiftNote: 'boot & lot walk' } },
    { hour: 7.75, durationS: 97 * 60, past: false, closed: false },
  );
  assert.equal(jLate.step1Time, '9:22');
  assert.equal(jLate.step2Time, '9:40');
  assert.equal(jLate.refText, 'after 9:00');
  assert.equal(jLate.tone, 'warn');
});

test('clean-room eldora medium provenance suppresses Unmeasured canyon and formats Cam CV / Transit / Plow labels', () => {
  const feeders = makeSyntheticFeeders();
  const boulderHash = encodeGeohash(40.0, -105.3, 6);
  const eldoraBase = {
    schema_version: '2.0',
    local_time: '2026-12-06 07:15 MST',
    resort: {
      slug: 'eldora',
      name: 'Eldora',
      short: 'Eldora',
      corridor_id: 'CO-119',
      lat: 39.9372,
      lon: -105.5832,
      resort_type: 'day_area',
      has_evening_town: false,
      lift_open: '08:30',
      lift_close: '16:00',
      escape_note: 'CO-72 Coal Creek is an alternate canyon approach.',
      data_provenance: {
        data_quality: 'medium',
        traffic_model: 'live_cam_cv+transit_probe',
        public_telemetry_sources: ['live_cam_cv', 'transit_probe'],
        caveat: 'Live camera CV, transit probes active on CO-119; incidents and closures remain monitored.',
      },
    },
    live_corridor: {
      wb: { status: 'NO_DATA', has_closure: false, mean_mph: null, coverage_pct: 0.0 },
      eb: { status: 'NO_DATA', has_closure: false, mean_mph: null, coverage_pct: 0.0 },
    },
    live_routes: {
      wb: {
        g_co119_boulder: {
          corridor_id: 'CO-119',
          label: 'CO-119 Boulder Cyn',
          from_label: 'Boulder',
          mid_label: 'Nederland',
          to_label: 'Eldora',
          status: 'FLOWING',
          has_closure: false,
          measured: true,
          source: 'live_cam_cv+transit_probe+plow_probe',
          source_tiers: ['live_cam_cv', 'transit_probe', 'plow_probe'],
          mean_mph: 34,
          min_mph: 31,
          free_flow_mph: 40,
          delay_min: 0,
          detector_count: 3,
          freshness_s: 120,
          stations: [
            { label: 'Broadway & Canyon', mp: 38.0, mph: 32, ff_mph: 40, status: 'FLOWING' },
            { label: 'RTD NB (WB)', mp: 28.0, mph: 35, ff_mph: 40, status: 'FLOWING' },
            { label: 'CDOT Plow (WB)', mp: 21.0, mph: 31, ff_mph: 40, status: 'FLOWING' },
          ],
          incidents: [],
        },
      },
      eb: {},
    },
    active_alerts: [],
    route_days: [
      {
        date: '2026-12-06',
        day_label: 'Sun Dec 06',
        horizon_days: 0,
        day_kind: 'weekend',
        is_holiday: false,
        wb: {
          g_co119_boulder: {
            route: 'CO-119 Boulder Cyn',
            dist_m: 33500,
            hours: [
              { h: 7, m_s: 2220, lo_s: 2050, hi_s: 2500, d_m: 0, st: 'OPEN', cl: false, cf: 55, sn: 0.0, tc: -2.0, r: 'live flow', past: false },
              { h: 8, m_s: 2220, lo_s: 2050, hi_s: 2500, d_m: 0, st: 'OPEN', cl: false, cf: 52, sn: 0.0, tc: -1.0, r: 'clear window', past: false },
            ],
          },
        },
        eb: {},
      },
    ],
  };

  const vmCovered = buildTripViewModel({
    resortFeed: eldoraBase,
    feeders,
    geohash: boulderHash,
    dir: 'wb',
    dateIso: '2026-12-06',
  });
  assert.equal(vmCovered.resort.dataQuality, 'medium');
  assert.deepEqual(vmCovered.resort.publicTelemetrySources, ['live_cam_cv', 'transit_probe']);
  assert.notEqual(vmCovered.alertHeadline, 'Unmeasured canyon');
  assert.notEqual(resolveHourAlert(vmCovered, vmCovered.hourly[0]).headline, 'Unmeasured canyon');

  const seg = buildCorridorSegments(vmCovered.liveCorridor, vmCovered.resort, 'wb', {
    activePt: vmCovered.hourly[0],
    liveRoutes: vmCovered.liveRoutes,
  });
  assert.equal(seg.unmeasured, false);
  assert.equal(seg.freshLabel, 'Cam CV + Transit + Plow · 2m ago');

  const mockBody = { innerHTML: '', querySelector: () => null };
  const mockTitle = { textContent: '' };
  const mockSub = { textContent: '' };
  renderWhySheetContent({
    titleEl: mockTitle,
    subEl: mockSub,
    bodyEl: mockBody,
    vm: vmCovered,
    activePt: vmCovered.hourly[0],
  });
  assert.match(mockBody.innerHTML, /Cam CV \+ Transit \+ Plow/);
  assert.doesNotMatch(mockBody.innerHTML, /Unmeasured canyon|TomTom|\bHERE\b|virtual_detectors|\u2014/i);

  // Unmeasured fallback still renders "Unmeasured canyon" for low_unmeasured
  const eldoraUnmeasured = {
    ...eldoraBase,
    resort: {
      ...eldoraBase.resort,
      data_provenance: {
        data_quality: 'low_unmeasured',
        traffic_model: 'free_flow_unmeasured',
        public_telemetry_sources: [],
        caveat: 'No live CDOT radar speed sensors on CO-119.',
      },
    },
    live_routes: { wb: {}, eb: {} },
  };
  const vmUnmeasured = buildTripViewModel({
    resortFeed: eldoraUnmeasured,
    feeders,
    geohash: boulderHash,
    dir: 'wb',
    dateIso: '2026-12-06',
  });
  assert.equal(vmUnmeasured.alertHeadline, 'Unmeasured canyon');
  assert.equal(resolveHourAlert(vmUnmeasured, vmUnmeasured.hourly[0]).headline, 'Unmeasured canyon');
  assert.deepEqual(vmUnmeasured.resort.publicTelemetrySources, []);
});

test('versioned importmap and network-first service worker prevent HTML-vs-JS cache skew', () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const indexSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');

  const verMatch = swSrc.match(/const ASSET_VERSION = '(\d+)';/);
  assert.ok(verMatch, 'sw.js must declare numeric ASSET_VERSION');
  const ver = verMatch[1];

  // index.html stylesheet, entrypoint, and importmap must share ASSET_VERSION
  assert.match(indexSrc, new RegExp(`href="styles/app\\.css\\?v=${ver}"`));
  assert.match(indexSrc, new RegExp(`src="js/app\\.js\\?v=${ver}"`));
  const mapMatch = indexSrc.match(/<script type="importmap">([\s\S]*?)<\/script>/);
  assert.ok(mapMatch, 'index.html must include an importmap pinning JS modules');
  const importMap = JSON.parse(mapMatch[1]);

  // Every non-entrypoint module under js/ must be pinned in the importmap to ?v=<ASSET_VERSION>
  const walkJs = (dir, prefix = './js') => {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const rel = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) out.push(...walkJs(path.join(dir, entry.name), rel));
      else if (entry.name.endsWith('.js') && rel !== './js/app.js') out.push(rel);
    }
    return out;
  };
  const allModules = walkJs(path.join(ROOT, 'js'));
  assert.ok(allModules.length >= 8);
  for (const mod of allModules) {
    assert.equal(
      importMap.imports[mod],
      `${mod}?v=${ver}`,
      `importmap must pin ${mod} to ?v=${ver}`,
    );
  }

  // Service worker must bypass browser HTTP cache during install and serve navigations network-first
  assert.match(swSrc, /cache:\s*'reload'/);
  assert.match(swSrc, /networkFirst\(/);
  assert.match(swSrc, /cacheFirstVersioned\(/);
  assert.doesNotMatch(swSrc, /return cached \|\| network/);

  // app.js must register sw.js with updateViaCache: 'none' and separate fetch vs render errors
  assert.match(appSrc, /register\('\.\/sw\.js',\s*\{\s*updateViaCache:\s*'none'\s*\}\)/);
  assert.match(appSrc, /trackClientError\('render',\s*err\)/);
});

test('service worker handles offline query navigations, redirects, and cache-first versioned modules', async () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const listeners = {};
  const stores = new Map();
  const origin = 'https://drive.ski';
  const toKey = (reqOrUrl) => new URL(typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url, origin).href;
  const openStore = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const map = stores.get(name);
    return {
      put: async (k, v) => { map.set(toKey(k), v); },
    };
  };
  const cachesStub = {
    open: async (name) => openStore(name),
    keys: async () => [...stores.keys()],
    delete: async (k) => stores.delete(k),
    match: async (reqOrUrl, opts = {}) => {
      const target = new URL(toKey(reqOrUrl));
      for (const map of stores.values()) {
        for (const [k, v] of map.entries()) {
          if (opts.ignoreSearch) {
            const u = new URL(k);
            if (u.origin === target.origin && u.pathname === target.pathname) return v;
          } else if (k === target.href) {
            return v;
          }
        }
      }
      return undefined;
    },
  };

  let fetchBehavior = async () => { throw new Error('offline'); };
  const fetchCalls = [];
  const sandbox = {
    URL,
    Request: class FakeRequest {
      constructor(input, init = {}) {
        this.url = typeof input === 'string' ? input : input.url;
        this.method = init.method || input?.method || 'GET';
        this.mode = input?.mode === 'navigate' && Object.keys(init).length > 0 ? 'same-origin' : (init.mode || input?.mode || 'cors');
        this.redirect = init.redirect || input?.redirect || 'follow';
        this.cache = init.cache || input?.cache || 'default';
      }
    },
    caches: cachesStub,
    fetch: async (req) => {
      fetchCalls.push(req);
      return fetchBehavior(req);
    },
    self: {
      location: { origin },
      skipWaiting: () => Promise.resolve(),
      clients: { claim: () => Promise.resolve() },
      addEventListener: (type, fn) => { listeners[type] = fn; },
    },
  };
  vm.runInNewContext(swSrc, sandbox);

  const ver = swSrc.match(/const ASSET_VERSION = '(\d+)';/)[1];
  const shellCache = openStore(`drive-ski-shell-v${ver}`);
  const rootRes = { ok: true, status: 200, redirected: false, body: 'ROOT_HTML', clone() { return this; } };
  const appRes = { ok: true, status: 200, redirected: false, body: 'APP_JS', clone() { return this; } };
  await shellCache.put(`${origin}/`, rootRes);
  await shellCache.put(`${origin}/js/app.js?v=${ver}`, appRes);

  const dispatchFetch = async (req) => {
    let respPromise = null;
    const waitPromises = [];
    listeners.fetch({
      request: req,
      respondWith: (p) => { respPromise = p; },
      waitUntil: (p) => { waitPromises.push(p); },
    });
    const res = await respPromise;
    await Promise.all(waitPromises);
    return res;
  };

  // 1. Offline query-string navigation falls back to precached '/' via ignoreSearch
  const offlineNav = await dispatchFetch({ url: `${origin}/?r=abasin&d=eb&g=9xj70`, method: 'GET', mode: 'navigate', redirect: 'manual' });
  assert.equal(offlineNav.body, 'ROOT_HTML');

  // 2. Versioned ?v=<ASSET_VERSION> module hits cache-first with zero network fetch
  const beforeCalls = fetchCalls.length;
  const cachedApp = await dispatchFetch({ url: `${origin}/js/app.js?v=${ver}`, method: 'GET', mode: 'cors' });
  assert.equal(cachedApp.body, 'APP_JS');
  assert.equal(fetchCalls.length, beforeCalls);

  // 3. Online navigation passes redirect: 'manual' through and stores under query-stripped key
  const opaqueRedirect = { ok: false, status: 0, type: 'opaqueredirect', redirected: false, clone() { return this; } };
  fetchBehavior = async (req) => {
    assert.equal(req.cache, 'no-cache');
    assert.equal(req.redirect, 'manual');
    return opaqueRedirect;
  };
  const navRedir = await dispatchFetch({ url: `${origin}/about?ref=x`, method: 'GET', mode: 'navigate', redirect: 'manual' });
  assert.equal(navRedir.type, 'opaqueredirect');

  // Online 200 navigation caches under query-stripped path so SHELL_CACHE does not grow unbounded
  const freshHtml = { ok: true, status: 200, redirected: false, body: 'FRESH_HTML', clone() { return this; } };
  fetchBehavior = async () => freshHtml;
  const navOk = await dispatchFetch({ url: `${origin}/?r=breck&d=wb&g=9xj70`, method: 'GET', mode: 'navigate', redirect: 'manual' });
  assert.equal(navOk.body, 'FRESH_HTML');
  assert.equal(stores.get(`drive-ski-shell-v${ver}`).has(`${origin}/?r=breck&d=wb&g=9xj70`), false);
  assert.equal(stores.get(`drive-ski-shell-v${ver}`).get(`${origin}/`).body, 'FRESH_HTML');

  // 4. Viral-day install precache drops duplicate/secondary HTML pages and skips cache:'reload' on versioned ?v= assets
  fetchCalls.length = 0;
  fetchBehavior = async () => ({ ok: true, status: 200, redirected: false, body: 'OK', clone() { return this; } });
  let installPromise = null;
  listeners.install({ waitUntil: (p) => { installPromise = p; } });
  await installPromise;
  const precachedUrls = fetchCalls.map((r) => r.url);
  assert.equal(precachedUrls.some((u) => /about\.html|agents\.html|index\.html/.test(u)), false);
  for (const req of fetchCalls) {
    if (req.url.includes(`?v=${ver}`)) {
      assert.notEqual(req.cache, 'reload', `versioned asset ${req.url} must not bypass HTTP cache with reload`);
    } else {
      assert.equal(req.cache, 'reload', `unversioned shell ${req.url} must bypass HTTP cache with reload`);
    }
  }
});

test('curve peakFill color threshold aligns with curveDelayMin on route-aligned observed curves', () => {
  const mkVm = (curveDelayMin, delayMin) => ({
    confidencePct: 80,
    resort: { dataQuality: 'high' },
    date: { horizonDays: 0 },
    goldenWindows: [],
    hourly: [
      { hour: 6, label: '6:00 AM', shortAxis: '6a', durationS: 4800, durationHuman: '1h20m', curveForecastS: 5000, curveDelayMin: 10, delayMin: 10, past: false, closed: false, status: 'OPEN' },
      { hour: 7, label: '7:00 AM', shortAxis: '7a', durationS: 6000, durationHuman: '1h40m', curveForecastS: 6900, curveDelayMin, delayMin, past: false, closed: false, status: 'SLOW' },
    ],
  });

  // High curveDelayMin (>=30) colors peak label crimson even when unaligned delayMin < 30
  const redSvg = buildWaveCurveSvg({ vm: mkVm(35, 12), activePt: null, isScrubbed: false }).svg;
  assert.match(redSvg, /fill="#b91c1c"[^>]*>1h55m<\/text>/);

  // Low curveDelayMin (<30) colors peak label amber even when unaligned delayMin >= 30
  const amberSvg = buildWaveCurveSvg({ vm: mkVm(14, 35), activePt: null, isScrubbed: false }).svg;
  assert.match(amberSvg, /fill="#b45309"[^>]*>1h55m<\/text>/);
});

test('Receipts modal renders Option B diverging target table, clear AM/PM metrics, and collapsible prior-model archive honestly', () => {
  const awaitingReceipts = {
    local_time: '2026-12-06 20:30 MST',
    summary: {
      model_rev: 'e47d5017',
      metrics_scope: 'awaiting_current_build',
      current_build_count: 0,
      archive_count: 87,
      archive_false_closure_count: 21,
      pending_count: 2,
    },
    current_build: {
      model_rev: 'e47d5017',
      count: 0,
      false_closure_count: 0,
      closure_scorecard: { closure_events: 0, false_closures: 0, missed_closures: 0, normal_flow_count: 0 },
      by_horizon: {},
    },
    pre_fix_archive: {
      count: 87,
      false_closure_count: 21,
      mae_min: 23.3,
      within_15m_pct: 27.3,
      closure_scorecard: { closure_events: 0, false_closures: 21, missed_closures: 0, normal_flow_count: 66 },
      by_horizon: {
        night_before: { count: 4, within_15m_pct: 50, mae_min: 28 },
        morning_of: { count: 6, within_15m_pct: 17, mae_min: 34 },
      },
    },
    closure_scorecard: { closure_events: 0, false_closures: 0, missed_closures: 0, normal_flow_count: 0 },
    horizon_summary: {},
    graded_receipts: [
      { target_date: '2026-12-06', label: 'Breckenridge -> I-70 EB', freeze_tag: 'd0_am', best_window: '5:00 PM - 6:00 PM', predicted_trunk_human: '1h33m', actual_trunk_human: '38m', error_min: -55, is_current_build: false, build_scope: 'pre_fix_archive' },
    ],
    pending_calls: [
      { target_date: '2026-12-07', label: 'I-70 WB -> Breckenridge', best_window: '7:00 AM - 8:00 AM', predicted_trunk_human: '56m', is_current_build: true },
      { target_date: '2026-12-07', label: 'I-70 WB -> Vail', best_window: '7:00 AM - 8:00 AM', predicted_trunk_human: '1h07m', is_current_build: true },
    ],
    daily_summaries: [
      { date: '2026-12-06', label: 'Vail -> I-70 EB', sentence: 'Called 1h26m, drove 1h07m (-19m)', is_current_build: false, build_scope: 'pre_fix_archive' },
    ],
  };

  const scope = summarizeReceiptsScope(awaitingReceipts);
  assert.equal(scope.mode, 'awaiting_current_build');
  assert.equal(scope.archiveCount, 87);
  assert.equal(scope.archiveFalseClosures, 21);
  assert.equal(scope.pendingDateLabel, 'Dec 7');

  const subEl = { textContent: '' };
  const rangeBtn = { textContent: '', setAttribute: () => {}, onclick: null };
  const bodyEl = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  renderReceiptsSheetContent({ rangeBtn, subEl, bodyEl, receipts: awaitingReceipts, rangeKey: 'today' });
  assert.match(subEl.textContent, /New model live · awaiting first graded trips/);
  // Zero prose callout banners or pill spam
  assert.doesNotMatch(bodyEl.innerHTML, /ds-note-box|ds-rc-tag/);
  // Clear 2-metric KPI strip + unambiguous AM/PM clock labels (never "7a")
  assert.match(bodyEl.innerHTML, /Locked for Dec 7/);
  assert.match(bodyEl.innerHTML, /Graded on new model/);
  assert.match(bodyEl.innerHTML, /Breck · 7 AM/);
  assert.match(bodyEl.innerHTML, /Vail · 7 AM/);
  assert.doesNotMatch(bodyEl.innerHTML, /\b7a\b|\b5p\b/);
  // Honest collapsible prior-model disclosure with diverging target table inside
  assert.match(bodyEl.innerHTML, /<details class="ds-rc-archive">/);
  assert.match(bodyEl.innerHTML, /Prior model \(87\) · 27% within 15m · ±23m · 21 false closures/);
  assert.match(bodyEl.innerHTML, /1h33m → 38m/);
  assert.match(bodyEl.innerHTML, /-55m/);
  assert.match(bodyEl.innerHTML, /ds-rc-lollipop/);

  // Switching to Last week while awaiting auto-expands the prior-model corridor table
  renderReceiptsSheetContent({ rangeBtn, subEl, bodyEl, receipts: awaitingReceipts, rangeKey: 'week' });
  assert.match(bodyEl.innerHTML, /<details class="ds-rc-archive" open>/);
  assert.match(bodyEl.innerHTML, /Going Home/);

  const supp = buildReceiptsSupplements(awaitingReceipts);
  assert.equal(supp.horizonsAreArchive, true);
  assert.equal(supp.dailyAreArchive, true);
  assert.equal(supp.dailySummaries[0].sentence, 'Called 1h26m, drove 1h07m (-19m)');
  assert.match(supp.closureNotice, /Pre-fix archive logged 21 false closure calls/);

  // Once current-build trips settle alongside a larger archive, KPIs + diverging table score ONLY current-build rows
  const mixedReceipts = {
    ...awaitingReceipts,
    summary: { model_rev: 'e47d5017', metrics_scope: 'current_build', current_build_count: 2, archive_count: 87, archive_false_closure_count: 21 },
    current_build: { model_rev: 'e47d5017', count: 2, false_closure_count: 0, closure_scorecard: { closure_events: 0, false_closures: 0 } },
    graded_receipts: [
      { target_date: '2026-12-06', label: 'I-70 WB -> Breckenridge', best_window: '7:00 AM - 8:00 AM', predicted_trunk_human: '56m', actual_trunk_human: '59m', error_min: 3, is_current_build: true, build_scope: 'current_build' },
      { target_date: '2026-12-06', label: 'Breckenridge -> I-70 EB', best_window: '5:00 PM - 6:00 PM', predicted_trunk_human: '1h33m', actual_trunk_human: '38m', error_min: -55, is_current_build: false, build_scope: 'pre_fix_archive' },
    ],
  };
  const mixedVm = buildReceiptsViewModel(mixedReceipts, 'today');
  assert.equal(mixedVm.showingArchive, false);
  assert.equal(mixedVm.count, 1);
  assert.equal(mixedVm.maeMin, 3);
  assert.equal(mixedVm.within15Pct, 100);

  renderReceiptsSheetContent({ rangeBtn, subEl, bodyEl, receipts: mixedReceipts, rangeKey: 'today' });
  // Small sample uses honest "1 of 1" rather than misleading "100%"
  assert.match(bodyEl.innerHTML, />1 of 1</);
  assert.match(bodyEl.innerHTML, />Within 15 min</);
  assert.match(bodyEl.innerHTML, />±3m</);
  assert.match(bodyEl.innerHTML, />False closures</);
  assert.match(bodyEl.innerHTML, /56m → 59m/);
  assert.match(bodyEl.innerHTML, /\+3m/);
});

test('URL, geohash, GPS, and XSS hardening recover gracefully on garbage params and out-of-Colorado coordinates', () => {
  // Short query aliases (?r=, ?d=, ?g=, ?day=) work cleanly
  assert.deepEqual(
    parseRouteUrl('?r=vail&d=eb&g=9xj5ss&day=2026-12-07'),
    { resort: 'vail', dir: 'eb', geohash: '9xj5ss', date: '2026-12-07' },
  );

  // Invalid calendar dates and XSS payloads are cleanly rejected
  assert.equal(isValidIsoDate('2026-02-31'), false);
  assert.equal(isValidIsoDate('9999-99-99'), false);
  assert.equal(isValidIsoDate('2028-02-29'), true);
  assert.deepEqual(
    parseRouteUrl('?r=%3Cimg%20src=x%20onerror=alert(1)%3E&d=sideways&g=%22%3E%3Cscript%3E&day=2026-02-31'),
    { resort: null, dir: null, geohash: null, date: null },
  );

  // Out-of-Colorado geohashes (NYC dr5reg, Gulf of Guinea s00000, English word "denver") never break origin resolution
  assert.equal(isInColoradoBounds(39.7392, -104.9903), true);
  assert.equal(isInColoradoBounds(40.7128, -74.006), false);
  assert.equal(isInColoradoGeohash('9xj64f'), true);
  assert.equal(isInColoradoGeohash('dr5reg'), false);
  assert.equal(isInColoradoGeohash('s00000'), false);
  assert.equal(isInColoradoGeohash('denver'), false);
  assert.deepEqual(parseRouteUrl('?breck/wb/dr5reg'), { resort: 'breck', dir: 'wb', geohash: null, date: null });
  assert.deepEqual(parseRouteUrl('?breck/wb/denver'), { resort: 'breck', dir: 'wb', geohash: null, date: null });
  assert.equal(hasOutOfRangeGeohashParam('?breck/wb/dr5reg'), true);
  assert.equal(hasOutOfRangeGeohashParam('?g=s00000'), true);
  assert.equal(hasOutOfRangeGeohashParam('?breck/wb/denver'), false);
  assert.equal(hasOutOfRangeGeohashParam('?breck/wb/9xj64f'), false);
  assert.equal(resolveOriginZone('dr5reg').hubId, 'denver');
  assert.equal(resolveOriginZone('dr5reg').geohash, '9xj64f');
  assert.equal(buildShortPath({ resort: 'breck', dir: 'wb', geohash: 'dr5reg' }), '?breck/wb/9xj64f');

  // app.js validates GPS bounds via region helper, escapes autocomplete geohash, and avoids inline style attributes
  const appSrc = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');
  assert.match(appSrc, /isInRegionBounds\(latitude,\s*longitude\)/);
  assert.match(appSrc, /esc\(m\.geohash\)/);
  assert.equal(appSrc.includes('style="color:var(--muted)'), false);
});

test('public HTML pages ship complete OpenGraph, Twitter Card, canonical, JSON-LD, and version-pinned assets', () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const ver = swSrc.match(/const ASSET_VERSION = '(\d+)';/)[1];
  assert.equal(fs.existsSync(path.join(ROOT, 'icons', 'og-card.png')), true);

  for (const rel of ['index.html', 'about.html', 'agents.html', '404.html']) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(html, /<link rel="canonical" href="https:\/\/drive\.ski\//, `${rel} missing canonical`);
    for (const prop of ['og:type', 'og:site_name', 'og:url', 'og:title', 'og:description', 'og:image', 'og:image:width', 'og:image:height', 'og:image:alt']) {
      assert.match(html, new RegExp(`property="${prop}"`), `${rel} missing ${prop}`);
    }
    for (const name of ['twitter:card', 'twitter:title', 'twitter:description', 'twitter:image', 'twitter:image:alt']) {
      assert.match(html, new RegExp(`name="${name}"`), `${rel} missing ${name}`);
    }
    assert.match(html, /og-card\.png/, `${rel} must reference icons/og-card.png`);
    const ldMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    assert.ok(ldMatch, `${rel} missing JSON-LD`);
    const parsedLd = JSON.parse(ldMatch[1]);
    assert.equal(parsedLd['@context'], 'https://schema.org');
  }

  // Secondary HTML pages share the same ?v=<ASSET_VERSION> cache-buster as index.html and sw.js
  for (const rel of ['about.html', 'agents.html']) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(html, new RegExp(`styles/app\\.css\\?v=${ver}`), `${rel} CSS version mismatch`);
    assert.match(html, new RegExp(`js/analytics\\.js\\?v=${ver}`), `${rel} analytics.js version mismatch`);
  }
});

test('brand guide compliance: V1 switchback mark, canonical palette, PNG dimensions, and dev rules stay locked', () => {
  const readPngDims = (rel) => {
    const buf = fs.readFileSync(path.join(ROOT, rel));
    assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${rel} invalid PNG signature`);
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20), colorType: buf[25] };
  };

  // 1. Public brand compliance keeps CSS palette, V1 Switchback SVG, OG card, and PNG icons locked (internal workflow docs live in private SkiLLM)

  // 2. CSS declares all canonical brand palette tokens
  const css = fs.readFileSync(path.join(ROOT, 'styles', 'app.css'), 'utf8');
  for (const [tok, hex] of [
    ['--paper', '#faf9f6'], ['--ink', '#111318'], ['--gold', '#c8963e'], ['--green', '#0f766e'],
    ['--emerald', '#10b981'], ['--amber', '#b45309'], ['--red', '#b91c1c'], ['--line', '#ece8df'],
  ]) {
    assert.match(css, new RegExp(`${tok}:\\s*${hex}`, 'i'), `app.css missing ${tok}: ${hex}`);
  }

  // 3. V1 Switchback SVG and OG card stay strictly on-palette (ban legacy terracotta/off-navy/electric-cyan)
  const bannedHex = ['#c85a3b', '#1c2430', '#141824', '#38bdf8', '#0f172a'];
  const iconSvg = fs.readFileSync(path.join(ROOT, 'icons', 'icon.svg'), 'utf8');
  const ogSvg = fs.readFileSync(path.join(ROOT, 'icons', 'og-card.svg'), 'utf8');
  for (const hex of bannedHex) {
    assert.equal(iconSvg.toLowerCase().includes(hex), false, `icon.svg contains deprecated color ${hex}`);
    assert.equal(ogSvg.toLowerCase().includes(hex), false, `og-card.svg contains deprecated color ${hex}`);
  }
  assert.match(iconSvg, /fill="#111318"/i);
  assert.match(iconSvg, /fill="#faf9f6"/i);
  assert.match(iconSvg, /fill="#c8963e"/i);
  assert.match(iconSvg, /fill="#10b981"/i);
  assert.match(ogSvg, /M 196 108 L 368 108/, 'og-card.svg must embed bare V1 switchback geometry');

  // 4. Rendered raster brand assets match exact pixel specs (and apple-touch-icon is opaque RGB)
  assert.deepEqual(readPngDims('icons/icon-192.png'), { w: 192, h: 192, colorType: 6 });
  assert.deepEqual(readPngDims('icons/icon-512.png'), { w: 512, h: 512, colorType: 6 });
  assert.deepEqual(readPngDims('icons/apple-touch-icon.png'), { w: 180, h: 180, colorType: 2 });
  assert.deepEqual(readPngDims('icons/og-card.png'), { w: 1200, h: 630, colorType: 2 });
});

test('instant-load critical path: inline critical CSS parity, modulepreload ordering, code-split lazy sheets, and email_off guard', () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const ver = swSrc.match(/const ASSET_VERSION = '(\d+)';/)[1];
  const indexSrc = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const aboutSrc = fs.readFileSync(path.join(ROOT, 'about.html'), 'utf8');
  const cssSrc = fs.readFileSync(path.join(ROOT, 'styles', 'app.css'), 'utf8');
  const appSrc = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf8');

  // 1. Inline critical CSS matches /* critical:start */ .. /* critical:end */ in styles/app.css byte-for-byte
  const cssCritical = cssSrc.match(/\/\* critical:start \*\/\n([\s\S]*?)\n\/\* critical:end \*\//);
  const htmlCritical = indexSrc.match(/<style id="ds-critical-css">\n([\s\S]*?)\n  <\/style>/);
  assert.ok(cssCritical, 'styles/app.css must mark /* critical:start */ .. /* critical:end */');
  assert.ok(htmlCritical, 'index.html must inline #ds-critical-css');
  assert.equal(htmlCritical[1], cssCritical[1], 'index.html inline critical CSS must match styles/app.css byte-for-byte');

  // 2. Full stylesheet loads asynchronously via preload + noscript fallback
  assert.match(indexSrc, new RegExp(`<link rel="preload" href="styles/app\\.css\\?v=${ver}" as="style"`));
  assert.match(indexSrc, new RegExp(`<noscript><link rel="stylesheet" href="styles/app\\.css\\?v=${ver}" /></noscript>`));

  // 3. Importmap precedes modulepreload links, and all 10 critical modules are modulepreloaded with ?v=<ASSET_VERSION>
  const importMapIdx = indexSrc.indexOf('<script type="importmap">');
  const firstPreloadIdx = indexSrc.indexOf('<link rel="modulepreload"');
  assert.ok(importMapIdx > 0 && firstPreloadIdx > importMapIdx, 'importmap must precede modulepreload links');
  const preloads = [...indexSrc.matchAll(/<link rel="modulepreload" href="([^"]+)" \/>/g)].map((m) => m[1]);
  assert.deepEqual(preloads, [
    `js/app.js?v=${ver}`,
    `js/core/region.js?v=${ver}`,
    `js/geohash.js?v=${ver}`,
    `js/view_model.js?v=${ver}`,
    `js/core/approach_composition.js?v=${ver}`,
    `js/curve.js?v=${ver}`,
    `js/uncertainty.js?v=${ver}`,
    `js/core/golden.js?v=${ver}`,
    `js/core/parking_ops.js?v=${ver}`,
    `js/core/observed_actuals.js?v=${ver}`,
    `js/core/live_refresh.js?v=${ver}`,
  ]);

  // 4. Non-critical sheets and analytics are code-split (zero static top-level imports in app.js)
  for (const lazyMod of ['./why_sheet.js', './sheets/receipts.js', './sheets/feedback.js', './places_search.js', './analytics.js']) {
    assert.equal(
      new RegExp(`^import[\\s\\S]*?from\\s+['"]${lazyMod.replace(/\./g, '\\.')}['"]`, 'm').test(appSrc),
      false,
      `app.js must dynamically import ${lazyMod} instead of static top-level import`,
    );
  }

  // 5. Boot prefetcher never prefetches lazy places.json and mailto links are wrapped in <!--email_off-->
  const bootScript = indexSrc.match(/window\.__dsBoot = \{[\s\S]*?\};/)?.[0] || '';
  assert.ok(bootScript.length > 50, 'index.html must include inline window.__dsBoot prefetcher');
  assert.equal(bootScript.includes('places.json'), false, 'boot prefetcher must not fetch lazy places.json');
  assert.match(indexSrc, /<button type="button" class="ds-foot-link" id="ds-feedback-btn" popovertarget="ds-feedback-pop">Feedback<\/button>/);
  assert.match(indexSrc, /id="ds-feedback-pop" class="ds-sheet" popover[\s\S]*<!--email_off--><a href="mailto:dan@drive\.ski[^"]*"[^>]*>dan@drive\.ski<\/a><!--\/email_off-->/);
  assert.match(aboutSrc, /<!--email_off--><a href="mailto:dan@drive\.ski[^"]*"[^>]*>dan@drive\.ski<\/a><!--\/email_off-->/);
});

test('crawlable static resort, corridor, MCP guide pages, llms-full.txt, and sitemap satisfy SEO, JSON-LD, and privacy invariants', () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const ver = swSrc.match(/const ASSET_VERSION = '(\d+)';/)[1];
  const crawlPages = [
    'mcp-server/index.html',
    'corridors/i-70/index.html',
    'corridors/us-6/index.html',
    'corridors/us-40/index.html',
    'resorts/breckenridge/index.html',
    'resorts/keystone/index.html',
    'resorts/copper/index.html',
    'resorts/vail/index.html',
    'resorts/beaver-creek/index.html',
    'resorts/arapahoe-basin/index.html',
    'resorts/loveland/index.html',
    'resorts/winter-park/index.html',
    'resorts/eldora/index.html',
  ];
  const banned = [/\u2014/, /&mdash;/i, /thomasset/i, /\bpoplar\b/i, /open-meteo/i, /cotrip\.org/i, /\bRWIS\b/, /\bBPR\b/, /\bOTIS\b/, /\bcal_rev\b/];
  const sitemap = fs.readFileSync(path.join(ROOT, 'sitemap.xml'), 'utf8');
  for (const rel of crawlPages) {
    const html = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    const urlPath = '/' + rel.replace(/index\.html$/, '');
    assert.match(html, new RegExp(`<link rel="canonical" href="https://drive\\.ski${urlPath.replace(/\//g, '\\/')}"`), `${rel} canonical mismatch`);
    assert.match(html, new RegExp(`styles/app\\.css\\?v=${ver}`), `${rel} CSS version mismatch`);
    assert.match(html, /og-card\.png/, `${rel} missing OG card`);
    assert.ok(sitemap.includes(`https://drive.ski${urlPath}`), `sitemap.xml missing ${urlPath}`);
    const ldMatch = html.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
    assert.ok(ldMatch, `${rel} missing JSON-LD`);
    const parsedLd = JSON.parse(ldMatch[1]);
    assert.equal(parsedLd['@context'], 'https://schema.org');
    for (const rx of banned) {
      assert.equal(rx.test(html), false, `Forbidden pattern ${rx} matched in ${rel}`);
    }
  }
  const llmsFull = fs.readFileSync(path.join(ROOT, 'llms-full.txt'), 'utf8');
  assert.match(llmsFull, /https:\/\/drive\.ski\/mcp-server\//);
  assert.match(llmsFull, /https:\/\/drive\.ski\/resorts\/arapahoe-basin\//);
  assert.equal(/\u2014|thomasset/i.test(llmsFull), false);
});

test('Claude plugin bundle in plugins/drive-ski satisfies directory validation, icon, remote MCP, and hygiene invariants', () => {
  const pluginDir = path.join(ROOT, 'plugins/drive-ski');
  const pluginJson = JSON.parse(fs.readFileSync(path.join(pluginDir, '.claude-plugin/plugin.json'), 'utf8'));
  assert.equal(pluginJson.name, 'drive-ski');
  assert.equal(pluginJson.icon, './.claude-plugin/icon.png');
  assert.equal(pluginJson.homepage, 'https://drive.ski/mcp-server/');
  assert.equal(pluginJson.privacyPolicyUrl, 'https://drive.ski/about.html');

  const iconBuf = fs.readFileSync(path.join(pluginDir, '.claude-plugin/icon.png'));
  assert.equal(iconBuf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'icon.png must be a valid PNG');
  const iconW = iconBuf.readUInt32BE(16);
  const iconH = iconBuf.readUInt32BE(20);
  assert.equal(iconW, iconH, 'icon.png must be square');
  assert.ok(iconW >= 512 && iconW <= 2048, `icon.png width ${iconW} out of 512..2048 range`);
  assert.ok(iconBuf.length < 2 * 1024 * 1024, 'icon.png must be under 2 MB');

  const mcpCfg = JSON.parse(fs.readFileSync(path.join(pluginDir, '.mcp.json'), 'utf8'));
  assert.deepEqual(mcpCfg.mcpServers['drive-ski'], {
    type: 'http',
    url: 'https://drive.ski/mcp/readonly',
  });
  for (const kw of ['skiing', 'beaver-creek', 'first-chair', 'road-conditions', 'return-traffic', 'winter-driving', 'front-range']) {
    assert.ok(Array.isArray(pluginJson.keywords) && pluginJson.keywords.includes(kw), `plugin.json missing keyword ${kw}`);
  }

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const mcpManifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp/manifest.json'), 'utf8'));
  const marketplace = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude-plugin/marketplace.json'), 'utf8'));
  assert.equal(marketplace.plugins[0].source, './plugins/drive-ski');
  assert.equal(pluginJson.version, pkg.version, 'Claude plugin.json version must match package.json');
  assert.equal(pluginJson.version, mcpManifest.serverInfo.version, 'Claude plugin.json version must match mcp/manifest.json');
  assert.equal(marketplace.plugins[0].version, pkg.version, 'marketplace.json plugin version must match package.json');

  const textFiles = [
    '.claude-plugin/plugin.json',
    '.mcp.json',
    'README.md',
    'skills/colorado-ski-traffic/SKILL.md',
    'commands/ski-drive.md',
  ];
  const forbidden = [
    /\u2014/,
    /&mdash;/i,
    /thomasset/i,
    /\bpoplar\b/i,
    /\$[A-Z][A-Z0-9_]{2,}/,
    /\b(curl|wget|npx|npm|pnpm|yarn|pip|brew)\b/i,
    /\.mcp\.json|CLAUDE\.md|settings\.json|SessionStart|--allowedTools/i,
    /\bicon\.png\b.*\b(sh|bash|exec|run)\b/i,
  ];
  for (const rel of textFiles) {
    const text = fs.readFileSync(path.join(pluginDir, rel), 'utf8');
    assert.ok(Buffer.byteLength(text, 'utf8') < 16 * 1024, `${rel} exceeds 16 KB`);
    for (const rx of forbidden) {
      assert.equal(rx.test(text), false, `Forbidden pattern ${rx} matched in plugins/drive-ski/${rel}`);
    }
    if (rel.startsWith('skills/') || rel.startsWith('commands/')) {
      assert.equal(/https?:\/\//i.test(text), false, `Web address found in ${rel}`);
    }
  }

  // OpenAI ChatGPT Apps prerequisites: Terms of Service + light-mode 512x512 square PNG icon
  const termsHtml = fs.readFileSync(path.join(ROOT, 'terms.html'), 'utf8');
  assert.match(termsHtml, /<link rel="canonical" href="https:\/\/drive\.ski\/terms\.html"/);
  assert.match(termsHtml, /Terms of Service/);
  assert.equal(/\u2014|&mdash;|thomasset/i.test(termsHtml), false);

  const lightIconBuf = fs.readFileSync(path.join(ROOT, 'icons/icon-512-light.png'));
  assert.equal(lightIconBuf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(lightIconBuf.readUInt32BE(16), 512);
  assert.equal(lightIconBuf.readUInt32BE(20), 512);
});

test('multi-region hydration supports California Tahoe two-sided basin, ascending I-80 ribbon, Caltrans R-1/R-2/R-3, and metric units without breaking CO', () => {
  const caRegion = {
    region_id: 'ca',
    name: 'California: Lake Tahoe & I-80 Donner Corridor',
    short_name: 'California · Tahoe',
    subdomain: 'ca.drive.ski',
    aliases: ['ca', 'california', 'tahoe'],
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
      default_catchment: 'west_slope',
      corridors: {
        'I-80': { to_mountain: 'EB', from_mountain: 'WB', to_mountain_mp_descending: false },
        'US-50': { to_mountain: 'EB', from_mountain: 'WB', to_mountain_mp_descending: false },
        'SR-89': { to_mountain: 'SB', from_mountain: 'NB', to_mountain_mp_descending: true },
      },
    },
    corridor_landmarks: {
      'I-80': [
        { mp: 119, name: 'Auburn' },
        { mp: 145, name: 'Baxter', preferred_mid: true },
        { mp: 174, name: 'Donner Summit', preferred_mid: true },
        { mp: 185, name: 'Truckee' },
        { mp: 201, name: 'Floriston' },
      ],
    },
  };
  const caHubs = [
    { id: 'sacramento', label: 'Sacramento', short: 'Sacramento', lat: 38.5816, lon: -121.4944 },
    { id: 'sf', label: 'San Francisco', short: 'SF', lat: 37.7749, lon: -122.4194 },
    { id: 'reno', label: 'Reno', short: 'Reno', lat: 39.5296, lon: -119.8138 },
  ];
  const caResorts = [
    { slug: 'palisades', name: 'Palisades Tahoe', corridor_id: 'I-80' },
    { slug: 'northstar', name: 'Northstar California', corridor_id: 'I-80' },
  ];

  try {
    // 1. CO index.json without coverage_bounds keeps full CO resort coverage (never shrinks to Front Range grid)
    setRegionConfig({ region_id: 'co', bounds: { lat_min: 38.76, lat_max: 40.64, lon_min: -105.36, lon_max: -104.6 } });
    assert.equal(isInRegionBounds(39.4802, -106.0667), true, 'CO Breckenridge must stay inside CO coverage bounds');
    assert.equal(shortCorridorGroup('Breckenridge -> I-70 EB'), 'Going Home');
    assert.equal(shortCorridorGroup('I-70 EB'), 'Going Home');

    // 2. Hydrate California / Tahoe
    setRegionConfig(caRegion, caHubs, caResorts);
    assert.equal(getRegionConfig().region_id, 'ca');
    assert.equal(getRegionTimezone(), 'America/Los_Angeles');
    assert.equal(getRegionHubs().length, 3);
    const sacHash = getRegionDefaultGeohash();
    const renoHash = getRegionHubs().find((h) => h.id === 'reno').geohash;

    // Bounds & geohash validation
    assert.equal(isInRegionBounds(38.5816, -121.4944), true);
    assert.equal(isInRegionBounds(39.1969, -120.2357), true);
    assert.equal(isInRegionBounds(39.7392, -104.9903), false, 'Denver must be outside CA coverage');
    assert.equal(isInRegionGeohash(sacHash), true);
    assert.equal(isInRegionGeohash('9xj64f'), false);

    // Dynamic resort slugs & semantic direction URLs
    assert.equal(normalizeResortSlug('Palisades Tahoe'), 'palisades');
    assert.equal(normalizeDirection('up'), 'to_mountain');
    assert.equal(normalizeDirection('home'), 'from_mountain');
    assert.deepEqual(parseRouteUrl(`?palisades/to_mountain/${sacHash}`), {
      resort: 'palisades', dir: 'to_mountain', geohash: sacHash, date: null,
    });
    assert.equal(
      buildShortPath({ resort: 'palisades', dir: 'to_mountain', geohash: sacHash }),
      `?palisades/to_mountain/${sacHash}`,
    );

    // Places search uses CA/NV zip_ranges and strips CA/NV state tokens
    const caPlaces = {
      p: [
        ['95814', 'Sacramento', sacHash],
        ['Sacramento', 'City', sacHash],
        ['Reno', 'City', renoHash],
      ],
    };
    assert.equal(searchLocalPlaces(caPlaces, '123 Capitol Mall, Sacramento, CA 95814')[0].label, '95814');
    assert.equal(searchLocalPlaces(caPlaces, '456 Virginia St, Reno, NV')[0].label, 'Reno');

    // Widened shortRouteLabel highway prefixes
    assert.equal(shortRouteLabel('CA-88 Carson Pass'), 'CA-88');
    assert.equal(shortRouteLabel('SR-89 Truckee River'), 'SR-89');
    assert.equal(shortRouteLabel('NV-431 Mt Rose'), 'NV-431');
    assert.equal(shortRouteLabel('UT-210 Little Cottonwood'), 'UT-210');
    assert.equal(shortRouteLabel('HWY-99 Sea to Sky'), 'HWY-99');

    // Two-sided Tahoe basin: Sacramento -> I-80 EB liveCorridor; Reno -> I-80 WB liveCorridor
    const tahoeFeeders = {
      bounds: { lat_min: 38.5, lat_max: 39.6, lon_min: -121.6, lon_max: -119.7, step_deg: 1.1, rows: 2, cols: 2 },
      gateways: [
        { id: 'g_i80_applegate', short: 'I-80 Donner EB' },
        { id: 'g_i80_floriston', short: 'I-80 Reno WB' },
      ],
      places: caHubs,
      // (0,0) SW=Sacramento: Applegate 45m, Floriston 180m; (1,1) NE=Reno: Applegate 140m, Floriston 25m
      dur_min: [45, 180, 90, 120, 60, 160, 140, 25],
      dist_km: [70, 260, 130, 180, 90, 230, 210, 35],
    };
    const palisadesFeed = {
      schema_version: '2.0',
      generated_at_utc: '2026-12-16T14:00:00Z',
      local_time: '2026-12-16 06:00 PST',
      resort: {
        slug: 'palisades',
        name: 'Palisades Tahoe',
        short: 'Palisades',
        corridor_id: 'I-80',
        lift_open: '09:00',
        lift_close: '16:00',
        park_to_lift_min: 15,
        data_provenance: { data_quality: 'high' },
      },
      active_alerts: [],
      live_corridor: {
        wb: {
          status: 'SLOW',
          has_closure: false,
          coverage_pct: 90,
          freshness_s: 60,
          operational_controls: { chain_control_level: 'R-2' },
          worst_stretches: [
            { mp_from: 119, mp_to: 155, status: 'FLOWING', mean_speed_mph: 62, min_speed_mph: 58 },
            { mp_from: 155, mp_to: 185, status: 'SLOW', mean_speed_mph: 32, min_speed_mph: 24 },
          ],
          incidents: [
            { type: 'Caltrans R-2 Chain Control', mp: 160, end_mp: 182, is_closure: false },
          ],
        },
        eb: {
          status: 'FLOWING',
          has_closure: false,
          coverage_pct: 85,
          freshness_s: 60,
          worst_stretches: [
            { mp_from: 185, mp_to: 201, status: 'FLOWING', mean_speed_mph: 64, min_speed_mph: 60 },
          ],
          incidents: [],
        },
        trip_directions: {
          to_mountain: { key: 'wb', compass: 'EB', status: 'SLOW' },
          from_mountain: { key: 'eb', compass: 'WB', status: 'FLOWING' },
          catchments: {
            west_slope: {
              to_mountain: { key: 'wb', compass: 'EB', status: 'SLOW' },
              from_mountain: { key: 'eb', compass: 'WB', status: 'FLOWING' },
            },
            reno_carson: {
              to_mountain: { key: 'eb', compass: 'WB', status: 'FLOWING' },
              from_mountain: { key: 'wb', compass: 'EB', status: 'SLOW' },
            },
          },
        },
      },
      route_days: [
        {
          date: '2026-12-16',
          day_label: 'Wed Dec 16',
          horizon_days: 0,
          day_kind: 'weekday',
          to_mountain: {
            g_i80_applegate: {
              route: 'I-80 Donner EB',
              compass: 'eb',
              dist_m: 120000,
              hours: [
                { h: 6, m_s: 5400, lo_s: 5000, hi_s: 6200, d_m: 15, st: 'SLOW', cl: false, cf: 80, sn: 6, tc: -3, r: 'R-2 chain control', past: false },
                { h: 7, m_s: 6000, lo_s: 5500, hi_s: 7000, d_m: 25, st: 'SLOW', cl: false, cf: 78, sn: 6, tc: -3, r: 'R-2 chain control', past: false },
              ],
            },
            g_i80_floriston: {
              route: 'I-80 Reno WB',
              compass: 'wb',
              dist_m: 55000,
              hours: [
                { h: 6, m_s: 2400, lo_s: 2200, hi_s: 2700, d_m: 0, st: 'OPEN', cl: false, cf: 85, sn: 0, tc: -2, r: 'clear', past: false },
                { h: 7, m_s: 2500, lo_s: 2300, hi_s: 2800, d_m: 2, st: 'OPEN', cl: false, cf: 85, sn: 0, tc: -2, r: 'clear', past: false },
              ],
            },
          },
        },
      ],
    };

    const vmSac = buildTripViewModel({ resortFeed: palisadesFeed, feeders: tahoeFeeders, geohash: sacHash, dir: 'to_mountain' });
    const vmReno = buildTripViewModel({ resortFeed: palisadesFeed, feeders: tahoeFeeders, geohash: renoHash, dir: 'to_mountain' });
    assert.equal(vmSac.liveCompass, 'eb');
    assert.equal(vmSac.liveCorridor.status, 'SLOW');
    assert.equal(vmReno.liveCompass, 'wb');
    assert.equal(vmReno.liveCorridor.status, 'FLOWING');

    // Ascending I-80 EB ribbon renders Auburn (MP 119) on left -> Truckee (MP 185) on right with R-2 overlay
    const segSac = buildCorridorSegments(vmSac.liveCorridor, vmSac.resort, 'to_mountain', { compass: vmSac.liveCompass });
    assert.equal(segSac.dirLabel, 'Eastbound');
    assert.equal(segSac.leftLabel, 'Auburn (MP 119)');
    assert.equal(segSac.rightLabel, 'Truckee (MP 185)');
    assert.equal(segSac.ribbon[0].mpLo, 119);
    assert.match(segSac.tractionLabel, /R-2 chain control · MP 160-182/);

    // Reno WB approach flips to descending (Floriston MP 201 on left -> Truckee MP 185 on right)
    const segReno = buildCorridorSegments(vmReno.liveCorridor, vmReno.resort, 'to_mountain', { compass: vmReno.liveCompass });
    assert.equal(segReno.dirLabel, 'Westbound');
    assert.equal(segReno.leftLabel, 'Floriston (MP 201)');
    assert.equal(segReno.rightLabel, 'Truckee (MP 185)');

    // Caltrans R-2 & R-3 pills in why_sheet.js
    const pillsSac = extractRoadPills(vmSac, vmSac.hourly[0]);
    assert.ok(pillsSac.some((p) => p.kind === 'chain_control' && /R-2: Chains or 4WD\/AWD/.test(p.text)));

    // Observed actuals scope uses I-80 (never I-70!) and respects to_mountain causality
    assert.equal(formatActualScopeSuffix('trunk', 'settled'), 'I-80 actual');
    assert.equal(formatActualScopeSuffix('cv_cam', 'settled'), 'actual');
    assert.equal(formatActualScopeNote('cv_cam'), 'I-80 radar + cameras');
    assert.equal(formatActualScopeNote('trunk', 15), 'I-80 + 15% spur est.');
    const preGw = resolveObservedActual({
      dir: 'to_mountain',
      hour: 6,
      feederS: 3600,
      row: { past: true, act_s: 4000, act_st: 'settled', act_scope: 'trunk' },
      feedNowMin: 390,
    });
    assert.equal(preGw.actualS, null, 'to_mountain pre-gateway causality must suppress actual');

    // Receipts do NOT misclassify Eastbound Going-Up trips on I-80 as Going Home
    assert.equal(shortCorridorGroup('I-80 EB -> Palisades', 'to_mountain'), 'I-80 → Palisades');
    assert.equal(shortCorridorGroup('I-80 EB -> Palisades'), 'I-80 → Palisades');
    assert.equal(shortCorridorGroup('Palisades -> I-80 WB', 'from_mountain'), 'Going Home');
    assert.equal(shortTripTitle('I-80 EB -> Palisades', '7:00 AM', 'to_mountain'), 'Palisades · 7 AM');

    const rcSub = { textContent: '' };
    const rcBody = { innerHTML: '', querySelectorAll: () => [] };
    renderReceiptsSheetContent({
      rangeBtn: { textContent: '', setAttribute: () => {}, onclick: null },
      subEl: rcSub,
      bodyEl: rcBody,
      receipts: { local_time: '2026-12-16 14:00 PST', summary: {}, graded_receipts: [] },
    });
    assert.equal(rcSub.textContent, 'Locked calls vs. I-80 radar & cameras');
    assert.match(rcBody.innerHTML, /I-80 radar &amp; cameras/);

    // Timezone respected in analytics.js and live_refresh.js (UTC 07:30 -> 23:30 prev day PST vs 00:30 same day MST)
    const utcMs = Date.parse('2026-12-16T07:30:00Z');
    assert.equal(getMountainClockParts(utcMs).used_date_mt, '2026-12-15');
    const storeMap = new Map();
    const fakeStore = { getItem: (k) => storeMap.get(k) ?? null, setItem: (k, v) => storeMap.set(k, v) };
    buildEarlyBouncePayload({ events: [{ event: 'session_start', properties: {} }], nowMs: utcMs, localStore: fakeStore, sessionStore: fakeStore });
    assert.equal(JSON.parse(storeMap.get('drive_ski_analytics_v1')).lastVisitDay, '2026-12-15');

    // Metric unit_system formatting
    setRegionConfig({ ...caRegion, region_id: 'bc', unit_system: 'metric' }, caHubs, caResorts);
    assert.equal(formatTemp(-4), '-4°C');
    assert.equal(formatSpeed(60), '97 km/h');
    assert.equal(formatSnowLabel(20), 'Heavy snow (2.0 cm/hr)');
  } finally {
    resetRegionConfig();
  }
});

test('js/core/region.js hydrates synchronously from globalThis.__dsRegion on module boot', async () => {
  const prev = globalThis.__dsRegion;
  try {
    globalThis.__dsRegion = {
      region: {
        region_id: 'ca',
        short_name: 'California · Tahoe',
        timezone: 'America/Los_Angeles',
        default_resort: 'palisades',
        default_hub: 'sacramento',
        primary_corridor: 'I-80',
        coverage_bounds: { lat_min: 37.1, lat_max: 39.75, lon_min: -122.65, lon_max: -119.45 },
      },
      hubs: [{ id: 'sacramento', label: 'Sacramento', short: 'Sacramento', lat: 38.5816, lon: -121.4944 }],
    };
    const booted = await import('../js/core/region.js?boot_test=1');
    assert.equal(booted.getRegionConfig().region_id, 'ca');
    assert.equal(booted.getRegionTimezone(), 'America/Los_Angeles');
    assert.equal(booted.getRegionDefaultResort(), 'palisades');
    assert.equal(booted.isInRegionBounds(38.5816, -121.4944), true);
    assert.equal(booted.isInRegionBounds(39.7392, -104.9903), false);
    booted.resetRegionConfig();
  } finally {
    if (prev === undefined) delete globalThis.__dsRegion;
    else globalThis.__dsRegion = prev;
  }
});

test('service worker strips Server-Timing header from cached navigation responses before cache.put', async () => {
  const swSrc = fs.readFileSync(path.join(ROOT, 'sw.js'), 'utf8');
  const listeners = {};
  const stores = new Map();
  const origin = 'https://ca.drive.ski';
  const toKey = (reqOrUrl) => new URL(typeof reqOrUrl === 'string' ? reqOrUrl : reqOrUrl.url, origin).href;
  const openStore = (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const map = stores.get(name);
    return { put: async (k, v) => { map.set(toKey(k), v); } };
  };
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
    fetch: async () =>
      new Response('<html><body>ok</body></html>', {
        status: 200,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Server-Timing': 'geo;desc="US-CA"',
        },
      }),
    self: {
      location: { origin },
      skipWaiting: () => Promise.resolve(),
      clients: { claim: () => Promise.resolve() },
      addEventListener: (type, fn) => { listeners[type] = fn; },
    },
  };
  vm.runInNewContext(swSrc, sandbox);

  let respP = null;
  const waits = [];
  listeners.fetch({
    request: { url: `${origin}/?palisades/to_mountain/9qce2x`, method: 'GET', mode: 'navigate', cache: 'default' },
    respondWith: (p) => { respP = p; },
    waitUntil: (p) => { waits.push(p); },
  });
  const liveRes = await respP;
  await Promise.all(waits);
  assert.equal(liveRes.headers.get('server-timing'), 'geo;desc="US-CA"', 'live response keeps Server-Timing');
  const ver = swSrc.match(/const ASSET_VERSION = '(\d+)';/)[1];
  const cachedNav = stores.get(`drive-ski-shell-v${ver}`).get(`${origin}/`);
  assert.ok(cachedNav, 'navigation response must be cached under stripped key');
  assert.equal(cachedNav.headers.has('server-timing'), false, 'cached navigation MUST strip Server-Timing');
});

test('js/sheets/feedback.js buildFeedbackRequestPayload trims inputs, omits blank email, and filters context keys', async () => {
  const { buildFeedbackRequestPayload } = await import('../js/sheets/feedback.js');
  const anon = buildFeedbackRequestPayload({
    message: '  Eldora time looked 10m optimistic  ',
    contactEmail: '   ',
    website: '',
    context: { region: 'co', resort: 'eldora', direction: 'wb', origin_geohash: '9xj5ss', raw_secret: 'drop' },
  });
  assert.equal(anon.message, 'Eldora time looked 10m optimistic');
  assert.equal(anon.contact_email, undefined);
  assert.deepEqual(anon.context, { region: 'co', resort: 'eldora', direction: 'wb', origin_geohash: '9xj5ss' });

  const withEmail = buildFeedbackRequestPayload({
    message: 'Missing town: Niwot',
    contactEmail: ' rider@example.com ',
  });
  assert.equal(withEmail.contact_email, 'rider@example.com');

  // Blank or undefined region must be omitted so Edge worker host-region wins (never hardcode 'co')
  const omittedRegion = buildFeedbackRequestPayload({
    message: 'I-80 chain control timing',
    context: { region: undefined, resort: 'palisades' },
  });
  assert.equal('region' in omittedRegion.context, false);
  assert.equal(omittedRegion.context.resort, 'palisades');

  // app.js must read getRegionConfig()?.region_id (never .id || 'co')
  const appSrc = fs.readFileSync(new URL('../js/app.js', import.meta.url), 'utf8');
  assert.match(appSrc, /region:\s*getRegionConfig\(\)\?\.region_id\b/);
  assert.doesNotMatch(appSrc, /getRegionConfig\(\)\.id\b/);

  // Active CA region config exposes region_id === 'ca' and flows into feedback request payload
  const { setRegionConfig, getRegionConfig, resetRegionConfig } = await import('../js/core/region.js');
  try {
    setRegionConfig({ region_id: 'ca', name: 'California Tahoe', short_name: 'Tahoe', subdomain: 'ca.drive.ski' });
    const caPayload = buildFeedbackRequestPayload({
      message: 'Donner Pass delay',
      context: { region: getRegionConfig()?.region_id, resort: 'palisades' },
    });
    assert.equal(caPayload.context.region, 'ca');
  } finally {
    resetRegionConfig();
  }
});

test('resort ops_context: lot cascade shifts past cutoff, terse events/wind/snow cues abstain honestly, and Why renders Mountain & Parking', async () => {
  const { resolveLotForArrival, resolveOpsCueForDate } = await import('../js/view_model.js');
  const opsCtx = {
    daily_events: [
      { title: 'U.S. Grand Prix', category: 'competition', impact: 'high', note: 'Super Pipe finals · busier Center Village', start_date: '2026-12-16', end_date: '2026-12-20' },
    ],
    wind_hold: { observed_state: null, expected_risk: 'HIGH', max_gust_ms: 20.6 },
    snow_check: { forecast_snow_24h_m: 0.20, confirmed_morning_snow_m: 0.18, status: 'CONFIRMED_POWDER', source: 'usda_snotel' },
    lot_cascade: [
      { stage: 1, lot_name: 'Alpine Lot', portal_id: 'east_village', transit_mode: 'walk_or_shuttle', fee_tier: 'free', access_min: 24, typical_cutoff: '08:10' },
      { stage: 2, lot_name: 'Far East Lot', portal_id: 'east_village', transit_mode: 'shuttle', fee_tier: 'free', access_min: 35 },
    ],
    vms_parking_alert: null,
    calibration: { status: 'INSUFFICIENT_DATA', sample_days: 0 },
  };

  // Lot cascade stays Stage 1 on quiet weekday or before cutoff; shifts to Stage 2 past 08:10 on weekend
  const early = resolveLotForArrival(opsCtx, 7.8, { demandTier: 'normal_weekend', fallbackAccessMin: 24 });
  assert.equal(early.shifted, false);
  assert.equal(early.lotName, 'Alpine Lot');

  const lateWkdy = resolveLotForArrival(opsCtx, 8.5, { demandTier: 'quiet_weekday', fallbackAccessMin: 24 });
  assert.equal(lateWkdy.shifted, false);

  const lateWknd = resolveLotForArrival(opsCtx, 8.5, { demandTier: 'normal_weekend', fallbackAccessMin: 24 });
  assert.equal(lateWknd.shifted, true);
  assert.equal(lateWknd.lotName, 'Far East Lot');
  assert.equal(lateWknd.accessMin, 35);
  assert.equal(lateWknd.deltaMin, 11);

  // Today with HIGH wind hold prioritizes terse wind warning; Tomorrow suppresses today's wind and shows Event
  const todayOps = resolveOpsCueForDate(opsCtx, '2026-12-18', { isToday: true, activeLot: early });
  assert.equal(todayOps.cue.text, 'Wind hold risk · 46 mph gusts');
  assert.equal(todayOps.cue.tone, 'warn');

  const tmwOps = resolveOpsCueForDate(opsCtx, '2026-12-19', { isToday: false, activeLot: early });
  assert.equal(tmwOps.cue.text, 'Event: U.S. Grand Prix');
  assert.equal(tmwOps.cue.tone, 'neutral');

  const afterEvOps = resolveOpsCueForDate(opsCtx, '2026-12-22', { isToday: false, activeLot: early });
  assert.equal(afterEvOps.cue, null);

  // Confirmed powder shows when no wind/event overrides; underperformed flags busted storm
  const powOps = resolveOpsCueForDate(
    { ...opsCtx, daily_events: [], wind_hold: { expected_risk: 'NONE', max_gust_ms: 5.0 } },
    '2026-12-18',
    { isToday: true },
  );
  assert.equal(powOps.cue.text, 'Confirmed 7" snow');
  assert.equal(powOps.cue.tone, 'ok');

  // buildHeroJourney reflects Stage 2 access minutes past cutoff
  const fakeVm = {
    dir: 'wb',
    origin: { displayLabel: 'Denver', geohash: '9xj64u' },
    date: { key: 'today', date: '2026-12-18', shortLabel: 'Today' },
    resort: {
      slug: 'copper', name: 'Copper', short: 'Copper', corridorId: 'I-70',
      liftOpen: '09:00', parkToLiftMin: 24, demandTier: 'normal_weekend',
      lotCutoffLocal: '08:10', parkToLiftNote: 'walk', opsContext: opsCtx,
    },
    hourly: [{ hour: 7, durationS: 5400, delayMin: 10, past: false, closed: false }],
  };
  const journey = buildHeroJourney(fakeVm, fakeVm.hourly[0]); // 7:00 + 1h30m = 8:30 lot (> 8:10 cutoff!)
  assert.equal(journey.midText, '+35m lot/shuttle');
  assert.equal(journey.activeLot.lotName, 'Far East Lot');

  // Why sheet renders actionable Mountain & Parking facts cleanly (no noisy walk-time table)
  const titleEl = { textContent: '' };
  const subEl = { textContent: '' };
  const bodyEl = { innerHTML: '', querySelector: () => null };
  renderWhySheetContent({ titleEl, subEl, bodyEl, vm: fakeVm, activePt: fakeVm.hourly[0] });
  assert.match(bodyEl.innerHTML, /Mountain &amp; Parking/);
  assert.match(bodyEl.innerHTML, /U\.S\. Grand Prix/);
  assert.match(bodyEl.innerHTML, /46 mph gusts/);
  assert.match(bodyEl.innerHTML, /~35m via Far East Lot \(shuttle\)/);
  assert.doesNotMatch(bodyEl.innerHTML, /Before 8:10 AM:/);

  // Quiet day with no events/wind/snow/VMS omits Mountain & Parking card entirely
  const quietBody = { innerHTML: '', querySelector: () => null };
  const quietVm = {
    ...fakeVm,
    resort: {
      ...fakeVm.resort,
      opsContext: { ...opsCtx, daily_events: [], wind_hold: { expected_risk: 'NONE', max_gust_ms: 5.0 }, snow_check: { status: 'UNCONFIRMED' } },
    },
  };
  renderWhySheetContent({ titleEl, subEl, bodyEl: quietBody, vm: quietVm, activePt: quietVm.hourly[0] });
  assert.doesNotMatch(quietBody.innerHTML, /Mountain &amp; Parking/);

  // Stage-aware lot cascade silently drives selectSkiDayWindow when overflow pushes lift arrival late
  const { selectSkiDayWindow } = await import('../js/uncertainty.js');
  const lateHourly = [
    { hour: 6.5, durationS: 5700, delayMin: 10, past: false, closed: false }, // lot 8:05 -> Alpine +24m -> lift 8:29 (on time for 8:30)
    { hour: 7, durationS: 5400, delayMin: 5, past: false, closed: false },    // lot 8:30 -> flat +24m = 8:54, Far East +35m = 9:05 (late!)
  ];
  const selNoOps = selectSkiDayWindow(lateHourly, {
    dir: 'wb', liftOpen: '08:40', liftClose: '16:00', hasEveningTown: false, isToday: false,
    parkToLiftMin: 24, demandTier: 'normal_weekend', opsContext: null,
  });
  const selWithOps = selectSkiDayWindow(lateHourly, {
    dir: 'wb', liftOpen: '08:40', liftClose: '16:00', hasEveningTown: false, isToday: false,
    parkToLiftMin: 24, demandTier: 'normal_weekend', opsContext: opsCtx,
  });
  assert.equal(selNoOps.best.hour, 7, 'without lot cascade, faster 7:00 drive wins');
  assert.equal(selWithOps.best.hour, 6.5, 'with Far East overflow (+11m), solver pulls departure before 8:10 cutoff');

  // Parity when parkToLiftMin exceeds raw stage access_min, strict wind enum clamping, and honest VMS cue
  const { normalizeWindHoldRisk } = await import('../js/view_model.js');
  assert.equal(normalizeWindHoldRisk('MODERATE'), 'NONE');
  assert.equal(normalizeWindHoldRisk('elevated'), 'ELEVATED');
  const peakFloor = resolveLotForArrival(opsCtx, 8.5, { demandTier: 'high_demand_peak', fallbackAccessMin: 40 });
  assert.equal(peakFloor.effectiveAccessMin, 40);
  assert.equal(peakFloor.primaryDisplayMin, 40);
  assert.equal(peakFloor.overflowDisplayMin, 40);

  // Quiet-day parity when raw stage-1 access_min (24) exceeds resort quiet parkToLiftMin (17)
  const quietParity = resolveLotForArrival(opsCtx, 7.8, { demandTier: 'quiet_weekday', fallbackAccessMin: 17 });
  assert.equal(quietParity.shifted, false);
  assert.equal(quietParity.effectiveAccessMin, 17);
  assert.equal(quietParity.primaryDisplayMin, 17);

  const vmsNonFull = resolveOpsCueForDate(
    { ...opsCtx, daily_events: [], wind_hold: { expected_risk: 'UNKNOWN' }, vms_parking_alert: 'LOVELAND PASS CLOSED' },
    '2026-12-18',
    { isToday: true },
  );
  assert.equal(vmsNonFull.windRisk, 'NONE');
  assert.equal(vmsNonFull.cue.text, 'Highway sign: LOVELAND PASS CLOSED');
  assert.doesNotMatch(vmsNonFull.cue.text, /lot full/i);
});

test('midday zero-past-time invariant, Eldora 2pm closing laps, inverted-U parking turnover, and afternoon laps golden window', () => {
  const turnoverProfile = {
    wkdy: { 10: 0.96, 11: 1.0, 12: 0.95, 13: 0.82, 14: 0.59, 15: 0.27, 16: 0.1 },
    wknd: { 10: 0.94, 11: 0.99, 12: 1.0, 13: 0.94, 14: 0.82, 15: 0.61, 16: 0.39 },
    peak_hr_wkdy: 11,
    peak_hr_wknd: 12,
    reopen_rel_occ: 0.92,
    clear_rel_occ: 0.80,
    corral_relief_max_min: 4,
    boot_floor_min: 8,
    source: 'cdot_otis',
  };
  const eldoraAccessProfile = {
    quiet_weekday_min: 17,
    normal_weekend_min: 25,
    high_demand_min: 28,
    lot_cutoff_weekend_local: '08:15',
    lot_cutoff_peak_local: '07:50',
    parking_turnover: turnoverProfile,
  };
  const eldoraOps = {
    lot_cascade: [
      { stage: 1, lot_name: 'Elk / Moose Central', portal_id: 'alpenglow_base', transit_mode: 'walk', fee_tier: 'hov_preferred', access_min: 17, walk_m: 220, typical_cutoff: '08:15' },
      { stage: 2, lot_name: 'Fox / North SOV', portal_id: 'alpenglow_base', transit_mode: 'walk', fee_tier: 'paid_sov', access_min: 28, walk_m: 540 },
    ],
    parking_turnover: turnoverProfile,
    vms_parking_alert: null,
  };
  const mkSlot = (h, durMin, delayMin = 0, extra = {}) => ({
    hour: h,
    label: `${h % 12 || 12}:00 ${h >= 12 ? 'PM' : 'AM'}`,
    shortAxis: `${h % 12 || 12}${h >= 12 ? 'p' : 'a'}`,
    durationS: durMin * 60,
    curveForecastS: durMin * 60,
    durationHuman: formatDurationHuman(durMin * 60),
    delayMin,
    loS: Math.max(1200, (durMin - 3) * 60),
    hiS: (durMin + 6) * 60,
    upBoundMin: 6,
    dnBoundMin: 3,
    route: 'CO-119',
    routeShort: 'CO-119',
    past: false,
    closed: false,
    status: delayMin >= 33 ? 'CONGESTED' : delayMin >= 15 ? 'SLOW' : 'OPEN',
    ...extra,
  });

  // 1. Legacy 5..11 WB at 11:30 AM: NEVER returns past 11:00 AM
  const legacyWb = [5, 6, 7, 8, 9, 10, 11].map((h) => mkSlot(h, 85, 0, { past: h < 11 }));
  const legacySolved = selectSkiDayWindow(legacyWb, {
    dir: 'wb', liftOpen: '09:00', liftClose: '16:00', hasEveningTown: true, isToday: true,
    parkToLiftMin: 24, minDepartHr: 11.5,
  });
  assert.equal(legacySolved.pastWindow, true);
  assert.equal(legacySolved.best, null);
  assert.equal(
    resolveDefaultActiveHour({ hourly: legacyWb, bestHour: 11, pastWindow: false, goldenWindows: [], minDepartHr: 11.5 }),
    null,
  );

  // 2. Extended 5..14 WB: midday/afternoon departures stay LIVE (never judgmentally marked pastWindow)
  const eldoraWbToday = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((h) => mkSlot(h, 35, 0, { past: h < 13 }));
  const eld115 = selectSkiDayWindow(eldoraWbToday, {
    dir: 'wb', liftOpen: '09:00', liftClose: '16:00', hasEveningTown: false, isToday: true,
    parkToLiftMin: 17, accessProfile: eldoraAccessProfile, opsContext: eldoraOps, isWeekend: false, minDepartHr: 13.25,
  });
  assert.equal(eld115.pastWindow, false);
  const eld115Wins = computeGoldenWindows(eldoraWbToday, {
    dir: 'wb', liftOpen: '09:00', liftClose: '16:00', hasEveningTown: false, parkToLiftMin: 17,
    demandTier: 'quiet_weekday', accessProfile: eldoraAccessProfile, opsContext: eldoraOps, isWeekend: false, minDepartHr: 13.25,
  });
  assert.equal(eld115Wins.length, 1);
  assert.equal(eld115Wins[0].subkind, 'afternoon_laps');
  assert.equal(eld115Wins[0].turnoverOpen, true);
  assert.ok(eld115Wins[0].peakHr >= 13.25, `Afternoon laps peak must never fall before minDepartHr 13.25, got ${eld115Wins[0].peakHr}`);

  const eld145 = selectSkiDayWindow(eldoraWbToday, {
    dir: 'wb', liftOpen: '09:00', liftClose: '16:00', hasEveningTown: false, isToday: true,
    parkToLiftMin: 17, accessProfile: eldoraAccessProfile, opsContext: eldoraOps, isWeekend: false, minDepartHr: 13.75,
  });
  assert.equal(eld145.pastWindow, false, '1:45 PM Boulder->Eldora stays live without judging remaining slope time');
  assert.ok(eld145.best);

  // Noon Denver->Beaver Creek (1h54m drive) stays live at 12:15 PM for afternoon skiing
  const bcWbNoon = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((h) => mkSlot(h, 114, 0, { past: h < 12 }));
  const bcNoon = selectSkiDayWindow(bcWbNoon, {
    dir: 'wb', liftOpen: '09:00', liftClose: '16:00', hasEveningTown: true, isToday: true,
    parkToLiftMin: 34, minDepartHr: 12.25,
  });
  assert.equal(bcNoon.pastWindow, false, 'Noon Denver->Beaver Creek must stay live');
  assert.equal(bcNoon.best.hour, 12);

  // Late WB arrival after lift close renders neutral Depart->Arrive without amber "after 9:00" warning
  const lateArrivalJourney = buildHeroJourney(
    {
      dir: 'wb',
      date: { date: '2026-12-21', key: 'today', dayKind: 'weekday', isHoliday: false },
      resort: { liftOpen: '09:00', liftClose: '16:00', parkToLiftMin: 34 },
    },
    mkSlot(14, 119, 5),
  );
  assert.equal(lateArrivalJourney.tone, 'ok');
  assert.equal(lateArrivalJourney.step1Label, 'Depart');
  assert.equal(lateArrivalJourney.step2Label, 'Arrive');
  assert.doesNotMatch(lateArrivalJourney.refText, /after 9:00/i);

  // 3. Final-hour zero-past-time checks: 2:30 PM WB, 5:30 PM EB day-area, 7:30 PM EB town
  const wb230 = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((h) => mkSlot(h, 35, 0, { past: h < 14 }));
  assert.equal(
    selectSkiDayWindow(wb230, { dir: 'wb', liftOpen: '09:00', liftClose: '16:00', hasEveningTown: false, isToday: true, minDepartHr: 14.5 }).pastWindow,
    true,
  );
  const ebDay530 = [12, 13, 14, 15, 16, 17].map((h) => mkSlot(h, 40, 0, { past: h < 17 }));
  assert.equal(
    selectSkiDayWindow(ebDay530, { dir: 'eb', liftOpen: '09:00', liftClose: '16:00', hasEveningTown: false, isToday: true, minDepartHr: 17.5 }).pastWindow,
    true,
  );
  const ebTown730 = [12, 13, 14, 15, 16, 17, 18, 19].map((h) => mkSlot(h, 90, 0, { past: h < 19 }));
  assert.equal(
    selectSkiDayWindow(ebTown730, { dir: 'eb', liftOpen: '09:00', liftClose: '16:00', hasEveningTown: true, isToday: true, minDepartHr: 19.5 }).pastWindow,
    true,
  );
  // Closed trailing slot edge case: hour 14 open, hour 15 closed, minDepartHr 14.5 with golden window must return null (never 14)
  const closedTrailingWb = [
    mkSlot(14, 35, 0, { past: false, closed: false }),
    mkSlot(15, 35, 0, { past: false, closed: true, status: 'CLOSED' }),
  ];
  assert.equal(
    resolveDefaultActiveHour({
      hourly: closedTrailingWb,
      bestHour: 14,
      pastWindow: false,
      goldenWindows: [{ kind: 'golden', startHr: 13.5, endHr: 14.0, peakHr: 14.0 }],
      minDepartHr: 14.5,
    }),
    null,
  );

  // 4. Inverted-U parking turnover: weekend overflow at 10:30 AM unwinds back to Stage 1 with shorter walk by 2:00 PM; live VMS full suppresses it
  const wkndMorning = resolveLotForArrival(eldoraOps, 10.5, {
    demandTier: 'normal_weekend', fallbackAccessMin: 25, accessProfile: eldoraAccessProfile, isWeekend: true,
  });
  assert.equal(wkndMorning.shifted, true);
  assert.equal(wkndMorning.turnoverActive, false);
  assert.equal(wkndMorning.effectiveAccessMin, 28);

  const wkndAfternoon = resolveLotForArrival(eldoraOps, 14.0, {
    demandTier: 'normal_weekend', fallbackAccessMin: 25, accessProfile: eldoraAccessProfile, isWeekend: true,
  });
  assert.equal(wkndAfternoon.shifted, false);
  assert.equal(wkndAfternoon.turnoverActive, true);
  assert.ok(wkndAfternoon.effectiveAccessMin <= 15, `Turnover should drop weekend walk from 28m to <=15m, got ${wkndAfternoon.effectiveAccessMin}`);
  assert.ok(wkndAfternoon.savedVsPeakMin >= 10);

  const wkndVmsFull = resolveLotForArrival(eldoraOps, 14.0, {
    demandTier: 'normal_weekend', fallbackAccessMin: 25, accessProfile: eldoraAccessProfile, isWeekend: true,
    vmsParkingAlert: 'ELDORA LOTS FULL - SHELF RD CLOSED',
  });
  assert.equal(wkndVmsFull.turnoverActive, false);
  assert.equal(wkndVmsFull.shifted, true);
  assert.equal(wkndVmsFull.effectiveAccessMin, 28);

  // 5. Calm-morning zero-regression with turnover present: 7:00 AM emits only morning golden; 7:15 AM emits no premature afternoon golden
  const eldoraCalmFull = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((h) => mkSlot(h, 35, 0));
  const calmAmWins = computeGoldenWindows(eldoraCalmFull, {
    dir: 'wb', liftOpen: '09:00', liftClose: '16:00', hasEveningTown: false, parkToLiftMin: 17,
    demandTier: 'quiet_weekday', accessProfile: eldoraAccessProfile, opsContext: eldoraOps, isWeekend: false,
  });
  assert.equal(calmAmWins.length, 1);
  assert.equal(calmAmWins[0].kind, 'golden');
  assert.ok(calmAmWins[0].peakHr <= 8.25);

  const missedFirstChairEarly = computeGoldenWindows(eldoraCalmFull, {
    dir: 'wb', liftOpen: '09:00', liftClose: '16:00', hasEveningTown: false, parkToLiftMin: 17,
    demandTier: 'quiet_weekday', accessProfile: eldoraAccessProfile, opsContext: eldoraOps, isWeekend: false, minDepartHr: 8.5,
  });
  assert.equal(missedFirstChairEarly.length, 0, 'Must not prematurely emit afternoon laps golden at 8:30 AM on a calm weekday');

  // 6. Busy weekend Eldora surfaces BOTH Morning First-Chair (early) AND Afternoon Laps (late) when traffic is down & parking opens
  const eldoraWkndCurve = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((h) =>
    mkSlot(h, h === 7 || h === 8 ? 55 : 35, h === 7 || h === 8 ? 20 : 1),
  );
  const wkndDualWins = computeGoldenWindows(eldoraWkndCurve, {
    dir: 'wb', liftOpen: '08:30', liftClose: '16:00', hasEveningTown: false, parkToLiftMin: 25,
    demandTier: 'normal_weekend', lotCutoffLocal: '08:15', accessProfile: eldoraAccessProfile, opsContext: eldoraOps, isWeekend: true,
  });
  assert.equal(wkndDualWins.length, 2);
  assert.equal(wkndDualWins[0].kind, 'early');
  assert.equal(wkndDualWins[1].kind, 'late');
  assert.equal(wkndDualWins[1].subkind, 'afternoon_laps');
  assert.equal(wkndDualWins[1].turnoverOpen, true);
  assert.ok(
    resolveDefaultActiveHour({ hourly: eldoraWkndCurve, bestHour: 7, pastWindow: false, goldenWindows: wkndDualWins }) < 8.0,
    'Morning first-chair golden must remain default active hour when still reachable',
  );

  // 7. Hero journey copy at 1:15 PM shows "~XhYm to close" (neutral/ok), NOT amber "after 9:00"
  const afternoonJourney = buildHeroJourney(
    {
      dir: 'wb',
      date: { date: '2026-12-18', key: 'today', dayKind: 'weekday', isHoliday: false },
      resort: {
        liftOpen: '09:00', liftClose: '16:00', parkToLiftMin: 17, demandTier: 'quiet_weekday',
        accessProfile: eldoraAccessProfile, opsContext: eldoraOps, parkToLiftNote: 'walk to lift',
      },
    },
    mkSlot(13.25, 35, 0),
  );
  assert.equal(afternoonJourney.tone, 'ok');
  assert.match(afternoonJourney.refText, /to close$/);
  assert.doesNotMatch(afternoonJourney.refText, /after 9:00/i);
  assert.equal(afternoonJourney.activeLot.turnoverActive, true);
  const turnoverCue = resolveOpsCueForDate(null, '2026-12-18', { isToday: true, activeLot: afternoonJourney.activeLot });
  assert.equal(turnoverCue.cue.kind, 'turnover');
  assert.equal(turnoverCue.cue.tone, 'ok');
});

test('goldfish parking audit P0 fixes: peak overflow delta, selected-day cutoff, Eldora lockout, EB liftToCar, passed summary, compare activeAlerts', () => {
  // 1. Single-source overflow delta prevents Math.max collapse on high_demand_peak (Breck base 50m + 15m = 65m)
  const breckOps = {
    lot_cascade: [
      { stage: 1, lot_name: 'South Gondola Garage', portal_id: 'peak8', transit_mode: 'gondola', fee_tier: 'paid', access_min: 31, typical_cutoff: '08:00', typical_cutoff_peak: '07:45' },
      { stage: 2, lot_name: 'McCain Free Shuttle Lot', portal_id: 'peak8', transit_mode: 'shuttle_and_gondola', fee_tier: 'free', access_min: 46, delta_min: 15 },
    ],
  };
  const peakAfterCutoff = resolveLotForArrival(breckOps, 7.9, {
    demandTier: 'high_demand_peak',
    fallbackAccessMin: 50,
    lotCutoffLocal: '07:45',
    isWeekend: true,
  });
  assert.equal(peakAfterCutoff.shifted, true, '07:54 arrival must shift past selected-day 07:45 peak cutoff (not 08:00 weekend)');
  assert.equal(peakAfterCutoff.cutoffLocal, '07:45');
  assert.equal(peakAfterCutoff.deltaMin, 15, 'Peak overflow delta must NOT collapse via Math.max(50, 46)');
  assert.equal(peakAfterCutoff.effectiveAccessMin, 65);

  // 2. Eldora hard_lockout_policy + VMS full reports Shelf Rd turnaround instead of generic lot full
  const eldoraLockoutOps = {
    hard_lockout_policy: 'shelf_road_turnaround',
    vms_parking_alert: 'LOT_FULL: ELDORA LOTS FULL - SHELF RD CLOSED',
    lot_cascade: [
      { stage: 1, lot_name: 'Elk & Moose/Bear Main Lots', portal_id: 'main_base', transit_mode: 'walk', fee_tier: 'free', access_min: 18, typical_cutoff: '08:15', typical_cutoff_peak: '07:50' },
      { stage: 2, lot_name: 'Fox Outer Lot', portal_id: 'main_base', transit_mode: 'walk', fee_tier: 'free', access_min: 23, delta_min: 5 },
    ],
  };
  const eldLock = resolveLotForArrival(eldoraLockoutOps, 9.0, {
    demandTier: 'normal_weekend',
    fallbackAccessMin: 25,
    isWeekend: true,
  });
  assert.equal(eldLock.hardLockoutPolicy, 'shelf_road_turnaround');
  assert.equal(eldLock.lockoutActive, true);
  assert.equal(eldLock.turnoverActive, false);
  const eldCue = resolveOpsCueForDate(eldoraLockoutOps, '2026-12-19', { isToday: true, activeLot: eldLock });
  assert.equal(eldCue.cue.text, 'Shelf Rd closed · turn around');
  assert.equal(eldCue.cue.tone, 'warn');

  // 3. EB selectSkiDayWindow & Why sheet use liftToCarMin (15m), NOT WB parkToLiftMin (50m) or WB parkToLiftNote
  const flatEb = [13, 14, 15, 16, 17, 18].map((h) => ({
    hour: h, label: `${h > 12 ? h - 12 : h}:00 PM`, durationS: 3600, durationHuman: '1h',
    delayMin: 0, loS: 3400, hiS: 3900, route: 'I-70', closed: false, past: false,
  }));
  const ebSel = selectSkiDayWindow(flatEb, {
    dir: 'eb', liftOpen: '08:55', liftClose: '15:30', hasEveningTown: true, isToday: false,
    parkToLiftMin: 90, liftToCarMin: 15,
  });
  assert.equal(ebSel.best.hour, 16, 'EB selectSkiDayWindow must anchor to liftClose + liftToCarMin (15.75 -> 16:00), not +90m');

  const domStub = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  renderWhySheetContent({
    titleEl: { textContent: '' },
    subEl: { textContent: '' },
    bodyEl: domStub,
    vm: {
      dir: 'eb',
      origin: { displayLabel: 'Denver' },
      date: { key: 'tomorrow', date: '2026-12-19', shortLabel: 'Sat', dayKind: 'weekend', isHoliday: false },
      resort: {
        short: 'Breck', name: 'Breckenridge', corridorId: 'I-70', liftOpen: '08:55', liftClose: '16:00',
        parkToLiftMin: 50, liftToCarMin: 24, parkToLiftNote: 'town lot & BreckConnect',
      },
      hourly: flatEb,
      activeAlerts: [],
      strategyOptions: [],
    },
    activePt: { ...flatEb[3], hour: 16.25, label: '4:15 PM' },
    onJumpHour: () => {},
  });
  assert.match(domStub.innerHTML, /~24m lift to car/, 'EB Why sheet at 4:15 PM must show liftToCarMin (24m), not leaving early or WB parkToLiftMin (50m)');
  assert.doesNotMatch(domStub.innerHTML, /50m|BreckConnect/, 'EB Why sheet must never print WB parkToLiftMin or WB parkToLiftNote');

  // 4. buildGoldenWindowSummary (status === 'passed') uses stage-aware resolveLotForArrival access time
  const passedSummary = buildGoldenWindowSummary(
    {
      dir: 'wb',
      goldenWindows: [],
      goldenWindowStatus: 'passed',
      date: { key: 'today', date: '2026-12-19', dayKind: 'weekend', isHoliday: true },
      resort: {
        liftOpen: '08:55', liftClose: '16:00', parkToLiftMin: 50, demandTier: 'high_demand_peak',
        lotCutoffLocal: '07:45', opsContext: breckOps,
      },
    },
    { hour: 8, label: '8:00 AM', durationS: 3600 },
  );
  // 8:00 AM + 1h drive = 9:00 AM lot + 65m overflow (50 + 15) = 10:05 AM lift (NOT 9:50 AM from raw 50m)
  assert.match(passedSummary, /10:05 AM/, `Passed golden summary must use overflow access (65m -> 10:05 AM), got: ${passedSummary}`);

  // 5. solveCompareResortOnDay passes activeAlerts into resolveEffectiveLiftTiming (winter storm upgrades to high_demand_peak)
  const cmpDay = { date: '2026-12-19', day_label: 'Sat', day_kind: 'weekend', horizon_days: 1, is_holiday: false };
  const cmpRes = solveCompareResortOnDay(
    'breck',
    {
      name: 'Breckenridge', lift_open: '08:55', lift_close: '16:00', resort_type: 'destination',
      park_to_lift_min: 32, park_to_lift_weekend_min: 42, routes: { i70: 'I-70' },
      access_profile: { quiet_weekday_min: 32, normal_weekend_min: 42, high_demand_min: 50, lot_cutoff_weekend_local: '08:00', lot_cutoff_peak_local: '07:45' },
      active_alerts: [{ event: 'Winter Storm Warning' }],
    },
    cmpDay,
    { wb: { i70: [[6, 3600, 3400, 3900, 0, 0, 80, 0], [7, 3600, 3400, 3900, 0, 0, 80, 0]] } },
    { i70: { feederS: 600, feederM: 5000 } },
    '2026-12-18 12:00 MST',
    { dir: 'wb', arriveByHour: null, confidenceLevel: 'typical' },
  );
  assert.equal(cmpRes.liftTiming.demandTier, 'high_demand_peak');
  assert.equal(cmpRes.liftTiming.lotCutoffLocal, '07:45');
});

test('dark-social buildShareMessage, clipboard vs native share parity, multi-AI robots.txt, and footer link invariants', async () => {
  const { buildShareMessage, bindShareAndInstallControls } = await import('../js/core/live_refresh.js');

  const upMsg = buildShareMessage(
    {
      dir: 'wb',
      origin: { displayLabel: 'Boulder' },
      resort: { short: 'Breck', corridorId: 'I-70' },
      date: { shortLabel: 'Tomorrow' },
      verdict: 'GO',
      pastWindow: false,
    },
    { hour: 6.75, durationHuman: '1h35m', delayMin: 7, closed: false },
  );
  assert.equal(upMsg, 'Breck Tomorrow from Boulder: leave 6:45 AM (1h35m, +7m delay)');
  assert.equal(/\u2014/.test(upMsg), false);

  const clearMsg = buildShareMessage(
    {
      dir: 'wb',
      origin: { displayLabel: 'Denver' },
      resort: { short: 'Copper', corridorId: 'I-70' },
      date: { shortLabel: 'Today' },
      verdict: 'GO',
      pastWindow: false,
    },
    { hour: 6.25, durationHuman: '1h20m', delayMin: 2, closed: false },
  );
  assert.equal(clearMsg, 'Copper Today from Denver: leave 6:15 AM (1h20m, clear roads)');

  const closedMsg = buildShareMessage(
    {
      dir: 'wb',
      origin: { displayLabel: 'Denver' },
      resort: { short: 'Vail', corridorId: 'I-70' },
      date: { shortLabel: 'Today' },
      verdict: 'DONT_GO',
      pastWindow: false,
    },
    { hour: 7, durationHuman: '2h10m', delayMin: 45, closed: true },
  );
  assert.equal(closedMsg, 'Vail Today from Denver: I-70 closure active');

  // Verify native share sends text WITHOUT duplicate URL, while clipboard writes `${text} ${url}`
  const makeHarness = (withNativeShare) => {
    let clickCb = null;
    const btn = { addEventListener: (_ev, fn) => { clickCb = fn; } };
    const calls = { native: null, clip: null, toast: null, shared: null };
    const doc = { getElementById: (id) => (id === 'ds-share-btn' ? btn : null) };
    const win = { location: { host: 'drive.ski' }, addEventListener: () => {} };
    const nav = withNativeShare
      ? { share: async (p) => { calls.native = p; } }
      : { clipboard: { writeText: async (s) => { calls.clip = s; } } };
    bindShareAndInstallControls({
      win, doc, nav,
      getShareUrl: () => 'https://drive.ski/?breck/wb/9xj5sk',
      getShareText: () => upMsg,
      onShared: (m) => { calls.shared = m; },
      onInstalled: () => {},
      showToast: (t) => { calls.toast = t; },
    });
    return { click: () => clickCb(), calls };
  };

  const nativeH = makeHarness(true);
  await nativeH.click();
  assert.equal(nativeH.calls.shared, 'native_share');
  assert.equal(nativeH.calls.native.text, upMsg);
  assert.equal(nativeH.calls.native.text.includes('https://'), false);
  assert.equal(nativeH.calls.native.url, 'https://drive.ski/?breck/wb/9xj5sk');

  const clipH = makeHarness(false);
  await clipH.click();
  assert.equal(clipH.calls.shared, 'clipboard_share');
  assert.equal(clipH.calls.clip, `${upMsg} https://drive.ski/?breck/wb/9xj5sk`);
  assert.equal(clipH.calls.toast, 'Copied timing + link');

  // Verify robots.txt explicitly welcomes major AI search crawlers
  const robots = fs.readFileSync(path.join(ROOT, 'robots.txt'), 'utf8');
  for (const bot of ['OAI-SearchBot', 'ChatGPT-User', 'Claude-SearchBot', 'Claude-User', 'Google-Extended', 'PerplexityBot']) {
    assert.ok(robots.includes(`User-agent: ${bot}`), `robots.txt missing ${bot}`);
  }

  // Verify index.html uses relative href="mcp-server/" and mcp-server/index.html covers Claude, ChatGPT, and Gemini
  const idxHtml = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  assert.match(idxHtml, /<a href="mcp-server\/"[^>]*>AI &amp; MCP<\/a>/);
  const mcpGuide = fs.readFileSync(path.join(ROOT, 'mcp-server/index.html'), 'utf8');
  for (const needle of ['Claude', 'ChatGPT', 'Gemini', 'https://drive.ski/mcp/readonly', 'command="--copy"']) {
    assert.ok(mcpGuide.includes(needle), `mcp-server/index.html missing ${needle}`);
  }
});

test('operational_advisories date-scope cleanly for tomorrow, enforce 10-step cue priority, and render in Why sheet', async () => {
  const { resolveOpsCueForDate, formatAdvisoryRowDetail } = await import('../js/core/parking_ops.js');
  const opsCtx = {
    daily_events: [
      { title: 'Demo Fest', category: 'festival', impact: 'moderate', start_date: '2026-12-20', end_date: '2026-12-20' },
    ],
    operational_advisories: [
      { category: 'limited_operations', severity: 'disrupted', scopes: ['all_operations', 'lifts'], start_date: '2026-12-21', end_date: '2026-12-21' },
      { category: 'power_outage', severity: 'disrupted', scopes: ['all_operations'], start_date: '2026-12-21', end_date: '2026-12-21' },
      { category: 'high_wind', severity: 'advisory', scopes: ['upper_mountain', 'lifts'], start_date: '2026-12-21', end_date: '2026-12-21' },
    ],
    wind_hold: { expected_risk: 'HIGH', max_gust_ms: 20.5 },
  };

  // Today (Sun Dec 20): Monday advisories do NOT leak into today
  const sunInfo = resolveOpsCueForDate(opsCtx, '2026-12-20', { isToday: true });
  assert.deepEqual(sunInfo.advisories, []);
  assert.equal(sunInfo.cue?.kind, 'wind');

  // Tomorrow (Mon Dec 21): compound disruption surfaces terse first-party cue & Why row
  const monInfo = resolveOpsCueForDate(opsCtx, '2026-12-21', { isToday: false });
  assert.deepEqual(monInfo.advisories.map((a) => a.category), ['limited_operations', 'power_outage', 'high_wind']);
  assert.equal(monInfo.cue?.text, 'Limited ops · power & wind');
  assert.equal(monInfo.cue?.tone, 'warn');
  assert.equal(/\u2014/.test(monInfo.cue?.text || ''), false);
  const detail = formatAdvisoryRowDetail(monInfo.advisories);
  assert.equal(detail.label, 'Ops alert');
  assert.equal(detail.warn, true);
  assert.match(detail.text, /Limited operations.*Power outage/);

  // Priority: closed > vmsAlert > disrupted > wind HIGH > advisory > events
  const closedInfo = resolveOpsCueForDate(
    {
      vms_parking_alert: 'FULL: ELDORA LOTS FULL',
      operational_advisories: [{ category: 'no_operations', severity: 'closed', scopes: ['all_operations'], start_date: '2026-12-21', end_date: '2026-12-21' }],
    },
    '2026-12-21',
    { isToday: true },
  );
  assert.equal(closedInfo.cue?.text, 'Resort closed · no operations');

  const vmsBeatsDisrupted = resolveOpsCueForDate(
    {
      vms_parking_alert: 'FULL: ELDORA LOTS FULL',
      operational_advisories: [{ category: 'limited_operations', severity: 'disrupted', scopes: ['lifts'], start_date: '2026-12-21', end_date: '2026-12-21' }],
    },
    '2026-12-21',
    { isToday: true },
  );
  assert.equal(vmsBeatsDisrupted.cue?.kind, 'vms');

  // Scoped closed (uphill_closed / road access) must NEVER pre-empt VMS or mountain-wide disrupted ops, nor claim full resort closure
  const scopedClosedBelowDisrupted = resolveOpsCueForDate(
    {
      vms_parking_alert: 'FULL: ELDORA LOTS FULL',
      operational_advisories: [
        { category: 'uphill_closed', severity: 'closed', scopes: ['uphill', 'nordic'], start_date: '2026-12-21', end_date: '2026-12-21' },
        { category: 'limited_operations', severity: 'disrupted', scopes: ['all_operations', 'lifts'], start_date: '2026-12-21', end_date: '2026-12-21' },
      ],
    },
    '2026-12-21',
    { isToday: true },
  );
  assert.equal(scopedClosedBelowDisrupted.cue?.kind, 'vms');
  assert.equal(scopedClosedBelowDisrupted.advisories[0].category, 'limited_operations');

  const scopedAccessClosed = resolveOpsCueForDate(
    {
      operational_advisories: [
        { category: 'access_disruption', severity: 'closed', scopes: ['road_access'], start_date: '2026-12-21', end_date: '2026-12-21' },
      ],
    },
    '2026-12-21',
    { isToday: false },
  );
  assert.equal(scopedAccessClosed.cue?.text, 'Access disruption');
  assert.notEqual(scopedAccessClosed.cue?.text, 'Resort closed · no operations');

  // End-to-end Why sheet rendering includes Ops alert row for Tomorrow (isToday: false)
  const { renderWhySheetContent } = await import('../js/why_sheet.js');
  const titleEl = { textContent: '' };
  const subEl = { textContent: '' };
  const bodyEl = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const activePt = { hour: 8, durationS: 2400, delayMin: 2, route: 'CO-119', status: 'OPEN', past: false, snowMmH: 0, tempC: 0 };
  renderWhySheetContent({
    titleEl,
    subEl,
    bodyEl,
    vm: {
      resort: { slug: 'eldora', name: 'Eldora', liftOpen: '09:00', liftClose: '16:00', opsContext: opsCtx, parkToLiftMin: 20, dataQuality: 'medium' },
      date: { key: 'tomorrow', date: '2026-12-21', label: 'Mon Dec 21', shortLabel: 'Mon', dayKind: 'weekday', isHoliday: false },
      dir: 'wb',
      origin: { label: 'Boulder', displayLabel: 'Boulder' },
      hourly: [activePt],
      freeFlowS: 2280,
    },
    activePt,
    onJumpHour: () => {},
  });
  assert.match(bodyEl.innerHTML, /Mountain &amp; Parking/);
  assert.match(bodyEl.innerHTML, /Ops alert/);
  assert.match(bodyEl.innerHTML, /Limited operations · Power outage/);

  const emptyInfo = resolveOpsCueForDate(null, '2026-12-21', { isToday: false });
  assert.deepEqual(emptyInfo.advisories, []);
});

test('Goldfish optimizations: full resort closure DONT_GO (to_mountain only), dedup, single-cause copy, tomorrow wind_hold.by_date, and Why hoisting', async () => {
  const { buildTripViewModel, resolveHourAlert } = await import('../js/view_model.js');
  const { buildShareMessage } = await import('../js/core/live_refresh.js');
  const { formatAdvisoryRowDetail, isFullResortClosure, resolveOpsCueForDate } = await import('../js/core/parking_ops.js');
  const { renderWhySheetContent } = await import('../js/why_sheet.js');

  // 1. Deduplication by category, single-date end_date default, single-cause wording, and tomorrow wind_hold.by_date
  const dedupOps = {
    daily_events: [{ title: 'Demo Fest', start_date: '2026-12-20' }],
    operational_advisories: [
      { category: 'limited_operations', severity: 'disrupted', scopes: ['lifts'], start_date: '2026-12-21' },
      { category: 'limited_operations', severity: 'advisory', scopes: ['lifts'], start_date: '2026-12-21' },
      { category: 'power_outage', severity: 'disrupted', scopes: ['all_operations'], start_date: '2026-12-21' },
      { category: 'major_event', severity: 'info', scopes: ['base_services'], start_date: '2026-12-20', end_date: '2026-12-20' },
    ],
    wind_hold: {
      expected_risk: 'NONE',
      max_gust_ms: 8.0,
      by_date: { '2026-12-21': { expected_risk: 'HIGH', max_gust_ms: 28.0 } },
    },
  };
  const dec21 = resolveOpsCueForDate(dedupOps, '2026-12-21', { isToday: false });
  assert.deepEqual(dec21.advisories.map((a) => a.category), ['limited_operations', 'power_outage']);
  assert.equal(dec21.cue?.text, 'Limited ops · power outage');
  assert.equal(dec21.windRisk, 'HIGH');
  assert.ok(dec21.maxGustMph >= 60);
  // Future wind_hold.by_date entry with null max_gust_ms must NEVER inherit today's gust speed
  const nullFutureWind = resolveOpsCueForDate(
    { wind_hold: { expected_risk: 'HIGH', max_gust_ms: 28.0, by_date: { '2026-12-22': { expected_risk: 'NONE', max_gust_ms: null } } } },
    '2026-12-22',
    { isToday: false },
  );
  assert.equal(nullFutureWind.windRisk, 'NONE');
  assert.equal(nullFutureWind.maxGustMph, null);
  // Single-date event without end_date does not leak to next day
  const dec20 = resolveOpsCueForDate(dedupOps, '2026-12-20', { isToday: true });
  assert.equal(dec20.events.length, 1);
  assert.equal(dec21.events.length, 0);
  assert.equal(formatAdvisoryRowDetail(dec20.advisories, { hasEvents: true }), null);

  // 2. Full resort closure triggers DONT_GO on to_mountain ONLY (keeps from_mountain open for driving home)
  const eldoraFeed = JSON.parse(fs.readFileSync(path.join(ROOT, 'api/v1/resorts/eldora.json'), 'utf8'));
  const targetDate = eldoraFeed.route_days?.[1]?.date || '2026-12-21';
  eldoraFeed.resort.ops_context = {
    ...(eldoraFeed.resort.ops_context || {}),
    operational_advisories: [
      { category: 'no_operations', severity: 'closed', scopes: ['all_operations'], start_date: targetDate, end_date: targetDate },
    ],
  };
  const feeders = JSON.parse(fs.readFileSync(path.join(ROOT, 'api/v1/feeders.json'), 'utf8'));
  const vmUp = buildTripViewModel({ resortFeed: eldoraFeed, feeders, dir: 'wb', dateIso: targetDate });
  assert.equal(vmUp.resortClosed, true);
  assert.equal(vmUp.verdict, 'DONT_GO');
  assert.deepEqual(vmUp.goldenWindows, []);
  assert.equal(vmUp.goldenWindowStatus, 'none');
  assert.equal(vmUp.alertTone, 'danger');
  assert.match(vmUp.alertHeadline, /Eldora Closed · No Operations/);
  assert.equal(isFullResortClosure(eldoraFeed.resort.ops_context.operational_advisories[0]), true);
  assert.match(resolveHourAlert(vmUp, vmUp.hourly[0]).headline, /Eldora Closed · No Operations/);
  assert.match(buildShareMessage(vmUp, vmUp.hourly[0]), /resort closed \(no operations\)/);
  const { buildHeroJourney, buildGoldenWindowSummary } = await import('../js/view_model.js');
  assert.equal(buildHeroJourney(vmUp, vmUp.hourly[0]), null, 'Scrubbing a closed-resort curve must suppress Lot->Lift hero journey');
  assert.match(buildGoldenWindowSummary(vmUp, vmUp.hourly[0]), /is closed \(no alpine operations\)/);

  // Today with finite minDepartHr must also return goldenWindowStatus === 'none' (never 'passed')
  const todayDate = eldoraFeed.route_days?.[0]?.date || '2026-12-20';
  const eldoraTodayClosed = structuredClone(eldoraFeed);
  eldoraTodayClosed.local_time = `${todayDate} 06:00 MST`;
  eldoraTodayClosed.resort.ops_context.operational_advisories = [
    { category: 'no_operations', severity: 'closed', scopes: ['all_operations'], start_date: todayDate, end_date: todayDate },
  ];
  const vmTodayClosed = buildTripViewModel({ resortFeed: eldoraTodayClosed, feeders, dir: 'wb', dateIso: todayDate });
  assert.equal(vmTodayClosed.resortClosed, true);
  assert.equal(vmTodayClosed.goldenWindowStatus, 'none');

  // Why sheet on a closed resort omits the Best-time Jump CTA
  const closedBody = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  renderWhySheetContent({
    titleEl: { textContent: '' }, subEl: { textContent: '' }, bodyEl: closedBody,
    vm: vmUp, activePt: vmUp.hourly[0], onJumpHour: () => {},
  });
  assert.equal(closedBody.innerHTML.includes('data-jump-hour'), false);

  const vmHome = buildTripViewModel({ resortFeed: eldoraFeed, feeders, dir: 'eb', dateIso: targetDate });
  assert.equal(vmHome.resortClosed, false);
  assert.equal(vmHome.resortOpsClosed, true);
  assert.notEqual(vmHome.verdict, 'DONT_GO');
  assert.deepEqual(vmHome.goldenWindows, []);
  assert.equal(vmHome.goldenWindowStatus, 'none');
  assert.equal(buildHeroJourney(vmHome, vmHome.hourly[0]), null, 'Closed resort return trip must not render Last-chair journey');
  assert.match(buildGoldenWindowSummary(vmHome, vmHome.hourly[0]), /is closed \(no alpine operations\)/);
  const homeWhyBody = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  renderWhySheetContent({
    titleEl: { textContent: '' }, subEl: { textContent: '' }, bodyEl: homeWhyBody,
    vm: vmHome, activePt: vmHome.hourly[0], onJumpHour: () => {},
  });
  assert.equal(homeWhyBody.innerHTML.includes('Last chair'), false, 'Closed resort return Why sheet must not show Last chair box');

  // 3. Why sheet hoists disrupted Mountain & Parking above Drive Breakdown & Routes
  const titleEl = { textContent: '' };
  const subEl = { textContent: '' };
  const bodyEl = { innerHTML: '', querySelector: () => null, querySelectorAll: () => [] };
  const activePt = {
    hour: 8, durationS: 3600, delayMin: 15, route: 'CO-119', status: 'OPEN', past: false,
    snowMmH: 0, tempC: 0, attr: { t: 15, w: 0, l: 0 },
    candidates: [{ route: 'CO-119', totalS: 3600, durationHuman: '1h', deltaMin: 0, closed: false }],
  };
  renderWhySheetContent({
    titleEl, subEl, bodyEl,
    vm: {
      resort: { slug: 'eldora', name: 'Eldora', short: 'Eldora', liftOpen: '09:00', liftClose: '16:00', opsContext: dedupOps, parkToLiftMin: 20, dataQuality: 'medium' },
      date: { key: 'tomorrow', date: '2026-12-21', label: 'Mon Dec 21', shortLabel: 'Mon', dayKind: 'weekday', isHoliday: false },
      dir: 'wb', origin: { label: 'Boulder', displayLabel: 'Boulder' }, hourly: [activePt], freeFlowS: 2700,
    },
    activePt, onJumpHour: () => {},
  });
  const opsIdx = bodyEl.innerHTML.indexOf('Mountain &amp; Parking');
  const bdIdx = bodyEl.innerHTML.indexOf('Drive Breakdown');
  assert.ok(opsIdx > 0 && bdIdx > 0 && opsIdx < bdIdx, 'Disrupted Mountain & Parking must hoist above Drive Breakdown');
});

test('Receipts sheet scopes to active resort specifics first and falls back to all-resorts blend without leaking unrelated resorts', () => {
  const sampleReceipts = {
    local_time: '2026-12-29 10:15 MST',
    summary: {
      model_rev: 'rev-new',
      metrics_scope: 'awaiting_current_build',
      current_build_count: 0,
      archive_count: 6,
      archive_within_15m_pct: 100,
      archive_mae_min: 5,
      archive_false_closure_count: 0,
    },
    current_build: { model_rev: 'rev-new', count: 0, false_closure_count: 0, by_horizon: {} },
    pre_fix_archive: {
      count: 6,
      within_15m_pct: 100,
      mae_min: 5,
      false_closure_count: 0,
      by_horizon: {
        night_before: { count: 2, within_15m_pct: 100, mae_min: 4 },
        morning_of: { count: 4, within_15m_pct: 100, mae_min: 6 },
      },
    },
    pending_calls: [
      { target_date: '2026-12-29', slug: 'breck', direction: 'eb', label: 'Breckenridge -> I-70 EB', best_window: '4:00 PM - 5:00 PM', predicted_trunk_human: '57m', is_current_build: true },
      { target_date: '2026-12-29', slug: 'vail', direction: 'eb', label: 'Vail -> I-70 EB', best_window: '4:00 PM - 5:00 PM', predicted_trunk_human: '1h09m', is_current_build: true },
    ],
    graded_receipts: [
      { target_date: '2026-12-29', slug: 'breck', direction: 'wb', label: 'I-70 WB -> Breckenridge', freeze_tag: 'd0_am', best_window: '7:00 AM - 8:00 AM', predicted_trunk_human: '56m', actual_trunk_human: '55m', error_min: -1, is_current_build: false, build_scope: 'pre_fix_archive' },
      { target_date: '2026-12-29', slug: 'vail', direction: 'wb', label: 'I-70 WB -> Vail', freeze_tag: 'd0_am', best_window: '7:00 AM - 8:00 AM', predicted_trunk_human: '1h09m', actual_trunk_human: '1h06m', error_min: -3, is_current_build: false, build_scope: 'pre_fix_archive' },
      { target_date: '2026-12-28', slug: 'breck', direction: 'eb', label: 'Breckenridge -> I-70 EB', freeze_tag: 'd0_am', best_window: '4:00 PM - 5:00 PM', predicted_trunk_human: '57m', actual_trunk_human: '1h02m', error_min: 5, is_current_build: false, build_scope: 'pre_fix_archive' },
    ],
    hourly_postmortems: [
      { target_date: '2026-12-29', slug: 'keystone', direction: 'WB', label: 'I-70 WB -> Keystone', hour_label: '8:00 AM', predicted_human: '1h04m', actual_human: '1h13m', error_min: 9.4, model_rev: 'rev-old', is_current_build: false, build_scope: 'pre_fix_archive' },
      { target_date: '2026-12-28', slug: 'keystone', direction: 'WB', label: 'I-70 WB -> Keystone', hour_label: '9:00 AM', predicted_human: '1h08m', actual_human: '1h21m', error_min: 12.8, model_rev: 'rev-old', is_current_build: false, build_scope: 'pre_fix_archive' },
      { target_date: '2026-12-28', slug: 'keystone', direction: 'EB', label: 'Keystone -> I-70 EB', hour_label: '4:00 PM', predicted_human: '1h05m', actual_human: '1h16m', error_min: 10.6, model_rev: 'rev-old', is_current_build: false, build_scope: 'pre_fix_archive' },
    ],
  };

  const makeEls = () => ({
    rangeBtn: { textContent: '', setAttribute: () => {}, onclick: null },
    subEl: { textContent: '' },
    bodyEl: { innerHTML: '', querySelectorAll: () => [] },
  });

  // (a) Keystone: Keystone hourly archive specifics + blended pending (zero Breck/Vail leaks on Today or Week)
  const kToday = makeEls();
  renderReceiptsSheetContent({ ...kToday, receipts: sampleReceipts, rangeKey: 'today', resortSlug: 'keystone', resortName: 'Keystone' });
  assert.doesNotMatch(kToday.subEl.textContent, /Breck|Vail/i);
  assert.doesNotMatch(kToday.bodyEl.innerHTML, /Breck|Vail/i);
  assert.match(kToday.bodyEl.innerHTML, /All resorts · Dec 29/);
  assert.match(kToday.bodyEl.innerHTML, /All resorts · Going Home · 4 PM/);
  assert.match(kToday.bodyEl.innerHTML, /Keystone grades hourly as departures settle\./);
  assert.match(kToday.bodyEl.innerHTML, /Prior model · Keystone \(3\)/);
  assert.match(kToday.bodyEl.innerHTML, /Keystone · 8 AM/);

  const kWeek = makeEls();
  renderReceiptsSheetContent({ ...kWeek, receipts: sampleReceipts, rangeKey: 'week', resortSlug: 'keystone', resortName: 'Keystone' });
  assert.doesNotMatch(kWeek.subEl.textContent, /Breck|Vail/i);
  assert.doesNotMatch(kWeek.bodyEl.innerHTML, /Breck|Vail/i);
  assert.match(kWeek.bodyEl.innerHTML, /To Keystone/);
  assert.match(kWeek.bodyEl.innerHTML, /Keystone → Home/);
  assert.match(kWeek.bodyEl.innerHTML, />All resorts</);

  // (b) Copper: zero Copper items -> pure all-resorts blend fallback (zero Breck/Vail leaks on Today or Week)
  const cToday = makeEls();
  renderReceiptsSheetContent({ ...cToday, receipts: sampleReceipts, rangeKey: 'today', resortSlug: 'copper', resortName: 'Copper' });
  assert.doesNotMatch(cToday.subEl.textContent, /Breck|Vail/i);
  assert.doesNotMatch(cToday.bodyEl.innerHTML, /Breck|Vail/i);
  assert.match(cToday.bodyEl.innerHTML, /Prior model · All resorts \(6\)/);
  assert.match(cToday.bodyEl.innerHTML, /Going Up/);
  assert.match(cToday.bodyEl.innerHTML, /Going Home/);
  assert.match(cToday.bodyEl.innerHTML, /Copper grades hourly as departures settle\./);

  const cWeek = makeEls();
  renderReceiptsSheetContent({ ...cWeek, receipts: sampleReceipts, rangeKey: 'week', resortSlug: 'copper', resortName: 'Copper' });
  assert.doesNotMatch(cWeek.subEl.textContent, /Breck|Vail/i);
  assert.doesNotMatch(cWeek.bodyEl.innerHTML, /Breck|Vail/i);
  assert.match(cWeek.bodyEl.innerHTML, /Going Up/);
  assert.match(cWeek.bodyEl.innerHTML, /Going Home/);

  // (c) Breck: Breck pending & graded specifics only (zero Vail leaks)
  const bToday = makeEls();
  renderReceiptsSheetContent({ ...bToday, receipts: sampleReceipts, rangeKey: 'today', resortSlug: 'breck', resortName: 'Breck' });
  assert.doesNotMatch(bToday.bodyEl.innerHTML, /Vail/i);
  assert.match(bToday.bodyEl.innerHTML, /Locked for Dec 29/);
  assert.match(bToday.bodyEl.innerHTML, /Breck → Home · 4 PM/);
  assert.match(bToday.bodyEl.innerHTML, /Prior model · Breck \(2\)/);

  const bWeek = makeEls();
  renderReceiptsSheetContent({ ...bWeek, receipts: sampleReceipts, rangeKey: 'week', resortSlug: 'breck', resortName: 'Breck' });
  assert.doesNotMatch(bWeek.bodyEl.innerHTML, /Vail/i);
  assert.match(bWeek.bodyEl.innerHTML, /To Breck/);
  assert.match(bWeek.bodyEl.innerHTML, /Breck → Home/);
  assert.match(bWeek.bodyEl.innerHTML, />All resorts</);
});
