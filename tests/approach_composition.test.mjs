import test from 'node:test';
import assert from 'node:assert/strict';

import {
  CATCHMENT_CROSS_DIVIDE_MARGIN_M,
  classifyOriginCatchmentSide,
  combineApproachAndMountainReason,
  filterGatewayIdsByCatchmentSide,
  sampleApproachRowAtHour,
  selectApproachConnectors,
} from '../js/core/approach_composition.js';
import { resolveExplicitRouteKey } from '../js/sheets/corridor_ribbon.js';
import { interpFeeders, solveAdaptiveRouteDay } from '../js/view_model.js';
import { CORRIDOR_GUIDE_SLUGS } from '../mcp/args.mjs';
import { solveCompareResortOnDay, unpackCompareResortDay } from '../mcp/compare.mjs';

const CA_CONNECTORS = [
  { id: 'c_sf_i80', entry_id: 'e_sf_bay_bridge', target_gateway_id: 'g_i80_applegate', approach_corridor_id: 'I-80-BAY', short: 'I-80 via Bay Bridge', dist_m: 197929, base_s: 6812 },
  { id: 'c_oak_i80', entry_id: 'e_oakland_maze', target_gateway_id: 'g_i80_applegate', approach_corridor_id: 'I-80-BAY', short: 'I-80 via Oakland Maze', dist_m: 192293, base_s: 6618 },
  { id: 'c_rich_i80', entry_id: 'e_richmond_i80', target_gateway_id: 'g_i80_applegate', approach_corridor_id: 'I-80-BAY', short: 'I-80 via Richmond', dist_m: 178747, base_s: 6152 },
  { id: 'c_rsvl_i80', entry_id: 'e_roseville_i80', target_gateway_id: 'g_i80_applegate', approach_corridor_id: 'I-80-BAY', short: 'I-80 via Roseville', dist_m: 38210, base_s: 1315 },
  { id: 'c_sj_i680_i80', entry_id: 'e_sj_i680', target_gateway_id: 'g_i80_applegate', approach_corridor_id: 'I-680', short: 'I-680 to I-80 (San Jose)', dist_m: 251111, base_s: 8643 },
  { id: 'c_wc_i680_i80', entry_id: 'e_wc_i680', target_gateway_id: 'g_i80_applegate', approach_corridor_id: 'I-680', short: 'I-680 to I-80 (Walnut Creek)', dist_m: 177212, base_s: 6099 },
];

function makeMtnRows(hours, durFn, optsFn = () => ({})) {
  return hours.map((h) => {
    const mS = durFn(h);
    const o = optsFn(h);
    return {
      h, m_s: mS, lo_s: Math.round(mS * 0.92), hi_s: Math.round(mS * 1.12),
      d_m: o.d_m ?? 0, st: o.st ?? 'OPEN', cl: Boolean(o.cl), cf: o.cf ?? 84,
      sn: o.sn ?? 0, tc: o.tc ?? -3, r: o.r ?? 'clear window', rel: o.rel ?? 'high',
      attr: o.attr ?? { t: o.d_m ?? 0, w: o.w ?? 0, l: 0 }, past: Boolean(o.past),
      ...(o.act_s ? { act_s: o.act_s, act_st: o.act_st ?? 'settled', act_cov: o.act_cov ?? 92, act_mph: 54 } : {}),
    };
  });
}

function makeAppRows(hours, baseS, delayFn, optsFn = () => ({})) {
  return hours.map((h) => {
    const dm = delayFn(h);
    const durS = baseS + dm * 60;
    const o = optsFn(h);
    return {
      h, dur_s: durS, lo_s: Math.round(durS * 0.95), hi_s: Math.round(durS * 1.1),
      delay_m: dm, cl: Boolean(o.cl), cf: o.cf ?? 86, rel: o.rel ?? 'high',
      attr: o.attr ?? { t: Math.round(dm / 5) * 5, l: o.l ?? 0 },
      r: o.r ?? (dm >= 10 ? 'Bay Area rush hour' : 'clear approach'),
    };
  });
}

test('selectApproachConnectors enforces no-backtrack (Marin), material-coverage (Reno/Auburn), and most-upstream per corridor (San Jose duel)', () => {
  // Marin (Mill Valley): Oakland Maze is 36 km south (total 228.3 km > 205*1.06 + 4 = 221.3 km -> rejected); Richmond is 20 km -> admitted!
  const marinFeeders = {
    g_i80_applegate: { feederS: 7400, feederM: 205000 },
    e_sf_bay_bridge: { feederS: 1200, feederM: 25000 },
    e_oakland_maze: { feederS: 1800, feederM: 36000 },
    e_richmond_i80: { feederS: 1050, feederM: 20000 },
    e_roseville_i80: { feederS: 6100, feederM: 170000 },
  };
  const marinSel = selectApproachConnectors('g_i80_applegate', CA_CONNECTORS, marinFeeders);
  assert.deepEqual(marinSel.map((c) => c.id), ['c_rich_i80']);

  // San Jose: both I-680 (e_sj_i680, 4 km) and I-80-BAY (e_oakland_maze, 68 km) survive; most-upstream kept per corridor!
  const sjFeeders = {
    g_i80_applegate: { feederS: 9200, feederM: 255000 },
    e_sj_i680: { feederS: 240, feederM: 4000 },
    e_wc_i680: { feederS: 3200, feederM: 79000 },
    e_oakland_maze: { feederS: 2600, feederM: 68000 },
    e_richmond_i80: { feederS: 3100, feederM: 82000 },
  };
  const sjSel = selectApproachConnectors('g_i80_applegate', CA_CONNECTORS, sjFeeders);
  assert.deepEqual(sjSel.map((c) => c.id), ['c_sj_i680_i80', 'c_oak_i80']);

  // Auburn (14 km from Applegate) & Reno (95 km east of Applegate) reject all west-slope connectors
  const auburnFeeders = {
    g_i80_applegate: { feederS: 600, feederM: 14000 },
    e_roseville_i80: { feederS: 1100, feederM: 25000 },
  };
  assert.deepEqual(selectApproachConnectors('g_i80_applegate', CA_CONNECTORS, auburnFeeders), []);

  const renoFeeders = {
    g_i80_applegate: { feederS: 4200, feederM: 120000 },
    e_roseville_i80: { feederS: 5400, feederM: 158000 },
  };
  assert.deepEqual(selectApproachConnectors('g_i80_applegate', CA_CONNECTORS, renoFeeders), []);
});

test('2-stage outbound/return causal composition replaces static gateway so Bay Bridge jam cannot be bypassed, and shifts observed actuals', () => {
  // Bay Bridge has a massive 60-min jam at 6 AM WB (making total 6812 + 3600 = 10412s = 2h54m vs static feeder 7200s!)
  // Static g_i80_applegate feeder is 7200s -> MUST NOT bypass jammed c_sf_i80!
  const wbApps = {
    c_sf_i80: makeAppRows([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18], 6812, (h) => (h === 6 ? 60 : h >= 14 ? 40 : 0)),
  };
  // Return EB: big Vacaville/Bay Bridge jam at h=16 (45m), clear at h=15 (0m) and h=19 (0m)
  const ebApps = {
    c_sf_i80: makeAppRows([12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23], 6812, (h) => (h === 16 ? 45 : 0)),
  };

  // Outbound mountain leg has a peak at h=9 (+30m), clear at h=8 (0m).
  // At 6 AM departure: local 600s + app(6.167h -> 50m jam -> 9812s) => arrives Applegate at 8.89h (~9 AM mountain peak!).
  const routeDay = {
    date: '2026-12-18', day_label: 'Fri Dec 18', day_kind: 'friday', horizon_days: 0, is_holiday: false,
    wb: {
      g_i80_applegate: {
        route: 'I-80 Applegate', dist_m: 108000, compass: 'eb',
        hours: makeMtnRows([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14], (h) => (h === 9 ? 5400 : 3600), (h) => ({
          d_m: h === 9 ? 30 : 0, w: h === 9 ? 20 : 0, r: h === 9 ? 'heavy snow, chain control check' : 'clear window',
          past: h < 10, act_s: h < 10 ? 4000 : null,
        })),
        tail_hours: makeMtnRows([15, 16, 17], () => 3600),
      },
    },
    eb: {
      g_i80_applegate: {
        route: 'I-80 Applegate', dist_m: 108000, compass: 'wb',
        hours: makeMtnRows([12, 13, 14, 15, 16, 17, 18, 19], () => 3600), // exact 1.0h mountain leg!
      },
    },
    approaches: { wb: wbApps, eb: ebApps },
  };
  const sfFeeders = {
    g_i80_applegate: { feederS: 7200, feederM: 206000 },
    e_sf_bay_bridge: { feederS: 600, feederM: 8000 },
  };
  const meta = { lift_open: '09:00', lift_close: '16:00', has_evening_town: true, resort_type: 'destination_town' };

  // Current clock = 09:00 PST:
  // For 6:00 AM SF departure, compositeFeederS = 600 + appRow(6.167).dur_s (~9812s = 163.5m -> arrives Applegate at 08:43 PST).
  // Arrival at resort = 08:43 + 67m = 09:50 PST > 09:00 PST -> observed actual MUST be `inflight`, NOT `settled`!
  const solvedWb = solveAdaptiveRouteDay(routeDay, 'wb', sfFeeders, meta, '2026-12-18 09:00 PST', null, CA_CONNECTORS);
  const h6 = solvedWb.hourly.find((p) => p.hour === 6);
  assert.equal(h6.route, 'I-80 via Bay Bridge -> I-80 Applegate');
  assert.equal(h6.routeShort, 'I-80 via Bay Bridge -> I-80');
  assert.equal(h6.targetGateway, 'g_i80_applegate');
  assert.equal(resolveExplicitRouteKey(h6), 'g_i80_applegate');
  // Static feeder would give 7200 + 3600 = 10800s; composed jam MUST exceed 14500s (no static-feeder cheat!)
  assert.ok(h6.durationS >= 14500, `Expected jammed Bay Bridge duration >= 14500s, got ${h6.durationS}`);
  assert.ok(h6.reason.includes('Bay Area rush hour') && h6.reason.includes('heavy snow'));
  assert.equal(h6.attr.w, 18); // mountain weather preserved cleanly alongside urban traffic
  assert.equal(h6.actualState, 'inflight', 'Composite feederS must delay arrival past 09:00 clock into inflight');

  // Return EB: leaving resort at 15:00 with 1.0h mountain leg arrives Applegate at 16:00 -> hits the 45-min Vacaville/Bay Bridge jam!
  const solvedEb = solveAdaptiveRouteDay(routeDay, 'eb', sfFeeders, meta, '2026-12-18 09:00 PST', null, CA_CONNECTORS);
  const eb15 = solvedEb.hourly.find((p) => p.hour === 15);
  const eb18 = solvedEb.hourly.find((p) => p.hour === 18);
  assert.equal(eb15.durationS - eb18.durationS, 45 * 60);
  assert.equal(eb15.delayMin, 45);
});

test('sampleApproachRowAtHour enforces closure-boundary guard and compare.mjs unpacks compact 3-int approach_days', () => {
  const rows = [
    { h: 8, dur_s: 6800, lo_s: 6400, hi_s: 7200, delay_m: 0, cl: false, cf: 86, rel: 'high', r: 'clear approach' },
    { h: 9, dur_s: 11200, lo_s: 10500, hi_s: 12000, delay_m: 73, cl: true, cf: 45, rel: 'low', r: 'I-80 closure' },
  ];
  assert.equal(sampleApproachRowAtHour(rows, 8.3).cl, false);
  assert.equal(sampleApproachRowAtHour(rows, 8.3).dur_s, 6800);
  assert.equal(sampleApproachRowAtHour(rows, 8.7).cl, true);
  assert.equal(sampleApproachRowAtHour(rows, 8.7).dur_s, 11200);
  assert.equal(combineApproachAndMountainReason({ delay_m: 5, cl: false, r: 'clear approach' }, { r: 'snow showers' }), 'snow showers');

  // Compact compare.json unpack with 3-int tuples [dur_s, delay_m, cl]
  const dayObj = { date: '2026-12-18', day_label: 'Fri Dec 18', day_kind: 'friday', horizon_days: 1, is_holiday: false };
  const resortDayRaw = {
    wb: { g_i80_applegate: [4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17].map((h) => [h, 3600, 3300, 4000, 0, 0, 82, 0]) },
    eb: { g_i80_applegate: [12, 13, 14, 15, 16, 17, 18, 19].map((h) => [h, 3600, 3300, 4000, 0, 0, 82, 0]) },
  };
  const approachDay = {
    date: '2026-12-18',
    wb: { c_sf_i80: Array.from({ length: 15 }, (_, i) => [6812 + (i + 4 === 14 ? 2400 : 0), i + 4 === 14 ? 40 : 0, 0]) },
    eb: { c_sf_i80: Array.from({ length: 12 }, (_, i) => [6812 + (i + 12 === 16 ? 1800 : 0), i + 12 === 16 ? 30 : 0, 0]) },
  };
  const meta = {
    name: 'Palisades Tahoe', corridor_id: 'I-80', routes: { g_i80_applegate: 'I-80 Applegate' },
    lift_open: '09:00', lift_close: '16:00', has_evening_town: true, resort_type: 'destination_town',
  };
  const unpacked = unpackCompareResortDay(dayObj, resortDayRaw, meta, {
    wbMaxHour: 14,
    approachConnectors: CA_CONNECTORS,
    approachDay,
    approachHours: { wb: 4, eb: 12 },
  });
  assert.ok(unpacked.approaches?.wb?.c_sf_i80?.length === 15);
  assert.ok(unpacked.approaches.wb.c_sf_i80[10].lo_s < unpacked.approaches.wb.c_sf_i80[10].dur_s);
  assert.ok(unpacked.approaches.wb.c_sf_i80[10].hi_s > unpacked.approaches.wb.c_sf_i80[10].dur_s);

  const sfFeeders = { g_i80_applegate: { feederS: 7200, feederM: 206000 }, e_sf_bay_bridge: { feederS: 600, feederM: 8000 } };
  const solved = solveCompareResortOnDay('palisades', meta, dayObj, resortDayRaw, sfFeeders, '2026-12-18 05:00 PST', {
    dir: 'wb', arriveByHour: null, confidenceLevel: 'typical', wbMaxHour: 14,
    approachConnectors: CA_CONNECTORS, approachDay, approachHours: { wb: 4, eb: 12 },
  });
  const p6 = solved.hourly.find((h) => h.hour === 6);
  const p14 = solved.hourly.find((h) => h.hour === 14);
  assert.ok(p14.durationS - p6.durationS >= 1800, 'compare.mjs unpacked approach rush hour must propagate to 2 PM SF departure');
  assert.equal(p14.route, 'I-80 via Bay Bridge -> I-80 Applegate');
});

test('selectApproachConnectors rejects Mill Valley Bay Bridge & Berkeley Oakland Maze backtracks and admits Sac 95814 / Roseville', () => {
  const us50Conns = [
    { id: 'c_sf_us50', entry_id: 'e_sf_bay_bridge', target_gateway_id: 'g_us50_placerville', approach_corridor_id: 'I-80-BAY', short: 'I-80/US-50 via Bay Bridge', dist_m: 193920, base_s: 6744 },
    { id: 'c_rich_us50', entry_id: 'e_richmond_i80', target_gateway_id: 'g_us50_placerville', approach_corridor_id: 'I-80-BAY', short: 'I-80/US-50 via Richmond', dist_m: 174738, base_s: 6084 },
  ];
  // Real Mill Valley feederM: Bay Bridge is closer in raw localM (29.6 km < 31.4 km) ONLY via a 17.4 km south backtrack!
  const millValleyFeeders = {
    g_us50_placerville: { feederS: 10620, feederM: 208503 },
    e_sf_bay_bridge: { feederS: 1620, feederM: 29562 },
    e_richmond_i80: { feederS: 1680, feederM: 31510 },
  };
  assert.deepEqual(selectApproachConnectors('g_us50_placerville', us50Conns, millValleyFeeders).map((c) => c.id), ['c_rich_us50']);

  // Real Berkeley feederM: Oakland Maze (12.0 km) < Richmond (15.2 km) ONLY via a 10.3 km south backtrack!
  const berkeleyFeeders = {
    g_i80_applegate: { feederS: 9180, feederM: 190800 },
    e_oakland_maze: { feederS: 720, feederM: 12000 },
    e_richmond_i80: { feederS: 900, feederM: 15200 },
  };
  assert.deepEqual(selectApproachConnectors('g_i80_applegate', CA_CONNECTORS, berkeleyFeeders).map((c) => c.id), ['c_rich_i80']);

  // Real Downtown Sacramento (95814) & Roseville hub absorb 0.08-deg OSRM grid bilinear cone-lift cleanly!
  const sacConns = [
    ...CA_CONNECTORS,
    { id: 'c_sac_i80', entry_id: 'e_sac_i80', target_gateway_id: 'g_i80_applegate', approach_corridor_id: 'I-80-BAY', short: 'I-80 via Sacramento', dist_m: 65282, base_s: 2247 },
  ];
  const sac95814Feeders = {
    g_i80_applegate: { feederS: 3300, feederM: 68228 },
    e_sac_i80: { feederS: 660, feederM: 11279 },
    e_roseville_i80: { feederS: 1680, feederM: 29656 },
  };
  assert.deepEqual(selectApproachConnectors('g_i80_applegate', sacConns, sac95814Feeders).map((c) => c.id), ['c_sac_i80']);

  const rosevilleFeeders = {
    g_i80_applegate: { feederS: 2193, feederM: 42195 },
    e_roseville_i80: { feederS: 708, feederM: 10560 },
  };
  assert.deepEqual(selectApproachConnectors('g_i80_applegate', sacConns, rosevilleFeeders).map((c) => c.id), ['c_rsvl_i80']);

  // All 12 CA corridor guide slugs present for MCP get_live_status canonical links
  for (const [cid, slug] of [
    ['I-80-BAY', 'i-80-bay'], ['US-50-VALLEY', 'us-50-valley'], ['I-680', 'i-680'],
    ['SR-28', 'sr-28'], ['NV-28', 'nv-28'], ['NV-50', 'nv-50'], ['NV-207', 'nv-207'],
  ]) {
    assert.equal(CORRIDOR_GUIDE_SLUGS[cid], slug);
  }
});

test('cross-divide catchment_side filter blocks west-slope return leak to I-80 Verdi / NV-50 and preserves Truckee/SLT & CO', () => {
  assert.equal(CATCHMENT_CROSS_DIVIDE_MARGIN_M, 80000);

  // 1. interpFeeders emits catchmentSide ONLY when gateway declares catchment_side (CO untouched)
  const coGrid = {
    bounds: { lat_min: 39.5, lat_max: 40.0, lon_min: -105.5, lon_max: -105.0, step_deg: 0.5, rows: 2, cols: 2 },
    gateways: [{ id: 'g_i70_morrison' }, { id: 'g_us6_golden' }],
    dur_min: [15, 18, 16, 19, 14, 17, 15, 18],
    dist_km: [20, 24, 21, 25, 19, 23, 20, 24],
  };
  const coMap = interpFeeders(coGrid, 39.75, -105.25);
  assert.equal('catchmentSide' in coMap.g_i70_morrison, false);
  assert.equal(classifyOriginCatchmentSide({ gatewayIds: ['g_i70_morrison', 'g_us6_golden'], feederMap: coMap }), null);

  const caGrid = {
    bounds: { lat_min: 38.0, lat_max: 39.0, lon_min: -122.0, lon_max: -121.0, step_deg: 1.0, rows: 2, cols: 2 },
    gateways: [
      { id: 'g_i80_applegate', catchment_side: 'west_slope' },
      { id: 'g_i80_verdi', catchment_side: 'east_slope' },
    ],
    dur_min: [90, 175, 90, 175, 90, 175, 90, 175],
    dist_km: [190, 320, 190, 320, 190, 320, 190, 320],
  };
  const caMap = interpFeeders(caGrid, 38.5, -121.5);
  assert.equal(caMap.g_i80_applegate.catchmentSide, 'west_slope');
  assert.equal(caMap.g_i80_verdi.catchmentSide, 'east_slope');

  // 2. Sat Dec 26 Donner storm return: g_i80_applegate carries +116m delay while g_i80_verdi has +11m.
  // West-slope origins MUST stay on g_i80_applegate (never route home via I-80 Verdi).
  const stormDay = {
    date: '2026-12-26', day_label: 'Sat Dec 26', day_kind: 'weekend', horizon_days: 0, is_holiday: true,
    wb: {
      g_i80_applegate: { route: 'I-80 Applegate', dist_m: 108000, compass: 'eb', hours: makeMtnRows([5, 6, 7, 8, 9, 10], () => 11040, () => ({ d_m: 116, st: 'CONGESTED', r: 'heavy snow, chain control check' })) },
      g_i80_verdi: { route: 'I-80 Verdi', dist_m: 44000, compass: 'wb', hours: makeMtnRows([5, 6, 7, 8, 9, 10], () => 2600, () => ({ d_m: 11, st: 'SLOW', r: 'snow showers' })) },
    },
    eb: {
      g_i80_applegate: { route: 'I-80 Applegate', dist_m: 108000, compass: 'wb', hours: makeMtnRows([12, 13, 14, 15, 16, 17, 18, 19], () => 11040, () => ({ d_m: 116, st: 'CONGESTED', r: 'heavy snow, chain control check' })) },
      g_i80_verdi: { route: 'I-80 Verdi', dist_m: 44000, compass: 'eb', hours: makeMtnRows([12, 13, 14, 15, 16, 17, 18, 19], () => 2600, () => ({ d_m: 11, st: 'SLOW', r: 'snow showers' })) },
    },
    approaches: {
      wb: { c_sf_i80: makeAppRows([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18], 6812, () => 0), c_rsvl_i80: makeAppRows([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18], 1315, () => 0), c_rich_i80: makeAppRows([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18], 6152, () => 0) },
      eb: { c_sf_i80: makeAppRows([12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23], 6812, () => 0), c_rsvl_i80: makeAppRows([12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23], 1315, () => 0), c_rich_i80: makeAppRows([12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23], 6152, () => 0) },
    },
  };
  const meta = { lift_open: '09:00', lift_close: '16:00', has_evening_town: true, resort_type: 'destination_town', routes: { g_i80_applegate: 'I-80 Applegate', g_i80_verdi: 'I-80 Verdi' } };
  const westCases = [
    ['SF', { g_i80_applegate: { feederS: 8300, feederM: 207500, catchmentSide: 'west_slope' }, g_us50_placerville: { feederS: 8400, feederM: 206500, catchmentSide: 'west_slope' }, g_i80_verdi: { feederS: 12900, feederM: 336500, catchmentSide: 'east_slope' }, g_nv50_carson: { feederS: 14400, feederM: 344500, catchmentSide: 'east_slope' }, e_sf_bay_bridge: { feederS: 480, feederM: 6000 } }],
    ['Roseville', { g_i80_applegate: { feederS: 2193, feederM: 42200, catchmentSide: 'west_slope' }, g_us50_placerville: { feederS: 2800, feederM: 56400, catchmentSide: 'west_slope' }, g_i80_verdi: { feederS: 7200, feederM: 171500, catchmentSide: 'east_slope' }, g_nv50_carson: { feederS: 9200, feederM: 201200, catchmentSide: 'east_slope' }, e_roseville_i80: { feederS: 600, feederM: 10000 } }],
    ['Mill Valley 94941', { g_i80_applegate: { feederS: 8400, feederM: 209300, catchmentSide: 'west_slope' }, g_us50_placerville: { feederS: 8500, feederM: 208400, catchmentSide: 'west_slope' }, g_i80_verdi: { feederS: 13000, feederM: 338400, catchmentSide: 'east_slope' }, e_richmond_i80: { feederS: 1680, feederM: 31500 } }],
    ['Auburn (no connector)', { g_i80_applegate: { feederS: 900, feederM: 20400, catchmentSide: 'west_slope' }, g_i80_verdi: { feederS: 6200, feederM: 149400, catchmentSide: 'east_slope' } }],
  ];
  for (const [label, fMap] of westCases) {
    for (const dir of ['wb', 'eb']) {
      const solved = solveAdaptiveRouteDay(stormDay, dir, fMap, meta, '2026-12-26 06:00 PST', null, CA_CONNECTORS);
      assert.ok(solved.hourly.length > 0, `${label} ${dir} must produce hourly curve`);
      for (const pt of solved.hourly) {
        assert.ok(!pt.route.includes('Verdi'), `${label} ${dir} h=${pt.hour} leaked to east-slope: ${pt.route}`);
        assert.equal(pt.delayMin, 116, `${label} ${dir} h=${pt.hour} must carry Donner storm delay`);
      }
    }
  }

  // 3. East-slope (Reno) MUST exclude west-slope gateways even when Verdi has +116m delay and Applegate is clear
  const renoFeeders = {
    g_i80_applegate: { feederS: 6600, feederM: 156700, catchmentSide: 'west_slope' },
    g_i80_verdi: { feederS: 1000, feederM: 20700, catchmentSide: 'east_slope' },
    g_nv431_reno: { feederS: 1300, feederM: 27200, catchmentSide: 'east_slope' },
  };
  assert.equal(classifyOriginCatchmentSide({ gatewayIds: ['g_i80_applegate', 'g_i80_verdi'], feederMap: renoFeeders }), 'east_slope');
  assert.deepEqual(filterGatewayIdsByCatchmentSide({ gatewayIds: ['g_i80_applegate', 'g_i80_verdi'], feederMap: renoFeeders }), ['g_i80_verdi']);

  // 4. In-basin hubs (Truckee 67.8 km diff, South Lake Tahoe 58.2 km diff) remain neutral and keep all gateways
  const truckeeFeeders = {
    g_i80_applegate: { feederS: 4400, feederM: 109500, catchmentSide: 'west_slope' },
    g_us50_placerville: { feederS: 6300, feederM: 157000, catchmentSide: 'west_slope' },
    g_i80_verdi: { feederS: 1800, feederM: 41700, catchmentSide: 'east_slope' },
    g_nv50_carson: { feederS: 3000, feederM: 67800, catchmentSide: 'east_slope' },
  };
  const sltFeeders = {
    g_i80_applegate: { feederS: 6400, feederM: 151100, catchmentSide: 'west_slope' },
    g_us50_placerville: { feederS: 4500, feederM: 100800, catchmentSide: 'west_slope' },
    g_i80_verdi: { feederS: 4800, feederM: 115000, catchmentSide: 'east_slope' },
    g_nv50_carson: { feederS: 2000, feederM: 42600, catchmentSide: 'east_slope' },
  };
  assert.equal(classifyOriginCatchmentSide({ gatewayIds: ['g_i80_applegate', 'g_i80_verdi'], feederMap: truckeeFeeders }), null);
  assert.equal(classifyOriginCatchmentSide({ gatewayIds: ['g_us50_placerville', 'g_nv50_carson'], feederMap: sltFeeders }), null);

  // 5. MCP compare.mjs solver inherits exact catchment_side filtering (Roseville -> Heavenly return never picks NV-50)
  const cmpDay = { date: '2026-12-26', day_label: 'Sat Dec 26', day_kind: 'weekend', horizon_days: 0, is_holiday: true };
  const cmpRaw = {
    wb: {
      g_us50_placerville: [5, 6, 7, 8, 9, 10].map((h) => [h, 11400, 10200, 12600, 110, 0, 80, 0]),
      g_nv50_carson: [5, 6, 7, 8, 9, 10].map((h) => [h, 2400, 2100, 2700, 15, 0, 80, 0]),
    },
    eb: {
      g_us50_placerville: [12, 13, 14, 15, 16, 17].map((h) => [h, 11400, 10200, 12600, 110, 0, 80, 0]),
      g_nv50_carson: [12, 13, 14, 15, 16, 17].map((h) => [h, 2400, 2100, 2700, 15, 0, 80, 0]),
    },
  };
  const hvnMeta = { ...meta, name: 'Heavenly', corridor_id: 'US-50', routes: { g_us50_placerville: 'US-50 Placerville', g_nv50_carson: 'NV-50 / Kingsbury' } };
  const cmpSolved = solveCompareResortOnDay('heavenly', hvnMeta, cmpDay, cmpRaw, westCases[1][1], '2026-12-26 06:00 PST', {
    dir: 'eb', arriveByHour: null, confidenceLevel: 'typical', wbMaxHour: 14,
  });
  assert.ok(cmpSolved.hourly.every((pt) => pt.route === 'US-50 Placerville'), 'MCP Roseville -> Heavenly EB must never leak to NV-50');
});

test('in-basin local routing aligns Truckee 96161, SLT 96150, Tahoe City 96145, Incline 89451 across PWA & MCP without touching outer metros or CO', () => {
  const caBounds = { lat_min: 38.78, lat_max: 39.38, lon_min: -120.38, lon_max: -119.84 };
  const palMeta = {
    name: 'Palisades Tahoe', corridor_id: 'SR-89', lift_open: '09:00', lift_close: '16:00',
    has_evening_town: true, resort_type: 'destination_town',
    routes: { g_i80_applegate: 'I-80 Applegate', g_i80_verdi: 'I-80 Verdi' },
    in_basin: {
      lat: 39.1969, lon: -120.2358, route: 'Local (SR-89)', ref_dist_m: 50500, ref_base_s: 2220,
      is_spur: true, to_compass: 'sb', from_compass: 'nb', bounds: caBounds,
      gw_dists: { g_i80_applegate: 109400, g_i80_verdi: 50500 },
      anchors: [
        { id: 'truckee', lat: 39.328, lon: -120.1833, dist_m: 16300, base_s: 960 },
        { id: 'south-lake-tahoe', lat: 38.9399, lon: -119.9772, dist_m: 58000, base_s: 3360 },
      ],
    },
  };
  const hvnMeta = {
    name: 'Heavenly', corridor_id: 'US-50', lift_open: '09:00', lift_close: '16:00',
    has_evening_town: true, resort_type: 'destination_town',
    routes: { g_us50_placerville: 'US-50 Placerville', g_nv50_carson: 'NV-50 / Kingsbury' },
    in_basin: {
      lat: 38.9353, lon: -119.94, route: 'Local (US-50)', ref_dist_m: 41800, ref_base_s: 2100,
      is_spur: false, to_compass: 'eb', from_compass: 'wb', bounds: caBounds,
      gw_dists: { g_us50_placerville: 105500, g_nv50_carson: 41800 },
      anchors: [
        { id: 'truckee', lat: 39.328, lon: -120.1833, dist_m: 67000, base_s: 3720 },
        { id: 'south-lake-tahoe', lat: 38.9399, lon: -119.9772, dist_m: 4800, base_s: 540 },
      ],
    },
  };
  const palDay = {
    date: '2026-12-27', day_label: 'Sun Dec 27', day_kind: 'weekend', horizon_days: 1, is_holiday: false,
    wb: {
      g_i80_applegate: { route: 'I-80 Applegate', dist_m: 109400, compass: 'eb', hours: makeMtnRows([6, 7, 8, 9, 10], () => 7800, () => ({ d_m: 62, st: 'CONGESTED', r: 'chain control check, heavy snow' })) },
      g_i80_verdi: { route: 'I-80 Verdi', dist_m: 50500, compass: 'wb', hours: makeMtnRows([6, 7, 8, 9, 10], () => 5340, () => ({ d_m: 52, st: 'CONGESTED', r: 'chain control check, heavy snow' })) },
    },
    eb: {
      g_i80_applegate: { route: 'I-80 Applegate', dist_m: 109400, compass: 'wb', hours: makeMtnRows([12, 13, 14, 15, 16], () => 7800, () => ({ d_m: 62, st: 'CONGESTED', r: 'heavy snow' })) },
      g_i80_verdi: { route: 'I-80 Verdi', dist_m: 50500, compass: 'eb', hours: makeMtnRows([12, 13, 14, 15, 16], () => 3000, () => ({ d_m: 13, st: 'SLOW', r: 'heavy snow' })) },
    },
    local: {
      wb: [6, 7, 8, 9, 10].map((h) => ({ h, d_s: 1200, lo_d_s: 600, hi_d_s: 1800, cl: false, st: 'SLOW', r: 'heavy snow', cf: 78, sn: 5.0, tc: -2.0, past: false })),
      eb: [12, 13, 14, 15, 16].map((h) => ({ h, d_s: 1200, lo_d_s: 600, hi_d_s: 1800, cl: false, st: 'SLOW', r: 'heavy snow', cf: 78, sn: 5.0, tc: -2.0, past: false })),
    },
  };
  const hvnCmpDay = { date: '2026-12-27', day_label: 'Sun Dec 27', day_kind: 'weekend', horizon_days: 1, is_holiday: false };
  const hvnCmpRaw = {
    wb: {
      g_us50_placerville: [6, 7, 8, 9, 10].map((h) => [h, 8400, 7400, 9600, 62, 0, 78, 0]),
      g_nv50_carson: [6, 7, 8, 9, 10].map((h) => [h, 6180, 5200, 7200, 68, 0, 78, 0]),
    },
    eb: {
      g_us50_placerville: [12, 13, 14, 15, 16].map((h) => [h, 8400, 7400, 9600, 62, 0, 78, 0]),
      g_nv50_carson: [12, 13, 14, 15, 16].map((h) => [h, 2800, 2400, 3400, 12, 0, 78, 0]),
    },
    local: {
      wb: [6, 7, 8, 9, 10].map((h) => [h, 1080, 540, 1620, 0, 78, 0]),
      eb: [12, 13, 14, 15, 16].map((h) => [h, 1080, 540, 1620, 0, 78, 0]),
    },
  };

  const trkFeeders = {
    g_i80_applegate: { feederS: 4400, feederM: 109500, catchmentSide: 'west_slope' },
    g_i80_verdi: { feederS: 1800, feederM: 41700, catchmentSide: 'east_slope' },
    g_us50_placerville: { feederS: 6300, feederM: 157000, catchmentSide: 'west_slope' },
    g_nv50_carson: { feederS: 3000, feederM: 67800, catchmentSide: 'east_slope' },
  };
  Object.defineProperty(trkFeeders, '_origin', { value: { lat: 39.3503, lon: -120.2289 }, enumerable: false });

  const palTrk = solveAdaptiveRouteDay(palDay, 'wb', trkFeeders, palMeta, '2026-12-26 14:00 PST');
  assert.equal(palTrk.recommendedRoute, 'Local (SR-89)');
  assert.equal(palTrk.altRoute, null);
  const palBest = palTrk.hourly.find((h) => h.hour === palTrk.bestHour);
  assert.ok(palBest.durationS >= 1200 && palBest.durationS <= 1500, `Expected ~22m Local (SR-89), got ${palBest.durationS}s`);

  const hvnCmpTrk = solveCompareResortOnDay('heavenly', hvnMeta, hvnCmpDay, hvnCmpRaw, trkFeeders, '2026-12-26 14:00 PST', {
    dir: 'wb', arriveByHour: null, confidenceLevel: 'typical', wbMaxHour: 14,
  });
  assert.equal(hvnCmpTrk.bestPt.route, 'Local (US-50)');
  assert.ok(hvnCmpTrk.bestPt.durationS >= 4600 && hvnCmpTrk.bestPt.durationS <= 5000, `Expected ~80m Local (US-50), got ${hvnCmpTrk.bestPt.durationS}s`);

  for (const [label, lat, lon] of [['Tahoe City 96145', 39.18, -120.152], ['Incline 89451', 39.2679, -119.9432]]) {
    const fIn = { ...trkFeeders };
    Object.defineProperty(fIn, '_origin', { value: { lat, lon }, enumerable: false });
    const sol = solveAdaptiveRouteDay(palDay, 'wb', fIn, palMeta, '2026-12-26 14:00 PST');
    assert.equal(sol.recommendedRoute, 'Local (SR-89)', `${label} must use Local (SR-89)`);
  }

  const renoFeeders = {
    g_i80_applegate: { feederS: 6600, feederM: 156700, catchmentSide: 'west_slope' },
    g_i80_verdi: { feederS: 1000, feederM: 20700, catchmentSide: 'east_slope' },
  };
  Object.defineProperty(renoFeeders, '_origin', { value: { lat: 39.5296, lon: -119.8138 }, enumerable: false });
  const palReno = solveAdaptiveRouteDay(palDay, 'wb', renoFeeders, palMeta, '2026-12-26 14:00 PST');
  assert.equal(palReno.recommendedRoute, 'I-80 Verdi');
});
