/**
 * drive.ski - Pure Zero-DOM MCP Briefing, Drive Breakdown, & Miss-Diagnosis Helpers
 *
 * Synthesizes compact, agent-ready decision summaries and reconciled clear-road
 * vs traffic/weather/live breakdowns for MCP tools without pulling browser UI or
 * zone-by-zone ribbon modules into the MCP bundle.
 */

import { getActualScopeMeta } from '../js/core/observed_actuals.js';
import { isFromMountain, isToMountain } from '../js/core/region.js';
import {
  formatDecimalClock,
  formatDurationHuman,
  formatHeroBounds,
  formatSnowLabel,
  formatTemp,
} from '../js/view_model.js';

const ROAD_CONDITION_LABELS = Object.freeze({
  dry: 'Dry',
  wet: 'Wet',
  slush: 'Slushy',
  slushy: 'Slushy',
  snow_packed: 'Snowpacked',
  snowpacked: 'Snowpacked',
  icy: 'Icy',
  icy_spots: 'Icy spots',
});

function isTodayVm(vm) {
  return !vm?.date || vm.date.key === 'today';
}

function formatRoadCondLabel(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
  return ROAD_CONDITION_LABELS[key] || null;
}

function apportionDelayMinutes(attr, delayMin) {
  const raw = [
    { key: 'traffic_min', val: Math.max(0, Number(attr?.t ?? 0)) },
    { key: 'weather_min', val: Math.max(0, Number(attr?.w ?? 0)) },
    { key: 'live_min', val: Math.max(0, Number(attr?.l ?? 0)) },
  ].filter((e) => e.val > 0);
  const out = { traffic_min: 0, weather_min: 0, live_min: 0 };
  if (delayMin <= 0 || raw.length === 0) return out;

  const rawSum = raw.reduce((s, e) => s + e.val, 0);
  const scaled = raw.map((e) => {
    const exact = (e.val / rawSum) * delayMin;
    const floored = Math.max(1, Math.floor(exact));
    return { key: e.key, val: e.val, minutes: floored, rem: exact - Math.floor(exact) };
  });
  let sum = scaled.reduce((s, e) => s + e.minutes, 0);
  while (sum < delayMin) {
    const pick = scaled.slice().sort((a, b) => b.rem - a.rem || b.val - a.val)[0];
    pick.minutes += 1;
    pick.rem = -1;
    sum += 1;
  }
  while (sum > delayMin) {
    const pick = scaled
      .filter((e) => e.minutes > 1)
      .sort((a, b) => a.rem - b.rem || a.val - b.val)[0];
    if (!pick) break;
    pick.minutes -= 1;
    sum -= 1;
  }
  for (const e of scaled) out[e.key] = e.minutes;
  return out;
}

/**
 * Reconcile clear-road + traffic/weather/live minutes at `activePt` so all parts
 * sum cleanly to `Math.round(activePt.durationS / 60)`.
 */
export function buildDriveBreakdownMcp(activePt, vm) {
  if (!activePt || activePt.closed || !Number.isFinite(activePt.durationS) || activePt.durationS <= 0) {
    return null;
  }
  const totalMin = Math.max(1, Math.round(activePt.durationS / 60));
  const rawDelay = Math.max(0, Math.round(activePt.delayMin || 0));
  const delayMin = rawDelay >= 5 && rawDelay < totalMin ? rawDelay : 0;
  const clearRoadMin = Math.max(1, totalMin - delayMin);
  const parts = apportionDelayMinutes(activePt.attr, delayMin);

  const snowTxt = formatSnowLabel(activePt.snowMmH);
  const tempTxt = formatTemp(activePt.tempC);
  const weatherLabel = [snowTxt, tempTxt].filter(Boolean).join(', ') || null;
  const roadCondition = isTodayVm(vm) && !activePt.past ? formatRoadCondLabel(vm?.liveCorridor?.road_condition) : null;

  return {
    clear_road_min: clearRoadMin,
    delay_min: delayMin,
    traffic_min: parts.traffic_min,
    weather_min: parts.weather_min,
    live_min: parts.live_min,
    weather_label: weatherLabel,
    road_condition: roadCondition,
  };
}

/**
 * Plain-English diagnosis when a past Today departure differed by >= 15m from forecast.
 */
export function buildPastMissExplanationMcp(activePt) {
  if (!activePt?.past || !Number.isFinite(activePt.actualS)) return null;
  const forecastS = Number.isFinite(activePt.curveForecastS)
    ? activePt.curveForecastS
    : Number.isFinite(activePt.actualForecastS)
      ? activePt.actualForecastS
      : activePt.durationS;
  if (!Number.isFinite(forecastS)) return null;
  const diffS = activePt.actualS - forecastS;
  if (Math.abs(diffS) < 900) return null;

  const deltaMin = Math.round(diffS / 60);
  const signed = deltaMin > 0 ? `+${deltaMin}m` : `-${Math.abs(deltaMin)}m`;
  const dirWord = deltaMin > 0 ? 'slower' : 'faster';
  const verb = activePt.actualState === 'inflight' ? 'Tracking' : 'Ran';
  const cleanReason = String(activePt.actualReason || activePt.reason || '')
    .replace(/\u2014/g, ' - ')
    .replace(/traction law[^,;]*/i, 'winter tire rules')
    .replace(/chain law[^,;]*/i, 'chain rules')
    .trim();
  const fcHuman = formatDurationHuman(forecastS);
  const actHuman = activePt.actualHuman || formatDurationHuman(activePt.actualS);
  const scopeDetail = getActualScopeMeta(activePt.actualScope)?.whyDetail || '';

  if (Number.isFinite(activePt.actualMeanMph) && activePt.actualMeanMph > 0) {
    const tail = [`${Math.round(activePt.actualMeanMph)} mph observed`, scopeDetail, cleanReason].filter(Boolean).join('; ');
    return `${verb} ${signed} ${dirWord} than forecast (${tail}).`;
  }
  const causeTxt = cleanReason ? ` for ${cleanReason}` : '';
  const scopeTail = scopeDetail ? `; ${scopeDetail}` : '';
  return `${verb} ${signed} ${dirWord} than forecast (drove ${actHuman} vs ${fcHuman} called${causeTxt}${scopeTail}).`;
}

function formatBreakdownClause(bd) {
  if (!bd) return '';
  const parts = [];
  if (bd.delay_min > 0) {
    const causes = [];
    if (bd.traffic_min > 0) causes.push(`+${bd.traffic_min}m traffic`);
    if (bd.weather_min > 0) causes.push(`+${bd.weather_min}m weather`);
    if (bd.live_min > 0) causes.push(`+${bd.live_min}m live`);
    parts.push(`${formatDurationHuman(bd.clear_road_min * 60)} clear road${causes.length ? ` (${causes.join(', ')})` : ` (+${bd.delay_min}m delay)`}`);
  } else {
    parts.push('clear roads');
  }
  if (bd.weather_label) parts.push(bd.weather_label);
  return parts.join('; ');
}

/**
 * Build a crisp 1-2 sentence executive takeaway for downstream LLM agents.
 */
export function buildDepartureSummaryMcp({
  vm,
  optHour,
  optPt,
  breakdown,
  estArrival,
  estAtLift,
  detour,
  candidatesAtOpt,
  shortUrl = null,
}) {
  const goingUp = isToMountain(vm.dir);
  const goingHome = isFromMountain(vm.dir);
  const fromLbl = goingUp ? vm.origin.displayLabel : vm.resort.short;
  const toLbl = goingUp ? vm.resort.short : vm.origin.displayLabel;
  const dayLbl = vm.date?.shortLabel || vm.date?.date || 'today';
  const linkTail = shortUrl ? ` Live curve: ${shortUrl}` : '';

  if (vm.pastWindow || !optPt || !Number.isFinite(optHour)) {
    return `Ski-day departure window has passed for ${fromLbl} to ${toLbl} (${dayLbl}).${linkTail}`;
  }
  if (optPt.closed || vm.verdict === 'DONT_GO') {
    return `Do not go: ${vm.resort.corridorId} closure blocks ${fromLbl} to ${toLbl} (${dayLbl}).${linkTail}`;
  }

  const leaveClock = formatDecimalClock(optHour);
  const bounds = formatHeroBounds(optPt);
  const durStr = bounds ? `${optPt.durationHuman} (${bounds})` : optPt.durationHuman;
  const routeName = optPt.route || vm.recommendedRoute || vm.resort.corridorId;
  const bdClause = formatBreakdownClause(breakdown);
  const timingTail =
    goingUp && estAtLift && vm.resort.liftOpen
      ? ` to reach the lift around ${estAtLift} (first chair ${vm.resort.liftOpen})`
      : goingHome && estArrival && vm.resort.liftClose
        ? ` after ${vm.resort.liftClose} last chair (home around ${estArrival})`
        : estArrival
          ? ` (arriving around ${estArrival})`
          : '';

  const sentences = [
    `Leave ${fromLbl} at ${leaveClock} (${dayLbl}) for ${toLbl} via ${routeName}: ${durStr}${bdClause ? `, ${bdClause}` : ''}${timingTail}.`,
  ];

  const notes = [];
  const gWins = Array.isArray(vm.goldenWindows) ? vm.goldenWindows : [];
  if (gWins.length > 1) {
    notes.push(`Golden windows: ${gWins.map((w) => w.windowLabel).filter(Boolean).join(' or ')}`);
  } else if (gWins.length === 1 && gWins[0].windowLabel) {
    notes.push(`Golden window: ${gWins[0].windowLabel}`);
  } else if (vm.goldenWindowStatus === 'passed') {
    notes.push('Golden window has passed');
  }
  if (detour) notes.push(`Detour active (${detour.closed_label}; using ${detour.detour_name})`);
  const altCand = (candidatesAtOpt || []).find((c, idx) => idx > 0 && !c.closed && c.delta_min > 0);
  if (altCand) notes.push(`Alt: ${altCand.route} (+${altCand.delta_min}m)`);
  if (isTodayVm(vm) && vm.liveCorridor?.chain_law_summary) notes.push('Chain law active');
  else if (isTodayVm(vm) && vm.liveCorridor?.traction_law_summary) notes.push('Traction law active');
  if (breakdown?.road_condition && breakdown.road_condition !== 'Dry') notes.push(`Surface: ${breakdown.road_condition}`);
  if (notes.length > 0) sentences.push(`${notes.join('. ')}.`);
  if (shortUrl) sentences.push(`Live curve: ${shortUrl}`);

  return sentences.join(' ');
}

/**
 * Build a crisp 1-sentence top-3 summary for `compare_resorts`.
 */
export function buildCompareSummaryMcp({ originLabel, dayLabel, dir, passFilter, ranked, topUrl = null }) {
  const open = (ranked || []).filter((r) => r.verdict !== 'DONT_GO' && r.verdict !== 'WINDOW_PASSED' && r.optimal_duration_human);
  const scope = passFilter ? `${passFilter.toUpperCase()} ` : '';
  const dirPhrase = isFromMountain(dir) ? `back to ${originLabel}` : `from ${originLabel}`;
  const linkTail = topUrl ? ` Live curve: ${topUrl}` : '';
  if (open.length === 0) {
    return `No open ${scope}ski departures ${dirPhrase} (${dayLabel || 'today'}).${linkTail}`;
  }
  const top = open.slice(0, 3).map((r) => {
    const leaveTxt = r.arrive_by_leave_clock || r.optimal_depart_local;
    return `${r.name} (${leaveTxt ? `leave ${leaveTxt}, ` : ''}${r.optimal_duration_human})`;
  });
  return `Top ${scope}options ${dirPhrase} (${dayLabel || 'today'}): ${top.join('; ')}.${linkTail}`;
}
