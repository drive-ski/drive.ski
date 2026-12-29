import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildObservedActualStatParts,
  formatActualScopeNote,
  formatActualScopeSuffix,
  lookupObservedBin,
  parseFeedNowMin,
  resolveObservedActual,
} from '../js/core/observed_actuals.js';
import { buildWaveCurveSvg } from '../js/curve.js';
import { encodeGeohash } from '../js/geohash.js';
import { renderReceiptsSheetContent } from '../js/sheets/receipts.js';
import { buildReliabilityMeter, buildTripViewModel } from '../js/view_model.js';
import { buildPastMissExplanation } from '../js/why_sheet.js';
import { executeTool } from '../mcp/tools.mjs';

function makeFrontRangeFeeders() {
  // 2x2 grid covering Golden (SW, 7m), Denver (SE, 22m), Boulder (NW, 45m), Fort Collins (NE, 72m)
  return {
    bounds: { lat_min: 39.7, lat_max: 40.1, lon_min: -105.3, lon_max: -104.9, step_deg: 0.4, rows: 2, cols: 2 },
    gateways: [{ id: 'g_i70_morrison', short: 'I-70 Floyd Hill' }],
    places: [
      { id: 'golden', label: 'Golden', lat: 39.7, lon: -105.3 },
      { id: 'denver', label: 'Denver', lat: 39.7, lon: -104.9 },
      { id: 'boulder', label: 'Boulder', lat: 40.1, lon: -105.3 },
      { id: 'fort-collins', label: 'Fort Collins', lat: 40.1, lon: -104.9 },
    ],
    dur_min: [7, 22, 45, 72],
    dist_km: [10, 24, 47, 105],
  };
}

function makeFeedAt(localTime, { wbObsBins = null, wbRow = {}, ebRow = null } = {}) {
  const wbHours = [
    {
      h: 5,
      m_s: 4300,
      lo_s: 4000,
      hi_s: 4600,
      d_m: 2,
      st: 'OPEN',
      cl: false,
      cf: 82,
      sn: 0,
      tc: -12,
      r: 'winter tire rules',
      past: true,
      act_s: 4700,
      act_st: 'settled',
      act_cov: 77,
      act_mph: 55.2,
      ...wbRow,
    },
    {
      h: 6,
      m_s: 4200,
      lo_s: 4050,
      hi_s: 4450,
      d_m: 0,
      st: 'OPEN',
      cl: false,
      cf: 90,
      sn: 0,
      tc: -12,
      r: 'clear window',
      past: false,
    },
  ];
  const wbGw = { route: 'I-70 Floyd Hill', dist_m: 108400, hours: wbHours };
  if (wbObsBins) wbGw.obs_bins = wbObsBins;
  const ebBlock = ebRow
    ? {
        g_i70_morrison: {
          route: 'I-70 Floyd Hill',
          dist_m: 108400,
          hours: [
            {
              h: 14,
              m_s: 4500,
              lo_s: 4200,
              hi_s: 4900,
              d_m: 5,
              st: 'OPEN',
              cl: false,
              cf: 85,
              sn: 0,
              tc: -5,
              r: 'afternoon traffic',
              past: true,
              ...ebRow,
            },
            {
              h: 16,
              m_s: 4800,
              lo_s: 4400,
              hi_s: 5200,
              d_m: 10,
              st: 'SLOW',
              cl: false,
              cf: 80,
              sn: 0,
              tc: -6,
              r: 'peak return',
              past: false,
            },
          ],
        },
      }
    : {};

  return {
    schema_version: '2.0',
    generated_at_utc: '2026-12-08T13:57:00Z',
    local_time: localTime,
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
      data_provenance: { data_quality: 'high', traffic_model: 'live_radar_and_historical_counts' },
    },
    active_alerts: [],
    route_days: [
      {
        date: '2026-12-08',
        day_label: 'Tue Dec 08',
        horizon_days: 0,
        day_kind: 'weekday',
        is_holiday: false,
        wb: { g_i70_morrison: wbGw },
        eb: ebBlock,
      },
    ],
  };
}

test('parseFeedNowMin enforces calendar-date parity and rejects malformed clocks', () => {
  assert.equal(parseFeedNowMin('2026-12-08 06:57 MST', '2026-12-08'), 417);
  assert.equal(parseFeedNowMin('2026-12-08 15:30 MDT', '2026-12-08'), 930);
  assert.equal(parseFeedNowMin('2026-12-05 21:35 MST', '2026-12-06'), null);
  assert.equal(parseFeedNowMin('', '2026-12-08'), null);
});

test('WB obs_bins separates Denver settled from Boulder inflight at 06:57 MST and suppresses pre-gateway origins', () => {
  const feeders = makeFrontRangeFeeders();
  const obsBins = {
    step_m: 10,
    entries: {
      300: { s: 4680, st: 'settled', cov: 78, mph: 55.8 },
      310: { s: 4690, st: 'settled', cov: 78, mph: 55.6 },
      320: { s: 4700, st: 'settled', cov: 77, mph: 55.2 },
      330: { s: 4740, st: 'settled', cov: 77, mph: 54.8 },
      340: { s: 4900, st: 'inflight', cov: 76, mph: 52.0 },
      350: { s: 5100, st: 'inflight', cov: 75, mph: 49.0 },
    },
  };

  // 06:57 MST: Denver (22m feeder, enters 5:22) settled at ~6:40; Boulder (45m feeder, enters 5:45) arrives ~7:08 -> inflight!
  const feed0657 = makeFeedAt('2026-12-08 06:57 MST', { wbObsBins: obsBins });
  const denverVm = buildTripViewModel({
    resortFeed: feed0657,
    feeders,
    geohash: encodeGeohash(39.7, -104.9, 6),
    dir: 'wb',
    dateIso: '2026-12-08',
  });
  const boulderVm = buildTripViewModel({
    resortFeed: feed0657,
    feeders,
    geohash: encodeGeohash(40.1, -105.3, 6),
    dir: 'wb',
    dateIso: '2026-12-08',
  });

  const denH5 = denverVm.hourly.find((h) => h.hour === 5);
  const bldH5 = boulderVm.hourly.find((h) => h.hour === 5);

  // Denver interpolates 5:20 (4700s) & 5:30 (4740s) at 5:22 -> ~4708s + 1320s = 6028s (1h40m), settled
  assert.equal(denH5.actualState, 'settled');
  assert.ok(Math.abs(denH5.actualS - (1320 + 4708)) <= 10);

  // Boulder interpolates 5:40 (4900s) & 5:50 (5100s) at 5:45 -> ~5000s + 2700s = 7700s (2h08m), strictly inflight!
  assert.equal(bldH5.actualState, 'inflight');
  assert.ok(Math.abs(bldH5.actualS - (2700 + 5000)) <= 15);
  assert.equal(bldH5.actualMeanMph, 51);
  assert.equal(bldH5.actualCovPct, 75); // conservative min of bracketing bins

  // Curve renders hollow dot when default and hollow ring when scrubbed with zero inline observed text clutter
  const defaultSvg = buildWaveCurveSvg({ vm: boulderVm, activePt: boulderVm.hourly[1], isScrubbed: false }).svg;
  assert.match(defaultSvg, /<circle class="ds-key-obs"[^>]*fill="#faf9f6" stroke="#475569"/);
  assert.doesNotMatch(defaultSvg, /en route</);
  assert.doesNotMatch(defaultSvg, /actual</);
  const scrubbedSvg = buildWaveCurveSvg({ vm: boulderVm, activePt: bldH5, isScrubbed: true }).svg;
  assert.match(scrubbedSvg, /r="6\.8" fill="#faf9f6" stroke="#475569" stroke-width="2\.6"/);

  // At 06:05 MST, Fort Collins (72m feeder, enters 6:12 > 6:05) has NOT reached Morrison -> suppressed completely!
  const feed0605 = makeFeedAt('2026-12-08 06:05 MST', { wbObsBins: obsBins });
  const focoVm = buildTripViewModel({
    resortFeed: feed0605,
    feeders,
    geohash: encodeGeohash(40.1, -104.9, 6),
    dir: 'wb',
    dateIso: '2026-12-08',
  });
  const focoH5 = focoVm.hourly.find((h) => h.hour === 5);
  assert.equal(focoH5.actualS, null);
  assert.equal(focoH5.actualState, null);
  assert.equal(focoVm.hasObservedActuals, false);

  // At 06:57 MST, Fort Collins (enters 6:12 = 372m) has NO bin near 370/380 in obsBins -> NEVER falls back to Denver act_s!
  const focoLateVm = buildTripViewModel({
    resortFeed: feed0657,
    feeders,
    geohash: encodeGeohash(40.1, -104.9, 6),
    dir: 'wb',
    dateIso: '2026-12-08',
  });
  assert.equal(focoLateVm.hourly.find((h) => h.hour === 5).actualS, null);

  // At 07:10 MST once both 340 and 350 settle and arrival (07:08) <= 07:10, Boulder transitions cleanly to settled
  const settledBins = {
    step_m: 10,
    entries: {
      340: { s: 4900, st: 'settled', cov: 76, mph: 52.0 },
      350: { s: 5100, st: 'settled', cov: 76, mph: 49.0 },
    },
  };
  const boulder0710 = buildTripViewModel({
    resortFeed: makeFeedAt('2026-12-08 07:10 MST', { wbObsBins: settledBins }),
    feeders,
    geohash: encodeGeohash(40.1, -105.3, 6),
    dir: 'wb',
    dateIso: '2026-12-08',
  });
  assert.equal(boulder0710.hourly.find((h) => h.hour === 5).actualState, 'settled');
});

test('EB return trips and legacy feeds without obs_bins enforce door-to-door arrival causality', () => {
  const feeders = makeFrontRangeFeeders();

  // EB 2:00 PM departure: mountain leg act_s = 4740s (1h19m -> exited I-70 Morrison at 15:19, server marked settled)
  const ebRow = { act_s: 4740, act_st: 'settled', act_cov: 82, act_mph: 54.0 };
  const feed1530 = makeFeedAt('2026-12-08 15:30 MST', { ebRow });

  // Golden (7m feeder -> arrives 15:26 <= 15:30) settles; Boulder (45m feeder -> arrives 16:04 > 15:30) stays inflight!
  const goldenEb = buildTripViewModel({
    resortFeed: feed1530,
    feeders,
    geohash: encodeGeohash(39.7, -105.3, 6),
    dir: 'eb',
    dateIso: '2026-12-08',
  });
  const boulderEb1530 = buildTripViewModel({
    resortFeed: feed1530,
    feeders,
    geohash: encodeGeohash(40.1, -105.3, 6),
    dir: 'eb',
    dateIso: '2026-12-08',
  });
  assert.equal(goldenEb.hourly.find((h) => h.hour === 14).actualState, 'settled');
  assert.equal(boulderEb1530.hourly.find((h) => h.hour === 14).actualState, 'inflight');

  // At 16:05 MST, Boulder has arrived (16:04 <= 16:05) -> settled!
  const boulderEb1605 = buildTripViewModel({
    resortFeed: makeFeedAt('2026-12-08 16:05 MST', { ebRow }),
    feeders,
    geohash: encodeGeohash(40.1, -105.3, 6),
    dir: 'eb',
    dateIso: '2026-12-08',
  });
  assert.equal(boulderEb1605.hourly.find((h) => h.hour === 14).actualState, 'settled');

  // Legacy WB feed without obs_bins still enforces pre-gateway suppression + arrival causality
  const legacyRes = resolveObservedActual({
    dir: 'wb',
    hour: 5,
    feederS: 2700,
    row: { past: true, act_s: 4750, act_st: 'settled', act_cov: 77 },
    obsBins: null,
    feedNowMin: 6 * 60 + 57, // 06:57 MST vs 07:04 arrival
  });
  assert.equal(legacyRes.actualS, 7450);
  assert.equal(legacyRes.actualState, 'inflight');
});

test('lookupObservedBin handles closure brackets without interpolating durations and ignores future bins', () => {
  const bins = {
    step_m: 10,
    entries: {
      340: { s: 4800, st: 'settled', cov: 78, mph: 54.0 },
      350: { cl: true, cov: 78 },
      420: { s: 4100, st: 'settled', cov: 80, mph: 60.0 },
    },
  };
  // Closer to 340 (open) -> open duration; closer to 350 (closed) -> closure, never blended
  const nearOpen = lookupObservedBin(bins, 343, 417);
  assert.equal(nearOpen.closed, false);
  assert.equal(nearOpen.mountainS, 4800);

  const nearClosed = lookupObservedBin(bins, 348, 417);
  assert.equal(nearClosed.closed, true);
  assert.equal(nearClosed.mountainS, null);

  // Future bin 420 ignored when feedNowMin is 417
  assert.equal(lookupObservedBin(bins, 419, 417), null);
});

test('MCP get_ski_departure exposes honest actual_state (inflight for Boulder vs settled for Denver at 06:57)', async () => {
  const feeders = makeFrontRangeFeeders();
  const obsBins = {
    step_m: 10,
    entries: {
      320: { s: 4700, st: 'settled', cov: 77, mph: 55.2 },
      330: { s: 4740, st: 'settled', cov: 77, mph: 54.8 },
      340: { s: 4900, st: 'inflight', cov: 76, mph: 52.0 },
      350: { s: 5100, st: 'inflight', cov: 75, mph: 49.0 },
    },
  };
  const resortFeed = makeFeedAt('2026-12-08 06:57 MST', { wbObsBins: obsBins });
  const fetchImpl = async (url) => {
    const s = String(url);
    const body = s.includes('feeders.json') ? feeders : resortFeed;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const boulderRes = await executeTool(
    'get_ski_departure',
    { resort: 'breck', origin: encodeGeohash(40.1, -105.3, 6), direction: 'wb', date: '2026-12-08' },
    { baseUrl: 'https://drive.ski', fetchImpl },
  );
  const denverRes = await executeTool(
    'get_ski_departure',
    { resort: 'breck', origin: encodeGeohash(39.7, -104.9, 6), direction: 'wb', date: '2026-12-08' },
    { baseUrl: 'https://drive.ski', fetchImpl },
  );

  assert.equal(boulderRes.hourly[0].actual_state, 'inflight');
  assert.equal(denverRes.hourly[0].actual_state, 'settled');
  assert.equal(denverRes.hourly[0].actual_scope ?? null, null);
  assert.ok(boulderRes.hourly[0].actual_s > denverRes.hourly[0].actual_s);
  assert.equal(boulderRes.hourly[1].actual_state ?? null, null);
});

test('act_scope qualifies partial-spur, transit, and camera actuals honestly while preserving absent-scope fallback', async () => {
  assert.equal(formatActualScopeSuffix('full', 'settled'), 'actual');
  assert.equal(formatActualScopeSuffix(null, 'settled'), 'actual');
  assert.equal(formatActualScopeSuffix(undefined, 'inflight'), 'en route');
  assert.equal(formatActualScopeSuffix('i70_trunk', 'settled'), 'I-70 actual');
  assert.equal(formatActualScopeSuffix('i70_trunk', 'inflight'), 'I-70 en route');
  assert.equal(formatActualScopeSuffix('transit', 'settled'), 'transit actual');
  assert.equal(formatActualScopeSuffix('cv_cam', 'settled'), 'actual');
  assert.equal(formatActualScopeSuffix('cv_cam', 'inflight', 'US-40'), 'en route');
  assert.equal(formatActualScopeNote('full'), '');
  assert.equal(formatActualScopeNote(null), '');
  assert.equal(formatActualScopeNote('i70_trunk'), 'I-70 + spur est.');
  assert.equal(formatActualScopeNote('transit'), 'transit GPS');
  assert.equal(formatActualScopeNote('cv_cam'), 'I-70 radar + cameras');
  assert.equal(formatActualScopeNote('cv_cam', null, 'US-40'), 'US-40 radar + cameras');
  assert.doesNotMatch(formatActualScopeSuffix('cv_cam', 'settled'), /\bcam\b/i);
  assert.doesNotMatch(formatActualScopeSuffix('cv_cam', 'inflight', 'US-40'), /\bcam\b/i);
  assert.doesNotMatch(formatActualScopeNote('cv_cam', null, 'US-40'), /\bcam\b/i);

  // buildObservedActualStatParts avoids double-highway concatenation when scopeTag already names a corridor
  const statParts = buildObservedActualStatParts({
    actualState: 'inflight',
    actualHuman: '1h47m',
    actualTag: 'US-40 en route',
    actualMatchesWin: false,
    actualRoute: 'I-70',
    actualForecastHuman: '1h49m',
    actualForecastRoute: 'US-6',
    durationHuman: '1h49m',
    actualDeltaMin: -2,
  });
  assert.equal(statParts.actualTxt, '~1h47m US-40 en route');
  assert.doesNotMatch(statParts.actualTxt, /I-70 US-40/);
  assert.doesNotMatch(statParts.actualTxt, /\bcam\b/i);

  // Partial-spur I-70 trunk (e.g. Breckenridge): bin `sc: 'i70_trunk'` propagates through VM, meter, curve, Why?, and MCP
  const feeders = makeFrontRangeFeeders();
  const scopedBins = {
    step_m: 10,
    entries: {
      320: { s: 5600, st: 'settled', cov: 77, mph: 48.0, sc: 'i70_trunk', sp: 19.8 },
      330: { s: 5700, st: 'settled', cov: 77, mph: 47.0, sc: 'i70_trunk', sp: 19.8 },
    },
  };
  const scopedFeed = makeFeedAt('2026-12-08 08:30 MST', { wbObsBins: scopedBins });
  const vm = buildTripViewModel({
    resortFeed: scopedFeed,
    dir: 'wb',
    geohash: encodeGeohash(39.7, -104.9, 6),
    feeders,
  });
  const h5 = vm.hourly.find((h) => h.hour === 5);
  assert.equal(h5.actualScope, 'i70_trunk');
  assert.equal(h5.actualSpurPct, 19.8);
  assert.equal(h5.actualTag, 'I-70 actual');

  const meter = buildReliabilityMeter(vm, h5);
  assert.equal(meter.text, 'Measured 77% · I-70 + 20% spur est.');

  const { svg } = buildWaveCurveSvg({ vm, activePt: vm.hourly[1], isScrubbed: false });
  assert.doesNotMatch(svg, /I-70 actual</);
  assert.doesNotMatch(svg, /\bactual\b|\ben route\b|\bcam\b/i);
  assert.match(svg, /<circle class="ds-key-obs"[^>]*fill="#334155"/);

  // Single inflight cv_cam point renders hollow inflight dot and smeared forecast key with zero cryptic cam text
  const camBins = {
    step_m: 10,
    entries: {
      320: { s: 4700, st: 'inflight', cov: 70, mph: 48.0, sc: 'cv_cam', sp: 12.0 },
      330: { s: 4700, st: 'inflight', cov: 70, mph: 48.0, sc: 'cv_cam', sp: 12.0 },
    },
  };
  const camFeed = makeFeedAt('2026-12-08 06:10 MST', { wbObsBins: camBins });
  const camVm = buildTripViewModel({
    resortFeed: camFeed,
    dir: 'wb',
    geohash: encodeGeohash(39.7, -104.9, 6),
    feeders,
  });
  const camSvg = buildWaveCurveSvg({ vm: camVm, activePt: camVm.hourly[1], isScrubbed: false }).svg;
  assert.match(camSvg, /<circle class="ds-key-obs"[^>]*fill="#faf9f6" stroke="#475569"/);
  assert.match(camSvg, /class="ds-key-forecast-smear"/);
  assert.doesNotMatch(camSvg, /\bcam\b|\ben route\b|\bactual\b/i);

  const whyMiss = buildPastMissExplanation(vm, h5);
  assert.match(whyMiss, /I-70 radar; local spur estimated/);

  // Legacy/cached feed without act_scope preserves exact backward-compatible strings
  const legacyRes = resolveObservedActual({
    dir: 'eb',
    hour: 14,
    feederS: 1200,
    row: { past: true, act_s: 4200, act_st: 'settled', act_cov: 88, act_mph: 54 },
    feedNowMin: 960,
  });
  assert.equal(legacyRes.actualScope, null);
  assert.equal(legacyRes.actualSpurPct, null);

  // Transit (Eldora) & CV cam (Winter Park) row-level act_scope propagate cleanly
  const transitRes = resolveObservedActual({
    dir: 'eb',
    hour: 14,
    feederS: 600,
    row: { past: true, act_s: 2800, act_st: 'settled', act_cov: 90, act_scope: 'transit', act_spur_pct: 0 },
    feedNowMin: 960,
  });
  assert.equal(transitRes.actualScope, 'transit');
  assert.equal(transitRes.actualSpurPct, 0);

  // Receipts sheet renders plain-English radar & cameras subtitle (zero vendor names) + per-row partial-spur scope
  const subEl = { textContent: '' };
  const rangeBtn = { textContent: '', setAttribute: () => {}, onclick: null };
  const bodyEl = { innerHTML: '', querySelectorAll: () => [] };
  renderReceiptsSheetContent({
    rangeBtn,
    subEl,
    bodyEl,
    rangeKey: 'today',
    receipts: {
      local_time: '2026-12-08 18:00 MST',
      summary: { model_rev: 'test', metrics_scope: 'current_build', current_build_count: 2 },
      current_build: { model_rev: 'test', count: 2, false_closure_count: 0 },
      graded_receipts: [
        { target_date: '2026-12-08', label: 'I-70 WB -> Breckenridge', best_window: '7:00 AM - 8:00 AM', predicted_trunk_human: '1h10m', actual_trunk_human: '1h12m', error_min: 2, is_current_build: true, act_scope: 'i70_trunk', spur_unmeasured_pct: 19.8 },
        { target_date: '2026-12-08', label: 'I-70 WB -> Vail', best_window: '7:00 AM - 8:00 AM', predicted_trunk_human: '1h30m', actual_trunk_human: '1h32m', error_min: 2, is_current_build: true, act_scope: 'full', spur_unmeasured_pct: 0.0 },
      ],
    },
  });
  assert.equal(subEl.textContent, 'Locked calls vs. I-70 radar & cameras');
  assert.doesNotMatch(bodyEl.innerHTML, /Google|HERE|TomTom/i);
  assert.match(bodyEl.innerHTML, /1h10m → 1h12m · I-70 radar/);
  assert.match(bodyEl.innerHTML, /1h30m → 1h32m<\/span>/);

  // MCP tool also exposes actual_scope honestly
  const fetchImpl = async (url) => {
    const body = String(url).includes('feeders.json') ? feeders : scopedFeed;
    return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const mcpRes = await executeTool(
    'get_ski_departure',
    { resort: 'breck', origin: encodeGeohash(39.7, -104.9, 6), direction: 'wb', date: '2026-12-08' },
    { baseUrl: 'https://drive.ski', fetchImpl },
  );
  assert.equal(mcpRes.hourly[0].actual_scope, 'i70_trunk');
});
