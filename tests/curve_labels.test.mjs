import test from 'node:test';
import assert from 'node:assert/strict';

import { buildWaveCurveSvg } from '../js/curve.js';
import { computeAsymmetricUncertaintyBands, computeGoldenWindows } from '../js/uncertainty.js';

function parseSvgTextBoxes(svg) {
  const boxes = [];
  for (const m of svg.matchAll(/<text\b([^>]*)>([^<]*)<\/text>/g)) {
    const attrs = m[1];
    const text = m[2].trim();
    if (!text) continue;
    const x = Number((attrs.match(/\bx="([^"]+)"/) || [])[1]);
    const y = Number((attrs.match(/\by="([^"]+)"/) || [])[1]);
    const fontSize = Number((attrs.match(/\bfont-size="([^"]+)"/) || [])[1]) || 10.5;
    const anchor = (attrs.match(/\btext-anchor="([^"]+)"/) || [])[1] || 'start';
    const w = text.length * fontSize * 0.62;
    const left = anchor === 'start' ? x : anchor === 'end' ? x - w : x - w / 2;
    boxes.push({
      text,
      x,
      y,
      left,
      right: left + w,
      top: y - fontSize * 0.85,
      bottom: y + fontSize * 0.25,
    });
  }
  return boxes;
}

function findOverlappingPairs(svg) {
  const boxes = parseSvgTextBoxes(svg);
  const hits = [];
  for (let i = 0; i < boxes.length; i += 1) {
    for (let j = i + 1; j < boxes.length; j += 1) {
      const a = boxes[i];
      const b = boxes[j];
      if (a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top) {
        hits.push([a, b]);
      }
    }
  }
  return hits;
}

function makeHour({
  hour,
  durationS,
  delayMin,
  past = false,
  actualS = null,
  actualState = null,
  loS = undefined,
  hiS = undefined,
  rel = undefined,
}) {
  const fmt = (s) => {
    const m = Math.round(s / 60);
    return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
  };
  return {
    hour,
    label: `${hour > 12 ? hour - 12 : hour}:00 ${hour >= 12 ? 'PM' : 'AM'}`,
    shortAxis: `${hour > 12 ? hour - 12 : hour}${hour >= 12 ? 'p' : 'a'}`,
    durationS,
    curveForecastS: durationS,
    durationHuman: fmt(durationS),
    delayMin,
    curveDelayMin: delayMin,
    status: delayMin >= 33 ? 'CLOSED' : delayMin >= 15 ? 'CONGESTED' : 'CLEAR',
    closed: false,
    past,
    actualS,
    actualHuman: actualS !== null ? fmt(actualS) : null,
    actualState,
    ...(loS !== undefined ? { loS } : {}),
    ...(hiS !== undefined ? { hiS } : {}),
    ...(rel !== undefined ? { rel } : {}),
  };
}

test('clamped left-edge observed label never overlaps adjacent 6a past forecast peak (BC/Vail scenario)', () => {
  const hourly = [
    makeHour({ hour: 5, durationS: 8940, delayMin: 13, past: true, actualS: 9300, actualState: 'settled' }),
    makeHour({ hour: 6, durationS: 9180, delayMin: 15, past: true }),
    makeHour({ hour: 7, durationS: 8160, delayMin: 0 }),
    makeHour({ hour: 8, durationS: 8220, delayMin: 1 }),
    makeHour({ hour: 9, durationS: 8280, delayMin: 2 }),
    makeHour({ hour: 10, durationS: 8340, delayMin: 3 }),
    makeHour({ hour: 11, durationS: 8460, delayMin: 5 }),
  ];
  const vm = { hourly, confidencePct: 75, resort: { dataQuality: 'high' }, date: { horizonDays: 0 } };
  const { svg } = buildWaveCurveSvg({ vm, activePt: hourly[2], isScrubbed: false });

  assert.match(svg, />2h35m actual</);
  assert.doesNotMatch(svg, />2h33m</, 'colliding 6a past peak label must relocate off the observed label');
  assert.match(svg, />2h21m</, 'peak label should relocate cleanly to the future forecast peak');
  assert.deepEqual(findOverlappingPairs(svg), []);
});

test('fast observed actual placed below curve avoids colliding with Free flow reference label', () => {
  const hourly = [
    makeHour({ hour: 5, durationS: 6000, delayMin: 10, past: true, actualS: 6120, actualState: 'settled' }),
    makeHour({ hour: 6, durationS: 5880, delayMin: 10, past: true, actualS: 5760, actualState: 'settled' }),
    makeHour({ hour: 7, durationS: 5400, delayMin: 0 }),
    makeHour({ hour: 8, durationS: 5460, delayMin: 1 }),
    makeHour({ hour: 9, durationS: 5460, delayMin: 1 }),
    makeHour({ hour: 10, durationS: 5520, delayMin: 2 }),
    makeHour({ hour: 11, durationS: 5520, delayMin: 2 }),
  ];
  const vm = { hourly, confidencePct: 80, resort: { dataQuality: 'high' }, date: { horizonDays: 0 } };
  const { svg } = buildWaveCurveSvg({ vm, activePt: hourly[2], isScrubbed: false });

  assert.match(svg, />1h36m actual</);
  assert.match(svg, />Free flow /);
  assert.deepEqual(findOverlappingPairs(svg), []);
});

test('in-flight en route label, Now divider, and all-past peak labels never collide', () => {
  const inflightHourly = [
    makeHour({ hour: 5, durationS: 7200, delayMin: 18, past: true, actualS: 7500, actualState: 'inflight' }),
    makeHour({ hour: 6, durationS: 7440, delayMin: 22, past: true }),
    makeHour({ hour: 7, durationS: 6900, delayMin: 13 }),
    makeHour({ hour: 8, durationS: 6120, delayMin: 0 }),
    makeHour({ hour: 9, durationS: 6240, delayMin: 2 }),
  ];
  const vmInflight = { hourly: inflightHourly, confidencePct: 65, resort: { dataQuality: 'high' }, date: { horizonDays: 0 } };
  const inflightSvg = buildWaveCurveSvg({ vm: vmInflight, activePt: inflightHourly[3], isScrubbed: false }).svg;
  assert.match(inflightSvg, />2h05m en route</);
  assert.deepEqual(findOverlappingPairs(inflightSvg), []);

  const allPastHourly = [
    makeHour({ hour: 5, durationS: 8940, delayMin: 13, past: true, actualS: 9300, actualState: 'settled' }),
    makeHour({ hour: 6, durationS: 9180, delayMin: 15, past: true }),
    makeHour({ hour: 7, durationS: 8160, delayMin: 0, past: true }),
  ];
  const vmPast = { hourly: allPastHourly, confidencePct: 80, resort: { dataQuality: 'high' }, date: { horizonDays: 0 } };
  const pastSvg = buildWaveCurveSvg({ vm: vmPast, activePt: null, isScrubbed: false }).svg;
  assert.match(pastSvg, />2h35m actual</);
  assert.deepEqual(findOverlappingPairs(pastSvg), []);
});

test('extreme storm uncertainty suppresses yellow golden window and keeps band Y inside viewBox without crushing actuals', () => {
  const stormHourly = computeAsymmetricUncertaintyBands([
    makeHour({ hour: 6, durationS: 7200, delayMin: 12, past: true, actualS: 7800, actualState: 'settled', hiS: 8400, loS: 6600 }),
    makeHour({ hour: 7, durationS: 7260, delayMin: 13, past: true, actualS: 8580, actualState: 'settled', hiS: 8700, loS: 6600 }),
    makeHour({ hour: 8, durationS: 7200, delayMin: 12, past: true, actualS: 8100, actualState: 'inflight', hiS: 9000, loS: 6600 }),
    makeHour({ hour: 9, durationS: 7140, delayMin: 10, hiS: 12540, loS: 6540, rel: 'low' }),
    makeHour({ hour: 10, durationS: 7200, delayMin: 11, hiS: 12600, loS: 6540, rel: 'low' }),
    makeHour({ hour: 11, durationS: 7260, delayMin: 12, hiS: 12660, loS: 6600, rel: 'low' }),
  ], { confidencePct: 75, dataQuality: 'high', horizonDays: 0 });

  // High-volatility storm slots (+45m+ upper bound) must not get highlighted as Golden windows
  assert.deepEqual(computeGoldenWindows(stormHourly, { dir: 'wb' }), []);

  const vm = { hourly: stormHourly, confidencePct: 75, resort: { dataQuality: 'high' }, date: { horizonDays: 0 } };
  const { svg, pts } = buildWaveCurveSvg({ vm, activePt: stormHourly[3], isScrubbed: false });
  assert.doesNotMatch(svg, /ds-golden-band/);
  // All rendered band Y coords must respect the [yTop-2, yBot+2] clamp ([48, 160]), and extreme s2HiY hits the top clamp
  let hitTopClamp = false;
  for (const p of pts) {
    if (p.s1HiY !== null) assert.ok(p.s1HiY >= 48 && p.s1HiY <= 160, `s1HiY out of clamp: ${p.s1HiY}`);
    if (p.s2HiY !== null) {
      assert.ok(p.s2HiY >= 48 && p.s2HiY <= 160, `s2HiY out of clamp: ${p.s2HiY}`);
      if (p.s2HiY <= 48.5) hitTopClamp = true;
    }
  }
  assert.ok(hitTopClamp, 'extreme storm s2HiY should clamp cleanly at yTop-2 ceiling');
  // 2h23m observed peak at 7a stays above Y=104 (with s1HiS left in coreDurs it was crushed to ~110.2)
  const pt7 = pts.find((p) => p.hour === 7);
  assert.ok(pt7 && pt7.actY < 104, `Observed peak was crushed by s1HiS: actY=${pt7?.actY}`);
});

test('dry-cold weather breakdown surfaces structured liveCorridor controls/surface cues and gates non-today & alternate corridors', async () => {
  const { buildTimeBreakdown } = await import('../js/why_sheet.js');
  const basePt = {
    hour: 7,
    past: false,
    closed: false,
    durationS: 8580,
    delayMin: 30,
    snowMmH: 0,
    tempC: -10.8,
    attr: { t: 0, w: 30, l: 0 },
    reason: 'I-70 diversion spillover',
  };
  const liveVm = {
    resort: { corridorId: 'US-40' },
    date: { key: 'today', date: '2026-12-10', dayKind: 'weekday', isHoliday: false },
    liveCorridor: {
      road_condition: 'icy',
      operational_controls: { chain_law_code18: true, traction_law_code15: false },
    },
    liveRoutes: {},
    activeAlerts: [
      { event: 'High Wind Warning', onset: '2026-12-10T05:00:00-07:00', expires: '2026-12-10T18:00:00-07:00' },
    ],
  };

  // 1. Live controls + live surface road_condition read from real vm.liveCorridor shape (not reason text)
  const bd = buildTimeBreakdown(basePt, liveVm);
  const wxSeg = bd.segments.find((s) => s.kind === 'weather');
  assert.ok(wxSeg, 'Weather segment must be present');
  assert.equal(wxSeg.name, 'Chain law · Icy · 13°F');

  // 2. Live controls off + non-weather spillover reason falls back cleanly without leaking spillover
  const dryVm = {
    resort: { corridorId: 'US-40' },
    date: { key: 'today', date: '2026-12-10', dayKind: 'weekday', isHoliday: false },
    liveCorridor: {
      road_condition: 'dry',
      operational_controls: { chain_law_code18: false, traction_law_code15: false },
    },
    liveRoutes: {},
    activeAlerts: [],
  };
  const drySeg = buildTimeBreakdown(basePt, dryVm).segments.find((s) => s.kind === 'weather');
  assert.equal(drySeg.name, 'Road weather · 13°F');

  // 3. Non-today date ignores live controls and live road_condition
  const tomorrowVm = {
    ...liveVm,
    date: { key: 'tomorrow', date: '2026-12-11', dayKind: 'weekday', isHoliday: false },
    activeAlerts: [],
  };
  const tomorrowSeg = buildTimeBreakdown(basePt, tomorrowVm).segments.find((s) => s.kind === 'weather');
  assert.equal(tomorrowSeg.name, 'Road weather · 13°F');

  // 4. Standalone alternate route on a different corridor does not inherit I-70 Chain law or I-70 icy surface
  const altVm = {
    ...liveVm,
    resort: { corridorId: 'I-70' },
    activeAlerts: [],
  };
  const altPt = { ...basePt, gateway: 'g_us285_morrison', route: 'US-285 Hoosier', routeShort: 'US-285' };
  const altSeg = buildTimeBreakdown(altPt, altVm).segments.find((s) => s.kind === 'weather');
  assert.equal(altSeg.name, 'Road weather · 13°F');

  // 5. Active snowfall still renders snow rate + temp
  const snowSeg = buildTimeBreakdown({ ...basePt, snowMmH: 6.5 }, liveVm).segments.find((s) => s.kind === 'weather');
  assert.match(snowSeg.name, /snow/i);
  assert.match(snowSeg.name, /13°F/);
});

test('weather-driven evening peak appends plain-English cause tag without clipping and surfaces upcoming alert onset', async () => {
  const { resolveWindowAlertCue } = await import('../js/view_model.js');
  const hourly = [
    makeHour({ hour: 12, durationS: 6857, delayMin: 0 }),
    makeHour({ hour: 13, durationS: 7011, delayMin: 3 }),
    makeHour({ hour: 14, durationS: 7172, delayMin: 5 }),
    makeHour({ hour: 15, durationS: 7278, delayMin: 7 }),
    makeHour({ hour: 16, durationS: 7382, delayMin: 9 }),
    { ...makeHour({ hour: 17, durationS: 8436, delayMin: 26 }), snowMmH: 8.5, attr: { t: 5, w: 25, l: 0 }, reason: 'snow showers, high winds' },
    { ...makeHour({ hour: 18, durationS: 8634, delayMin: 30 }), snowMmH: 8.5, attr: { t: 5, w: 25, l: 0 }, reason: 'snow showers, high winds' },
    { ...makeHour({ hour: 19, durationS: 8712, delayMin: 31 }), snowMmH: 8.5, attr: { t: 5, w: 25, l: 0 }, reason: 'snow showers, high winds' },
  ];
  const vm = {
    hourly,
    confidencePct: 72,
    resort: { dataQuality: 'high', corridorId: 'I-70' },
    date: { key: 'today', date: '2026-12-21', horizonDays: 0 },
    activeAlerts: [
      { event: 'Winter Weather Advisory', onset: '2026-12-21T17:00:00-07:00', ends: '2026-12-22T17:00:00-07:00' },
    ],
  };
  const { svg } = buildWaveCurveSvg({ vm, activePt: hourly[4], isScrubbed: false });
  assert.match(svg, />2h25m · snow</);
  assert.deepEqual(findOverlappingPairs(svg), []);
  for (const b of parseSvgTextBoxes(svg)) {
    assert.ok(b.right <= 412, `Peak label clipped right edge: ${b.text} right=${b.right}`);
  }

  // At 4:00 PM (1h before onset), upcoming alert inside plotted window surfaces "from 5p"
  assert.deepEqual(resolveWindowAlertCue(vm, hourly[4]), {
    headline: 'Winter Weather Advisory from 5p',
    tone: 'warn',
  });
  // At 5:00 PM (active hour), surfaces direct alert headline
  assert.deepEqual(resolveWindowAlertCue(vm, hourly[5]), {
    headline: 'Winter Weather Advisory',
    tone: 'warn',
  });
});
