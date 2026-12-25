import test from 'node:test';
import assert from 'node:assert/strict';

import { parseFeedNowMin, resolveObservedActual } from '../js/core/observed_actuals.js';
import { sampleGatewayRowAtHour, solveAdaptiveRouteDay } from '../js/view_model.js';
import { solveCompareResortOnDay, unpackCompareResortDay } from '../mcp/compare.mjs';

function makeRow(h, mS, extra = {}) {
  return {
    h,
    m_s: mS,
    lo_s: extra.lo_s ?? Math.round(mS * 0.92),
    hi_s: extra.hi_s ?? Math.round(mS * 1.12),
    d_m: extra.d_m ?? Math.max(0, Math.round((mS - 3600) / 60)),
    st: extra.st ?? (extra.cl ? 'CLOSED' : mS >= 5400 ? 'CONGESTED' : mS >= 4200 ? 'SLOW' : 'OPEN'),
    cl: Boolean(extra.cl),
    cf: extra.cf ?? 80,
    sn: extra.sn ?? 0,
    tc: extra.tc ?? -4.0,
    r: extra.r ?? `hour-${h}`,
    rel: extra.rel ?? 'high',
    attr: extra.attr ?? { t: Math.max(0, Math.round((mS - 3600) / 60)), w: 0, l: 0 },
    past: Boolean(extra.past),
    ...extra,
  };
}

test('SF (+2h18m) and CO Springs (+1h15m) outbound arrival-time shift evaluates Donner & Morrison at arrival clock while EB stays unshifted', () => {
  const sfFeederS = 8280; // 2h18m -> +2.3h
  const cosFeederS = 4500; // 1h15m -> +1.25h

  const donnerGw = {
    route: 'I-80 Applegate',
    dist_m: 92000,
    hours: [
      makeRow(4, 3400, { d_m: 0, cf: 90, sn: 0, attr: { t: 0, w: 0, l: 0 }, r: 'clear 4a' }),
      makeRow(5, 3500, { d_m: 0, cf: 88, sn: 0, attr: { t: 0, w: 0, l: 0 }, r: 'clear 5a' }),
      makeRow(6, 4200, { d_m: 10, cf: 84, sn: 1, attr: { t: 10, w: 0, l: 0 }, r: 'building 6a' }),
      makeRow(7, 5400, { d_m: 30, cf: 76, sn: 3, attr: { t: 20, w: 10, l: 0 }, r: 'peak 7a' }),
      makeRow(8, 6400, { d_m: 50, cf: 66, sn: 5, attr: { t: 30, w: 20, l: 0 }, r: 'jam 8a' }),
      makeRow(14, 4000, { d_m: 10, cf: 80, sn: 0, attr: { t: 10, w: 0, l: 0 }, r: 'midday 2p' }),
    ],
    tail_hours: [
      makeRow(15, 4300, { d_m: 15, cf: 78, sn: 1, r: 'tail 3p' }),
      makeRow(16, 4800, { d_m: 20, cf: 74, sn: 2, r: 'tail 4p' }),
      makeRow(17, 5200, { d_m: 30, cf: 70, sn: 3, r: 'tail 5p' }),
    ],
  };

  // 5 AM SF departure reaches Applegate at 7:18 AM (7.30h -> 70% of 7 AM 5400s + 30% of 8 AM 6400s = 5700s!)
  const routeDayCa = {
    date: '2026-12-12',
    day_label: 'Sat Dec 12',
    horizon_days: 1,
    day_kind: 'weekend',
    is_holiday: false,
    wb: { g_i80_applegate: donnerGw },
    eb: { g_i80_applegate: donnerGw },
  };
  const metaCa = { lift_open: '09:00', lift_close: '16:00', has_evening_town: true, resort_type: 'destination_town' };
  const solvedSfWb = solveAdaptiveRouteDay(
    routeDayCa,
    'to_mountain',
    { g_i80_applegate: { feederS: sfFeederS, feederM: 206000 } },
    metaCa,
  );
  // Output X-axis preserves strictly hours (NOT tail_hours)
  assert.deepEqual(solvedSfWb.hourly.map((h) => h.hour), [4, 5, 6, 7, 8, 14]);
  const sf5a = solvedSfWb.hourly.find((h) => h.hour === 5);
  assert.equal(sf5a.durationS, sfFeederS + Math.round(5400 + 0.3 * (6400 - 5400))); // 8280 + 5700 = 13980 (NOT 8280 + 3500!)
  assert.equal(sf5a.delayMin, Math.round(30 + 0.3 * (50 - 30))); // 36
  assert.equal(sf5a.confidence, Math.round(76 + 0.3 * (66 - 76))); // 73
  assert.deepEqual(sf5a.attr, { t: 23, w: 13, l: 0 });
  assert.equal(sf5a.snowMmH, 3.6);
  assert.equal(sf5a.reason, 'peak 7a');

  // 14:00 SF departure reaches Applegate at 16:18 (16.30h -> uses tail_hours 16 & 17!)
  const sf2p = solvedSfWb.hourly.find((h) => h.hour === 14);
  assert.equal(sf2p.durationS, sfFeederS + Math.round(4800 + 0.3 * (5200 - 4800))); // 8280 + 4920

  // EB return has zero shift: departing resort at 7 AM uses 7 AM mountain leg directly
  const solvedSfEb = solveAdaptiveRouteDay(
    routeDayCa,
    'from_mountain',
    { g_i80_applegate: { feederS: sfFeederS, feederM: 206000 } },
    metaCa,
  );
  const sfEb7a = solvedSfEb.hourly.find((h) => h.hour === 7);
  assert.equal(sfEb7a.durationS, sfFeederS + 5400);

  // CO Springs (+1h15m = +1.25h) departing 5:00 AM evaluates Morrison at 6:15 AM (75% of 6a + 25% of 7a)
  const solvedCosWb = solveAdaptiveRouteDay(
    routeDayCa,
    'wb',
    { g_i80_applegate: { feederS: cosFeederS, feederM: 112000 } },
    metaCa,
  );
  const cos5a = solvedCosWb.hourly.find((h) => h.hour === 5);
  assert.equal(cos5a.durationS, cosFeederS + Math.round(4200 + 0.25 * (5400 - 4200))); // 4500 + 4500 = 9000
  assert.equal(cos5a.delayMin, Math.round(10 + 0.25 * (30 - 10))); // 15

  // Clamping above max tail hour (e.g., 14 + 5h = 19 -> clamps cleanly to 17, never NaN)
  const clamped = sampleGatewayRowAtHour(donnerGw, 19.4, false);
  assert.equal(clamped.m_s, 5200);
  assert.equal(clamped.r, 'tail 5p');
});

test('closure-boundary guard never averages a 90m closure into an open hour and handles discrete fields + conservative rel', () => {
  const gwBlock = {
    route: 'I-80 Applegate',
    dist_m: 92000,
    hours: [
      makeRow(7, 3600, { d_m: 0, st: 'OPEN', cl: false, cf: 88, rel: 'high', r: 'open at 7a', alt_only: false, x_s: 0, x_label: '' }),
      makeRow(8, 9000, { d_m: 90, st: 'CLOSED', cl: true, cf: 40, rel: 'low', r: 'I-80 closed', alt_only: true, x_s: 5400, x_label: 'closure' }),
      makeRow(9, 4200, { d_m: 10, st: 'SLOW', cl: false, cf: 82, rel: 'high', r: 'reopened 9a', alt_only: false, x_s: 120, x_label: 'slow' }),
      makeRow(10, 4800, { d_m: 20, st: 'SLOW', cl: false, cf: 64, rel: 'moderate', r: 'busy 10a', alt_only: true, x_s: 600, x_label: 'meter' }),
    ],
  };

  // Closure boundary: 7.3 (<=0.5) picks open 7a verbatim; 7.5 (<=0.5) picks open 7a; 7.7 (>0.5) picks closed 8a verbatim
  const s73 = sampleGatewayRowAtHour(gwBlock, 7.3, false);
  assert.equal(s73.cl, false);
  assert.equal(s73.m_s, 3600);
  assert.equal(s73.d_m, 0);
  assert.equal(s73.st, 'OPEN');
  assert.equal(s73.r, 'open at 7a');

  const s75 = sampleGatewayRowAtHour(gwBlock, 7.5, false);
  assert.equal(s75.cl, false);
  assert.equal(s75.m_s, 3600);

  const s77 = sampleGatewayRowAtHour(gwBlock, 7.7, false);
  assert.equal(s77.cl, true);
  assert.equal(s77.m_s, 9000);
  assert.equal(s77.d_m, 90);
  assert.equal(s77.st, 'CLOSED');
  assert.equal(s77.alt_only, true);
  assert.equal(s77.x_s, 5400);
  assert.equal(s77.x_label, 'closure');

  // Open-to-open interior (9.5): conservative worst rel ('high' vs 'moderate' -> 'moderate'), discrete fields from nearest (lo at 0.5)
  const s95 = sampleGatewayRowAtHour(gwBlock, 9.5, false);
  assert.equal(s95.m_s, 4500);
  assert.equal(s95.rel, 'moderate');
  assert.equal(s95.alt_only, false);
  assert.equal(s95.x_s, 120);
  assert.equal(s95.x_label, 'slow');

  // Outside interior band (<=0.15 -> lo.rel 'high'; >=0.85 -> hi.rel 'moderate', discrete fields from hi)
  const s91 = sampleGatewayRowAtHour(gwBlock, 9.1, false);
  assert.equal(s91.rel, 'high');
  const s99 = sampleGatewayRowAtHour(gwBlock, 9.9, false);
  assert.equal(s99.rel, 'moderate');
  assert.equal(s99.alt_only, true);
  assert.equal(s99.x_s, 600);
  assert.equal(s99.x_label, 'meter');
});

test('departure-clock past invariant preserves past=true for 09:00 SF departure at 10:00 even when Applegate arrival 11:18 is future', () => {
  const sfFeederS = 8280; // 2h18m
  const gwBlock = {
    route: 'I-80 Applegate',
    dist_m: 92000,
    hours: [
      makeRow(9, 4000, { past: true, r: '9a past' }),
      makeRow(10, 4400, { past: false, r: '10a now' }),
      makeRow(11, 5000, { past: false, r: '11a future' }),
      makeRow(12, 5600, { past: false, r: '12p future' }),
    ],
  };
  const routeDay = {
    date: '2026-12-12',
    day_label: 'Sat Dec 12',
    horizon_days: 0,
    day_kind: 'weekend',
    is_holiday: false,
    wb: { g_i80_applegate: gwBlock },
    eb: {},
  };
  const solved = solveAdaptiveRouteDay(
    routeDay,
    'to_mountain',
    { g_i80_applegate: { feederS: sfFeederS, feederM: 206000 } },
    { lift_open: '09:00', lift_close: '16:00', has_evening_town: true },
    '2026-12-12 10:00 PST',
  );
  const h9 = solved.hourly.find((h) => h.hour === 9);
  assert.equal(h9.past, true);
  // Mountain leg is still evaluated causally at 11:18 (11.3h -> 5000 + 0.3*(5600-5000) = 5180s)
  assert.equal(h9.durationS, sfFeederS + 5180);
  // Pre-gateway causality gate suppresses observed actuals since 11:18 > 10:00
  assert.equal(h9.actualS, null);
});

test('observed_actuals.js unsettled 15:05 guard never treats !hi.past as settled and interpolates CA PeMS tail_hours actuals causally', () => {
  const sfFeederS = 8280; // 2h18m -> 12:00 dep enters Applegate at 14:18 (14.3h)
  const evalRowsAt1505 = [
    makeRow(12, 4100, { past: true, act_s: 3900, act_st: 'settled', act_cov: 90, act_mph: 55 }),
    makeRow(13, 4200, { past: true, act_s: 4000, act_st: 'settled', act_cov: 90, act_mph: 54 }),
    makeRow(14, 4400, { past: true, act_s: 1800, act_st: 'settled', act_cov: 88, act_mph: 58 }),
    // h=15 is NOT past at 15:05 (even if an unsettled row carried a provisional act_s, !past must reject it!)
    makeRow(15, 4800, { past: false, act_s: 5200, act_st: 'settled', act_cov: 85, act_mph: 44 }),
  ];

  const feedNow1505 = parseFeedNowMin('2026-12-12 15:05 PST', '2026-12-12');
  const at1505 = resolveObservedActual({
    dir: 'to_mountain',
    hour: 12,
    feederS: sfFeederS,
    row: evalRowsAt1505[0],
    obsBins: null,
    evalRows: evalRowsAt1505,
    feedNowMin: feedNow1505,
  });
  // Falls back strictly to lo (h=14, 1800s) with status 'inflight'; NEVER falsely 'settled' even though 12:00 + 2h18m + 30m = 14:48 <= 15:05!
  assert.equal(at1505.actualS, sfFeederS + 1800);
  assert.equal(at1505.actualState, 'inflight');

  // At 17:30 once tail_hours 15 & 16 are both past & settled, 12:00 (14:18) and 13:00 (15:18) interpolate cleanly & settle
  const evalRowsAt1730 = [
    makeRow(12, 4100, { past: true, act_s: 3900, act_st: 'settled', act_cov: 90, act_mph: 55 }),
    makeRow(13, 4200, { past: true, act_s: 4000, act_st: 'settled', act_cov: 90, act_mph: 54 }),
    makeRow(14, 4400, { past: true, act_s: 4200, act_st: 'settled', act_cov: 88, act_mph: 52 }),
    makeRow(15, 4800, { past: true, act_s: 5000, act_st: 'settled', act_cov: 84, act_mph: 46 }),
    makeRow(16, 5000, { past: true, act_s: 5400, act_st: 'settled', act_cov: 82, act_mph: 42 }),
  ];
  const feedNow1730 = parseFeedNowMin('2026-12-12 17:30 PST', '2026-12-12');
  const sf13At1730 = resolveObservedActual({
    dir: 'to_mountain',
    hour: 13,
    feederS: sfFeederS,
    row: evalRowsAt1730[1],
    obsBins: null,
    evalRows: evalRowsAt1730,
    feedNowMin: feedNow1730,
  });
  // 13:00 + 2h18m = 15:18 -> 5000 + 0.3*(5400 - 5000) = 5120s; arrives 16:43 <= 17:30 -> settled!
  assert.equal(sf13At1730.actualS, sfFeederS + 5120);
  assert.equal(sf13At1730.actualState, 'settled');
  assert.equal(sf13At1730.actualCovPct, 82);
});

test('compare.mjs unpacks packed wb tail tuples using wb_max_hour and solves shifted compare_resorts accurately', () => {
  const dayObj = { date: '2026-12-12', day_label: 'Sat Dec 12', day_kind: 'weekend', horizon_days: 1, is_holiday: false };
  const resortDayRaw = {
    wb: {
      g_i80_applegate: [
        [4, 3400, 3200, 3700, 0, 0, 88, 0],
        [5, 3500, 3300, 3800, 0, 0, 86, 0],
        [14, 4000, 3700, 4400, 10, 0, 82, 0],
        [15, 4300, 4000, 4700, 15, 0, 80, 0],
        [16, 4800, 4400, 5300, 25, 0, 76, 0],
        [17, 5400, 4900, 6000, 35, 0, 72, 0],
      ],
    },
    eb: {
      g_i80_applegate: [
        [12, 3800, 3500, 4100, 5, 0, 84, 0],
        [16, 5600, 5000, 6300, 35, 0, 78, 0],
      ],
    },
  };
  const meta = {
    name: 'Palisades Tahoe',
    routes: { g_i80_applegate: 'I-80 Applegate' },
    lift_open: '09:00',
    lift_close: '16:00',
    has_evening_town: true,
    resort_type: 'destination_town',
  };

  const unpacked = unpackCompareResortDay(dayObj, resortDayRaw, meta, { wbMaxHour: 14 });
  assert.deepEqual(unpacked.wb.g_i80_applegate.hours.map((r) => r.h), [4, 5, 14]);
  assert.deepEqual(unpacked.wb.g_i80_applegate.tail_hours.map((r) => r.h), [15, 16, 17]);
  assert.deepEqual(unpacked.eb.g_i80_applegate.hours.map((r) => r.h), [12, 16]);
  assert.equal(unpacked.eb.g_i80_applegate.tail_hours, undefined);

  // Night-skiing resort override (wb_max_hour: 19) keeps hours 15..19 in hours and splits only >19 into tail_hours
  const borealRaw = {
    wb: {
      g_i80_applegate: [
        [14, 4000, 3700, 4400, 10, 0, 82, 0],
        [19, 4500, 4100, 4900, 15, 0, 80, 0],
        [20, 4200, 3900, 4600, 10, 0, 80, 0],
        [21, 3900, 3600, 4300, 5, 0, 82, 0],
      ],
    },
    eb: {},
  };
  const unpackedBoreal = unpackCompareResortDay(dayObj, borealRaw, { ...meta, wb_max_hour: 19 }, { wbMaxHour: 14 });
  assert.deepEqual(unpackedBoreal.wb.g_i80_applegate.hours.map((r) => r.h), [14, 19]);
  assert.deepEqual(unpackedBoreal.wb.g_i80_applegate.tail_hours.map((r) => r.h), [20, 21]);

  // solveCompareResortOnDay evaluates SF 14:00 using unpacked tail_hours 16 & 17 (16.3h -> 4800 + 0.3*600 = 4980s)
  const solvedCmp = solveCompareResortOnDay(
    'palisades',
    meta,
    dayObj,
    resortDayRaw,
    { g_i80_applegate: { feederS: 8280, feederM: 206000 } },
    '2026-12-11 19:00 PST',
    { dir: 'to_mountain', arriveByHour: null, confidenceLevel: 'typical', wbMaxHour: 14 },
  );
  const cmp14 = solvedCmp.hourly.find((h) => h.hour === 14);
  assert.equal(cmp14.durationS, 8280 + Math.round(4800 + 0.3 * (5400 - 4800)));
});
