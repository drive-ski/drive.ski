/**
 * drive.ski - Pure Zero-DOM MCP Briefing, Drive Breakdown, & Miss-Diagnosis Helpers
 *
 * Synthesizes compact, agent-ready decision summaries and reconciled clear-road
 * vs traffic/weather/live breakdowns for MCP tools without pulling browser UI or
 * zone-by-zone ribbon modules into the MCP bundle.
 */

import { getActualScopeMeta } from '../js/core/observed_actuals.js';
import { formatAdvisoryCue, formatCompactDurationMin } from '../js/core/parking_ops.js';
import { isFromMountain, isToMountain } from '../js/core/region.js';
import {
  formatDecimalClock,
  formatDurationHuman,
  formatHeroBounds,
  formatSnowLabel,
  formatSpeed,
  formatTemp,
  parseLiftClockHour,
  resolveWindowAlertCue,
  summarizeCurvePeakDriver,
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

export function buildMcpResortOpsPayload(opsContext, opsInfo, clipFn) {
  if (!opsContext) return null;
  const clip = typeof clipFn === 'function' ? clipFn : (s, n) => String(s || '').slice(0, n);
  return {
    events: (opsInfo.events || []).slice(0, 3).map((e) => ({
      title: clip(e.title, 60),
      category: e.category ? String(e.category) : null,
      impact: e.impact ? String(e.impact) : null,
      note: clip(e.note || '', 80),
    })),
    advisories: (opsInfo.advisories || []).slice(0, 3).map((a) => ({
      category: a.category,
      severity: a.severity,
      scopes: Array.isArray(a.scopes) ? a.scopes.slice(0, 4) : [],
    })),
    wind_hold_risk: opsInfo.windRisk,
    max_gust_mph: opsInfo.maxGustMph,
    snow_check_status: opsInfo.snowCheck?.status || 'UNCONFIRMED',
    vms_parking_alert: opsInfo.vmsAlert ? clip(opsInfo.vmsAlert, 96) : null,
    calibration_status: String(opsContext?.calibration?.status || 'INSUFFICIENT_DATA'),
  };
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
  opsInfo = null,
  effAccessMin = null,
  shortUrl = null,
}) {
  const goingUp = isToMountain(vm.dir);
  const goingHome = isFromMountain(vm.dir);
  const fromLbl = goingUp ? vm.origin.displayLabel : vm.resort.short;
  const toLbl = goingUp ? vm.resort.short : vm.origin.displayLabel;
  const dayLbl = vm.date?.shortLabel || vm.date?.date || 'today';
  const linkTail = shortUrl ? ` Live curve: ${shortUrl}` : '';

  if (vm.pastWindow || !optPt || !Number.isFinite(optHour)) {
    const lastPt = Array.isArray(vm.hourly) && vm.hourly.length > 0 ? vm.hourly[vm.hourly.length - 1] : null;
    if (vm.liveCorridor?.has_closure || lastPt?.closed) {
      return `Do not go: ${vm.resort.corridorId} closure blocks ${fromLbl} to ${toLbl} (${dayLbl}).${linkTail}`;
    }
    if (lastPt?.durationHuman) {
      const routeName = lastPt.route || vm.recommendedRoute || vm.resort.corridorId;
      return `Live right now for ${fromLbl} to ${toLbl} (${dayLbl}): ~${lastPt.durationHuman} via ${routeName} (published curve ended at ${lastPt.label}; check tomorrow for full-day curves).${linkTail}`;
    }
    return `Published curve hours ended for ${fromLbl} to ${toLbl} (${dayLbl}); check live corridor status or tomorrow.${linkTail}`;
  }
  if (vm.resortClosed && !optPt.closed) {
    return `Do not go: ${vm.resort.name || vm.resort.short} is closed (${dayLbl}, no alpine operations).${linkTail}`;
  }
  if (optPt.closed || vm.verdict === 'DONT_GO') {
    return `Do not go: ${vm.resort.corridorId} closure blocks ${fromLbl} to ${toLbl} (${dayLbl}).${linkTail}`;
  }

  const leaveClock = formatDecimalClock(optHour);
  const bounds = formatHeroBounds(optPt);
  const durStr = bounds ? `${optPt.durationHuman} (${bounds})` : optPt.durationHuman;
  const routeName = optPt.route || vm.recommendedRoute || vm.resort.corridorId;
  const bdClause = formatBreakdownClause(breakdown);
  let timingTail = '';
  if (goingUp && !vm.resortOpsClosed && estAtLift && vm.resort.liftOpen) {
    const openHr = parseLiftClockHour(vm.resort.liftOpen, null);
    const closeHr = vm.resort.liftClose ? parseLiftClockHour(vm.resort.liftClose, null) : null;
    const accessH = Number.isFinite(effAccessMin) ? effAccessMin / 60 : (Number(vm.resort.parkToLiftMin) || 0) / 60;
    const liftHr = Number.isFinite(optPt.durationS) ? optHour + optPt.durationS / 3600 + accessH : null;
    if (Number.isFinite(closeHr) && Number.isFinite(liftHr) && liftHr >= closeHr - 1e-6) {
      timingTail = estArrival ? ` (arriving around ${estArrival})` : '';
    } else if (Number.isFinite(openHr) && Number.isFinite(closeHr) && Number.isFinite(liftHr) && liftHr > openHr + 1.5) {
      const remMin = Math.max(0, Math.round((closeHr - liftHr) * 60));
      const closeClock = formatDecimalClock(closeHr);
      timingTail = ` to reach the lift around ${estAtLift} (~${formatCompactDurationMin(remMin)} before ${closeClock} close)`;
    } else {
      timingTail = ` to reach the lift around ${estAtLift} (first chair ${vm.resort.liftOpen})`;
    }
  } else if (goingHome && !vm.resortOpsClosed && estArrival && vm.resort.liftClose) {
    timingTail = ` after ${vm.resort.liftClose} last chair (home around ${estArrival})`;
  } else if (estArrival) {
    timingTail = ` (arriving around ${estArrival})`;
  }

  const sentences = [
    `Leave ${fromLbl} at ${leaveClock} (${dayLbl}) for ${toLbl} via ${routeName}: ${durStr}${bdClause ? `, ${bdClause}` : ''}${timingTail}.`,
  ];

  const notes = [];
  const activeAdvs = Array.isArray(opsInfo?.advisories) ? opsInfo.advisories : [];
  if (activeAdvs.length > 0 && activeAdvs[0].severity !== 'info') {
    const advCue = formatAdvisoryCue(activeAdvs);
    if (advCue?.text) notes.push(`Resort ops: ${advCue.text}`);
  }
  if (!vm.resortClosed && (opsInfo?.windRisk === 'HIGH' || opsInfo?.windRisk === 'ELEVATED')) {
    const gustTxt = opsInfo.maxGustMph ? ` (${formatSpeed(opsInfo.maxGustMph)} gusts)` : '';
    notes.push(`Wind hold risk${gustTxt}`);
  }
  const peakDriver = summarizeCurvePeakDriver(vm, optPt);
  if (peakDriver) {
    if (peakDriver.cause !== 'traffic') {
      const splitTxt = peakDriver.weatherMin > 0
        ? ` (+${peakDriver.weatherMin}m weather vs +${peakDriver.trafficMin}m traffic)`
        : '';
      notes.push(`Later peak ${peakDriver.durationHuman} at ${peakDriver.label} driven by ${peakDriver.cause}${splitTxt}`);
    } else {
      notes.push(`Later peak ${peakDriver.durationHuman} at ${peakDriver.label} (peak traffic)`);
    }
  }
  const winAlert = resolveWindowAlertCue(vm, optPt);
  if (winAlert?.headline && winAlert.tone !== 'danger') {
    notes.push(winAlert.headline);
  }
  const gWins = Array.isArray(vm.goldenWindows) ? vm.goldenWindows : [];
  if (gWins.length > 1) {
    notes.push(`Golden windows: ${gWins.map((w) => w.windowLabel).filter(Boolean).join(' or ')}`);
  } else if (gWins.length === 1 && gWins[0].windowLabel) {
    notes.push(`Golden window: ${gWins[0].windowLabel}`);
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
    const sigAdvs = Array.isArray(r.advisories) ? r.advisories.filter((a) => a && a.severity !== 'info') : [];
    const advTag = sigAdvs.length > 0 ? formatAdvisoryCue(sigAdvs)?.text : null;
    const opsTail = advTag ? `; ${advTag}` : '';
    return `${r.name} (${leaveTxt ? `leave ${leaveTxt}, ` : ''}${r.optimal_duration_human}${opsTail})`;
  });
  return `Top ${scope}options ${dirPhrase} (${dayLabel || 'today'}): ${top.join('; ')}.${linkTail}`;
}

/**
 * Build a concise 1-sentence summary with clickable URL for `list_resorts`.
 */
export function buildListResortsSummaryMcp(rawResorts, canonicalUrl) {
  const names = (rawResorts || []).slice(0, 5).map((r) => String(r?.name || r?.slug || '')).filter(Boolean).join(', ');
  return `Covering ${rawResorts.length} ski resorts${names ? ` (${names}${rawResorts.length > 5 ? ', ...' : ''})` : ''}. Live curves: ${canonicalUrl}`;
}

/**
 * Build a concise 1-sentence summary with clickable URL for `get_corridor_status`.
 */
export function buildCorridorStatusSummaryMcp(corridors, canonicalUrl) {
  const corBits = Object.keys(corridors || {}).slice(0, 4).map((k) => {
    const c = corridors[k];
    return `${k}: ${c?.status || (c?.has_closure ? 'CLOSED' : 'OPEN')}`;
  });
  return `${corBits.length ? `${corBits.join('; ')}. ` : ''}Live corridor radar: ${canonicalUrl}`;
}

const DEP_UTF8 = new TextEncoder();
const DEPARTURE_MAX_BYTES = 8192;

function depByteLen(val) {
  return DEP_UTF8.encode(JSON.stringify(val)).length;
}

/**
 * Enforce strict `<= 8192 B` MCP response budget on `get_ski_departure` by
 * shedding verbose/optional fields in priority order while preserving every
 * required `manifest.json` `outputSchema` property and active disruption cues.
 */
export function fitDeparturePayloadBudget(payload, maxBytes = DEPARTURE_MAX_BYTES) {
  let bytes = depByteLen(payload);
  if (bytes <= maxBytes) return payload;
  const dropProp = (obj, key) => {
    if (!obj || typeof obj !== 'object' || !(key in obj)) return;
    bytes -= DEP_UTF8.encode(`,"${key}":`).length + depByteLen(obj[key]);
    delete obj[key];
  };
  const setProp = (obj, key, next) => {
    if (!obj || typeof obj !== 'object' || !(key in obj)) return;
    const prev = depByteLen(obj[key]);
    obj[key] = next;
    bytes += depByteLen(next) - prev;
  };
  const hourly = Array.isArray(payload.hourly) ? payload.hourly : [];

  for (const h of hourly) { if (bytes <= maxBytes) return payload; dropProp(h, 'miss_explanation'); }
  for (const h of hourly) { if (bytes <= maxBytes) return payload; dropProp(h, 'reason'); }
  if (bytes > maxBytes && Array.isArray(payload.active_alerts)) {
    const trimmed = payload.active_alerts.slice(0, 2).map((a) => ({
      ...a,
      headline: typeof a.headline === 'string' && a.headline.length > 96 ? `${a.headline.slice(0, 95).trimEnd()}…` : a.headline,
    }));
    setProp(payload, 'active_alerts', trimmed);
  }
  const lc = payload.live_corridor;
  if (lc && typeof lc === 'object') {
    for (const k of ['worst_stretches', 'blocked_stretches', 'incidents']) {
      if (bytes > maxBytes && Array.isArray(lc[k]) && lc[k].length > 2) setProp(lc, k, lc[k].slice(0, 2));
    }
  }
  if (bytes > maxBytes && Array.isArray(payload.resort_ops?.events)) {
    setProp(payload.resort_ops, 'events', payload.resort_ops.events.map((e) => ({ ...e, note: '' })));
  }
  if (bytes > maxBytes && payload.resort) {
    for (const k of ['caveat', 'escape_note']) {
      if (bytes > maxBytes && typeof payload.resort[k] === 'string' && payload.resort[k].length > 72) {
        setProp(payload.resort, k, `${payload.resort[k].slice(0, 71).trimEnd()}…`);
      }
    }
  }
  for (const key of ['delay_attribution', 'actual_scope', 'route']) {
    for (const h of hourly) { if (bytes <= maxBytes) return payload; dropProp(h, key); }
  }
  for (const [k, cap] of [['candidates_at_best_hour', 2], ['candidates_at_optimal_depart', 2], ['strategy_options', 2]]) {
    if (bytes > maxBytes && Array.isArray(payload[k]) && payload[k].length > cap) setProp(payload, k, payload[k].slice(0, cap));
  }
  if (lc && typeof lc === 'object') {
    for (const k of ['worst_stretches', 'blocked_stretches', 'incidents']) {
      if (bytes > maxBytes && Array.isArray(lc[k]) && lc[k].length > 1) setProp(lc, k, lc[k].slice(0, 1));
    }
  }
  if (bytes > maxBytes && Array.isArray(payload.resort_ops?.events) && payload.resort_ops.events.length > 0) {
    setProp(payload.resort_ops, 'events', []);
  }
  if (bytes > maxBytes && payload.resort) {
    for (const k of ['caveat', 'escape_note']) {
      if (bytes > maxBytes && payload.resort[k]) setProp(payload.resort, k, '');
    }
  }
  if (bytes > maxBytes && Array.isArray(payload.candidates_at_best_hour) && payload.candidates_at_best_hour.length > 0) {
    setProp(payload, 'candidates_at_best_hour', []);
  }
  if (lc && typeof lc === 'object') {
    for (const k of ['worst_stretches', 'blocked_stretches', 'incidents']) {
      if (bytes > maxBytes && Array.isArray(lc[k]) && lc[k].length > 0) setProp(lc, k, []);
    }
  }
  if (bytes > maxBytes && Array.isArray(payload.active_alerts) && payload.active_alerts.length > 0) {
    setProp(payload, 'active_alerts', []);
  }
  for (const key of ['actual_human', 'actual_delta_min', 'actual_state', 'actual_s', 'snow_mm_h', 'temp_c']) {
    for (const h of hourly) { if (bytes <= maxBytes) return payload; dropProp(h, key); }
  }
  return payload;
}
