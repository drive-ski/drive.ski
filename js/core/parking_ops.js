/**
 * drive.ski - Parking Lot Cascade, Midday Turnover & Mountain-Ops Cue Engine
 *
 * Pure deterministic access-time resolution combining certified lot_cascade
 * stages, clean-room CDOT OTIS inverted-U midday parking turnover, live VMS
 * full-lot guardrails, terse hero cues, and B3 three-beat journey chains.
 */

import { formatSpeed, isToMountain } from './region.js';

export const GOLDEN_DEFAULT_PARK_TO_LIFT_MIN = 30;
export const GOLDEN_MIN_PARK_TO_LIFT_MIN = 5;

const TURNOVER_REOPEN_REL_OCC_DEFAULT = 0.92;
const TURNOVER_CLEAR_REL_OCC_DEFAULT = 0.80;
const TURNOVER_CORRAL_RELIEF_MAX_MIN = 4;
const TURNOVER_BOOT_FLOOR_MIN = 8;
const TURNOVER_DEFAULT_STAGE1_WALK_MIN = 4;
const SKI_BOOT_WALK_SNOW_MS = 0.85;
const MS_TO_MPH = 2.23693629;
const M_TO_INCHES = 39.3700787;
const VALID_WIND_HOLD_RISKS = new Set(['NONE', 'ELEVATED', 'HIGH']);
const VMS_FULL_RE = /\b(?:full|closed)\b/i;

export function parseLiftClockHour(clockStr, fallback) {
  if (typeof clockStr !== 'string') return fallback;
  const parts = clockStr.split(':').map(Number);
  if (parts.length < 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) return fallback;
  return parts[0] + parts[1] / 60;
}

export function formatCompactDurationMin(mins) {
  const total = Math.max(0, Math.round(mins));
  if (total < 60) return `${total}m`;
  const h = Math.floor(total / 60);
  const m = total % 60;
  return m === 0 ? `${h}h` : `${h}h${String(m).padStart(2, '0')}m`;
}

function formatClockCompactNoAmPm(hr) {
  if (!Number.isFinite(hr)) return '--:--';
  const totalMin = ((Math.round(hr * 60) % 1440) + 1440) % 1440;
  const h24 = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(min).padStart(2, '0')}`;
}

function resolveShortAccessLabel(note, transitMode = null) {
  const m = String(transitMode || '').toLowerCase();
  if (m.includes('gondola')) return 'park/gondola';
  if (m.includes('shuttle') || m.includes('bus')) return 'lot/shuttle';
  const s = String(note || '').toLowerCase();
  if (s.includes('breckconnect') || s.includes('gondola')) return 'park/gondola';
  if (s.includes('cabriolet')) return 'lot/Cabriolet';
  if (s.includes('shuttle')) return 'lot/shuttle';
  if (s.includes('garage')) return 'garage/walk';
  if (s.includes('stair')) return 'boot/stairs';
  return 'boot/walk';
}

export function normalizeWindHoldRisk(val) {
  const norm = String(val || 'NONE').trim().toUpperCase();
  return VALID_WIND_HOLD_RISKS.has(norm) ? norm : 'NONE';
}

function parseOptionalStageMin(stage) {
  if (!stage || stage.access_min === null || stage.access_min === undefined || stage.access_min === '') return null;
  const n = Number(stage.access_min);
  return Number.isFinite(n) ? Math.max(GOLDEN_MIN_PARK_TO_LIFT_MIN, Math.round(n)) : null;
}

export function interpTurnoverRelOcc(turnoverProfile, arrLotHr, isWeekend = false) {
  if (!turnoverProfile || typeof turnoverProfile !== 'object' || !Number.isFinite(arrLotHr)) return null;
  const curve = (isWeekend ? turnoverProfile.wknd : turnoverProfile.wkdy) || turnoverProfile.wkdy || turnoverProfile.wknd;
  if (!curve || typeof curve !== 'object') return null;
  const pts = Object.entries(curve)
    .map(([k, v]) => [Number(k), Number(v)])
    .filter(([h, v]) => Number.isFinite(h) && Number.isFinite(v))
    .sort((a, b) => a[0] - b[0]);
  if (pts.length === 0) return null;
  if (arrLotHr <= pts[0][0]) return pts[0][1];
  if (arrLotHr >= pts[pts.length - 1][0]) return pts[pts.length - 1][1];
  for (let i = 0; i < pts.length - 1; i += 1) {
    const [h0, v0] = pts[i];
    const [h1, v1] = pts[i + 1];
    if (arrLotHr >= h0 && arrLotHr <= h1 && h1 > h0) {
      return v0 + ((arrLotHr - h0) / (h1 - h0)) * (v1 - v0);
    }
  }
  return pts[pts.length - 1][1];
}

/**
 * Resolve active lot stage and inverted-U midday parking turnover access time
 * for a given lot arrival hour (`arrLotHr`) using certified `lot_cascade` and
 * clean-room CDOT OTIS `parking_turnover`. Single source of truth across Hero,
 * Why sheet, Golden Windows, and MCP.
 */
export function resolveLotForArrival(
  opsContext,
  arrLotHr,
  {
    demandTier = 'quiet_weekday',
    fallbackAccessMin = null,
    accessProfile = null,
    isWeekend = false,
    vmsParkingAlert = undefined,
    lotCutoffLocal = null,
  } = {},
) {
  const stages = Array.isArray(opsContext?.lot_cascade) ? opsContext.lot_cascade : [];
  const turnoverProfile = opsContext?.parking_turnover || accessProfile?.parking_turnover || null;
  if (stages.length === 0 && !turnoverProfile) return null;

  const primary = stages[0] || null;
  const overflow = stages.length > 1 ? stages[1] : null;
  const baseMin = Math.max(
    GOLDEN_MIN_PARK_TO_LIFT_MIN,
    Number.isFinite(Number(fallbackAccessMin)) && fallbackAccessMin !== null
      ? Math.round(Number(fallbackAccessMin))
      : GOLDEN_DEFAULT_PARK_TO_LIFT_MIN,
  );
  const effVms = String((vmsParkingAlert !== undefined ? vmsParkingAlert : opsContext?.vms_parking_alert) || '').toLowerCase();
  const vmsReportsFull = Boolean(effVms && VMS_FULL_RE.test(effVms));
  const hardLockoutPolicy = String(
    opsContext?.hard_lockout_policy || accessProfile?.hard_lockout_policy || '',
  ).trim() || null;
  const lockoutActive = Boolean(vmsReportsFull && hardLockoutPolicy);

  let turnoverActive = false;
  let turnoverRelOcc = null;
  let turnoverTargetMin = null;
  if (turnoverProfile && !vmsReportsFull && Number.isFinite(arrLotHr)) {
    const peakHr = Number(
      isWeekend
        ? (turnoverProfile.peak_hr_wknd ?? 12)
        : (turnoverProfile.peak_hr_wkdy ?? 11),
    );
    const minTurnoverHr = peakHr + (demandTier !== 'quiet_weekday' ? 0.5 : 1.0);
    if (arrLotHr >= minTurnoverHr - 1e-6) {
      const relOcc = interpTurnoverRelOcc(turnoverProfile, arrLotHr, isWeekend);
      const reopenThr = Number(turnoverProfile.reopen_rel_occ) || TURNOVER_REOPEN_REL_OCC_DEFAULT;
      const clearThr = Number(turnoverProfile.clear_rel_occ) || TURNOVER_CLEAR_REL_OCC_DEFAULT;
      if (Number.isFinite(relOcc) && relOcc <= reopenThr + 1e-6) {
        turnoverActive = true;
        turnoverRelOcc = relOcc;
        const progress = Math.max(0, Math.min(1, (reopenThr - relOcc) / Math.max(0.02, reopenThr - clearThr)));
        const quietRef = Number.isFinite(Number(accessProfile?.quiet_weekday_min))
          ? Number(accessProfile.quiet_weekday_min)
          : baseMin;
        const reliefMax = Number.isFinite(Number(turnoverProfile.corral_relief_max_min))
          ? Number(turnoverProfile.corral_relief_max_min)
          : TURNOVER_CORRAL_RELIEF_MAX_MIN;
        const bootFloor = Number.isFinite(Number(turnoverProfile.boot_floor_min))
          ? Number(turnoverProfile.boot_floor_min)
          : TURNOVER_BOOT_FLOOR_MIN;
        const stage1WalkMin = Number.isFinite(Number(primary?.walk_m))
          ? Number(primary.walk_m) / (SKI_BOOT_WALK_SNOW_MS * 60)
          : TURNOVER_DEFAULT_STAGE1_WALK_MIN;
        const physFloor = Math.max(GOLDEN_MIN_PARK_TO_LIFT_MIN, bootFloor + stage1WalkMin);
        turnoverTargetMin = Math.max(
          GOLDEN_MIN_PARK_TO_LIFT_MIN,
          Math.round(Math.min(baseMin, Math.max(physFloor, quietRef - reliefMax * progress))),
        );
      }
    }
  }

  const isPeakTier = demandTier === 'high_demand_peak';
  const cutoffStr = (isPeakTier
    ? (primary?.typical_cutoff_peak || lotCutoffLocal || accessProfile?.lot_cutoff_peak_local)
    : (primary?.typical_cutoff || lotCutoffLocal))
    || primary?.typical_cutoff
    || (isWeekend ? accessProfile?.lot_cutoff_weekend_local : null)
    || null;
  const cutoffHr = cutoffStr ? parseLiftClockHour(cutoffStr, null) : null;
  const busy = demandTier !== 'quiet_weekday';
  const morningShifted = Boolean(
    busy && overflow && Number.isFinite(cutoffHr) && Number.isFinite(arrLotHr) && arrLotHr > cutoffHr + 1e-6,
  );
  // Inverted-U: once midday turnover reopens primary lots, Stage-2 overflow unwinds back to Stage-1
  const shifted = Boolean(morningShifted && !turnoverActive);
  const chosen = shifted ? overflow : primary;
  const overflowRaw = parseOptionalStageMin(overflow);
  const rawExplicitDelta = overflow?.delta_min ?? accessProfile?.overflow_delta_min;
  const explicitDelta =
    rawExplicitDelta !== null && rawExplicitDelta !== undefined && rawExplicitDelta !== ''
      ? Number(rawExplicitDelta)
      : NaN;
  const primaryDisplayMin = baseMin;
  const overflowDisplayMin = overflow
    ? (Number.isFinite(explicitDelta) && explicitDelta > 0
        ? baseMin + Math.round(explicitDelta)
        : (overflowRaw !== null ? Math.max(baseMin, overflowRaw) : baseMin))
    : null;
  const peakBaselineMin = morningShifted && overflowDisplayMin !== null ? overflowDisplayMin : baseMin;
  const effectiveAccessMin = turnoverActive && turnoverTargetMin !== null
    ? turnoverTargetMin
    : (shifted && overflowDisplayMin !== null ? overflowDisplayMin : primaryDisplayMin);
  const deltaMin = shifted && overflowDisplayMin !== null ? Math.max(0, overflowDisplayMin - primaryDisplayMin) : 0;
  const savedVsPeakMin = turnoverActive ? Math.max(0, peakBaselineMin - effectiveAccessMin) : 0;

  return {
    stage: Number(chosen?.stage) || (shifted ? 2 : 1),
    lotName: String(chosen?.lot_name || ''),
    portalId: String(chosen?.portal_id || 'main_base'),
    transitMode: String(chosen?.transit_mode || 'walk'),
    feeTier: String(chosen?.fee_tier || 'free'),
    accessMin: effectiveAccessMin,
    effectiveAccessMin,
    primaryDisplayMin,
    overflowDisplayMin,
    shifted,
    deltaMin,
    cutoffLocal: cutoffStr,
    primaryLotName: String(primary?.lot_name || ''),
    turnoverActive,
    turnoverRelOcc,
    savedVsPeakMin,
    hardLockoutPolicy,
    lockoutActive,
  };
}

function buildTerseVmsCue(vmsAlert, { hardLockoutPolicy = null } = {}) {
  const clean = String(vmsAlert || '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  if (hardLockoutPolicy === 'shelf_road_turnaround' && VMS_FULL_RE.test(clean)) {
    return 'Shelf Rd closed · turn around';
  }
  if (hardLockoutPolicy === 'full_lot_turnaround' && VMS_FULL_RE.test(clean)) {
    return 'Lots full · turn around';
  }
  if (/\bfull\b/i.test(clean)) return 'Highway sign: lot full';
  const clipped = clean.length <= 32 ? clean : `${clean.slice(0, 31).trimEnd()}…`;
  return `Highway sign: ${clipped}`;
}

const VALID_ADVISORY_SEVERITIES = new Set(['info', 'advisory', 'disrupted', 'closed']);

const ADVISORY_SHORT_LABELS = Object.freeze({
  no_operations: 'No operations',
  limited_operations: 'Limited ops',
  limited_services: 'Limited services',
  high_wind: 'High wind',
  power_outage: 'Power outage',
  avalanche_mitigation: 'Avalanche work',
  access_disruption: 'Access disruption',
  uphill_closed: 'Uphill closed',
  terrain_opening: 'New terrain open',
  major_event: 'Resort event',
});

const ADVISORY_DETAIL_LABELS = Object.freeze({
  no_operations: 'No operations (closed)',
  limited_operations: 'Limited operations',
  limited_services: 'Limited base services',
  high_wind: 'High wind impacts',
  power_outage: 'Power outage',
  avalanche_mitigation: 'Avalanche mitigation',
  access_disruption: 'Access disruption',
  uphill_closed: 'Uphill access closed',
  terrain_opening: 'New terrain opening',
  major_event: 'Major resort event',
});

const ADVISORY_CAUSE_SHORT = Object.freeze({
  power_outage: 'power',
  high_wind: 'wind',
  avalanche_mitigation: 'avy work',
  access_disruption: 'access',
  limited_services: 'services',
});

const ADVISORY_CAUSE_SINGLE = Object.freeze({
  power_outage: 'power outage',
  high_wind: 'high wind',
  avalanche_mitigation: 'avalanche work',
  access_disruption: 'access',
  limited_services: 'limited services',
});

export function isFullResortClosure(adv) {
  if (!adv || typeof adv !== 'object') return false;
  if (adv.category === 'no_operations') return true;
  return adv.severity === 'closed' && Array.isArray(adv.scopes) && adv.scopes.includes('all_operations');
}

function advisoryDisplayRank(adv) {
  if (isFullResortClosure(adv)) return 5;
  if (adv.severity === 'disrupted') return 4;
  if (adv.severity === 'closed') return 3;
  if (adv.severity === 'advisory') return 2;
  return 1;
}

function normalizeOperationalAdvisories(rawList, dateIso) {
  if (!Array.isArray(rawList) || !dateIso) return [];
  const filtered = [];
  for (const a of rawList) {
    if (!a || typeof a !== 'object') continue;
    const cat = String(a.category || '').trim().toLowerCase();
    const sev = String(a.severity || '').trim().toLowerCase();
    if (!ADVISORY_SHORT_LABELS[cat] || !VALID_ADVISORY_SEVERITIES.has(sev)) continue;
    const startDate = String(a.start_date || '').trim();
    const endDate = String(a.end_date || startDate).trim();
    if (startDate && dateIso < startDate) continue;
    if (endDate && dateIso > endDate) continue;
    filtered.push({
      category: cat,
      severity: sev,
      scopes: Array.isArray(a.scopes) ? a.scopes.map((s) => String(s).trim().toLowerCase()).filter(Boolean) : [],
      start_date: startDate || dateIso,
      end_date: endDate || startDate || dateIso,
    });
  }
  filtered.sort((a, b) => advisoryDisplayRank(b) - advisoryDisplayRank(a));
  const seen = new Set();
  const deduped = [];
  for (const adv of filtered) {
    if (seen.has(adv.category)) continue;
    seen.add(adv.category);
    deduped.push(adv);
  }
  return deduped;
}

export function formatAdvisoryCue(advisories) {
  if (!Array.isArray(advisories) || advisories.length === 0) return null;
  const top = advisories[0];
  const cats = advisories.map((a) => a.category);
  const tone = top.severity === 'info' ? 'neutral' : 'warn';
  if (advisories.some(isFullResortClosure)) {
    return { text: 'Resort closed · no operations', tone: 'warn', kind: 'advisory' };
  }
  const causeCats = cats.filter((c) => ADVISORY_CAUSE_SHORT[c]);
  if (cats.includes('limited_operations')) {
    const suffix = causeCats.length >= 2
      ? ` · ${causeCats.slice(0, 2).map((c) => ADVISORY_CAUSE_SHORT[c]).join(' & ')}`
      : (causeCats.length === 1 ? ` · ${ADVISORY_CAUSE_SINGLE[causeCats[0]] || ADVISORY_CAUSE_SHORT[causeCats[0]]}` : '');
    return { text: `Limited ops${suffix}`, tone: 'warn', kind: 'advisory' };
  }
  if (top.severity === 'disrupted' && top.category === 'power_outage') {
    return { text: 'Power outage · ops disrupted', tone: 'warn', kind: 'advisory' };
  }
  if (top.category === 'uphill_closed') {
    return { text: 'Uphill access closed', tone, kind: 'advisory' };
  }
  if (top.category === 'high_wind' && top.severity === 'advisory') {
    return { text: 'High wind advisory', tone: 'warn', kind: 'advisory' };
  }
  return { text: ADVISORY_SHORT_LABELS[top.category] || 'Ops advisory', tone, kind: 'advisory' };
}

export function formatAdvisoryRowDetail(advisories, { hasEvents = false } = {}) {
  if (!Array.isArray(advisories) || advisories.length === 0) return null;
  const filtered = hasEvents
    ? advisories.filter((a) => !(a.category === 'major_event' && a.severity === 'info'))
    : advisories;
  if (filtered.length === 0) return null;
  const top = filtered[0];
  const labels = filtered.slice(0, 3).map((a) => ADVISORY_DETAIL_LABELS[a.category] || a.category);
  const label = isFullResortClosure(top)
    ? 'Resort closed'
    : (top.severity === 'disrupted' || top.severity === 'closed' ? 'Ops alert' : 'Ops notice');
  return { label, text: labels.join(' · '), warn: top.severity !== 'info' };
}

/**
 * Resolve ultra-terse (3-7 word), physically verified hero cue and structured
 * mountain-ops facts for a target ISO date. Zero unproven inference.
 */
export function resolveOpsCueForDate(opsContext, dateIso, { isToday = false, activeLot = null } = {}) {
  const hasOps = Boolean(opsContext && typeof opsContext === 'object');
  if (!hasOps && !activeLot?.turnoverActive) {
    return { cue: null, events: [], advisories: [], windRisk: 'NONE', maxGustMph: null, snowCheck: null, vmsAlert: null };
  }
  const safeOps = hasOps ? opsContext : {};
  const allEvents = Array.isArray(safeOps.daily_events) ? safeOps.daily_events : [];
  const events = dateIso
    ? allEvents.filter((e) => {
        if (!e || !e.title) return false;
        const sd = e.start_date || '';
        const ed = e.end_date || sd;
        return (!sd || sd <= dateIso) && (!ed || dateIso <= ed);
      })
    : [];
  const advisories = normalizeOperationalAdvisories(safeOps.operational_advisories, dateIso);
  const topAdv = advisories[0] || null;
  const advCue = topAdv ? formatAdvisoryCue(advisories) : null;

  const windObj = safeOps.wind_hold || {};
  const dateWind = dateIso ? (windObj.by_date?.[dateIso] || safeOps.wind_hold_by_date?.[dateIso] || null) : null;
  const windRisk = dateWind
    ? normalizeWindHoldRisk(dateWind.expected_risk)
    : (isToday ? normalizeWindHoldRisk(windObj.expected_risk ?? safeOps.wind_hold_risk) : 'NONE');
  const rawGust = dateWind ? dateWind.max_gust_ms : (isToday ? (windObj.max_gust_ms ?? safeOps.max_gust_ms) : null);
  const maxGustMs = rawGust === null || rawGust === undefined ? NaN : Number(rawGust);
  const maxGustMph = Number.isFinite(maxGustMs) && maxGustMs > 0 ? Math.round(maxGustMs * MS_TO_MPH) : null;

  const rawSnow = safeOps.snow_check || null;
  const snowStatus = isToday ? String(rawSnow?.status || 'UNCONFIRMED').toUpperCase() : 'UNCONFIRMED';
  const confirmedM = Number(rawSnow?.confirmed_morning_snow_m);
  const forecastM = Number(rawSnow?.forecast_snow_24h_m);
  const confirmedIn = isToday && Number.isFinite(confirmedM) ? Math.round(confirmedM * M_TO_INCHES) : null;
  const forecastIn = isToday && Number.isFinite(forecastM) ? Math.round(forecastM * M_TO_INCHES) : null;
  const snowCheck = isToday && rawSnow
    ? { status: snowStatus, confirmedIn, forecastIn, source: rawSnow.source || null }
    : null;

  const vmsAlert = isToday && safeOps.vms_parking_alert ? String(safeOps.vms_parking_alert).trim() : null;
  const hardLockoutPolicy = String(safeOps.hard_lockout_policy || activeLot?.hardLockoutPolicy || '').trim() || null;

  let cue = null;
  if (topAdv && isFullResortClosure(topAdv) && advCue) {
    cue = advCue;
  } else if (vmsAlert) {
    const vmsTxt = buildTerseVmsCue(vmsAlert, { hardLockoutPolicy });
    if (vmsTxt) cue = { text: vmsTxt, tone: 'warn', kind: 'vms' };
  } else if (topAdv?.severity === 'disrupted' && advCue) {
    cue = advCue;
  } else if (windRisk === 'HIGH') {
    cue = {
      text: maxGustMph ? `Wind hold risk · ${formatSpeed(maxGustMph)} gusts` : (isToday ? 'Wind hold risk today' : 'Wind hold risk'),
      tone: 'warn',
      kind: 'wind',
    };
  } else if ((topAdv?.severity === 'closed' || topAdv?.severity === 'advisory') && advCue) {
    cue = advCue;
  } else if (events.length > 0) {
    const primaryEv = events[0];
    const cleanTitle = String(primaryEv.title).trim();
    cue = { text: `Event: ${cleanTitle}`, tone: 'neutral', kind: 'event' };
  } else if (snowStatus === 'CONFIRMED_POWDER' && confirmedIn !== null) {
    cue = { text: `Confirmed ${confirmedIn}" snow`, tone: 'ok', kind: 'snow' };
  } else if (snowStatus === 'UNDERPERFORMED' && confirmedIn !== null && forecastIn !== null) {
    cue = { text: `${confirmedIn}" fell vs ${forecastIn}" forecast`, tone: 'warn', kind: 'snow' };
  } else if (windRisk === 'ELEVATED' && maxGustMph) {
    cue = { text: `Gusty ridges · ${formatSpeed(maxGustMph)}`, tone: 'warn', kind: 'wind' };
  } else if (topAdv?.severity === 'info' && advCue) {
    cue = advCue;
  } else if (activeLot?.turnoverActive) {
    cue = {
      text: activeLot.savedVsPeakMin >= 4 ? 'Midday turnover · close lots open' : 'Parking opening · shorter walk',
      tone: 'ok',
      kind: 'turnover',
    };
  } else if (activeLot?.shifted && activeLot.lotName) {
    const deltaTxt = activeLot.deltaMin > 0 ? ` (+${activeLot.deltaMin}m)` : '';
    cue = { text: `Later lot: ${activeLot.lotName}${deltaTxt}`, tone: 'neutral', kind: 'lot' };
  }

  return { cue, events, advisories, windRisk, maxGustMph, snowCheck, vmsAlert };
}

/**
 * Build the B3 Three-Beat Journey Chain for the hero card:
 *   WB: Lot 7:54 -> +25m boot/walk -> Lift 8:19 (8:30)
 *   EB: Last chair 4:00 -> +15m to car -> Home 5:52
 */
export function buildHeroJourney(vm, pt) {
  if (!vm || vm.resortClosed || vm.resortOpsClosed || !pt || pt.past || pt.closed || !Number.isFinite(pt.durationS)) return null;
  const goingUp = isToMountain(vm.dir);
  if (goingUp) {
    const lotHr = pt.hour + pt.durationS / 3600;
    const baseAccessMin = Math.max(
      GOLDEN_MIN_PARK_TO_LIFT_MIN,
      Number(vm.resort?.parkToLiftMin) || GOLDEN_DEFAULT_PARK_TO_LIFT_MIN,
    );
    const isWknd = vm.date?.dayKind === 'weekend' || Boolean(vm.date?.isHoliday);
    const activeLot = resolveLotForArrival(vm.resort?.opsContext, lotHr, {
      demandTier: vm.resort?.demandTier || 'quiet_weekday',
      fallbackAccessMin: baseAccessMin,
      accessProfile: vm.resort?.accessProfile || null,
      isWeekend: isWknd,
      vmsParkingAlert: vm.date?.key === 'today' ? (vm.resort?.opsContext?.vms_parking_alert || null) : null,
      lotCutoffLocal: vm.resort?.lotCutoffLocal || null,
    });
    const accessMin = activeLot ? activeLot.effectiveAccessMin : baseAccessMin;
    const liftHr = lotHr + accessMin / 60;
    const openHr = vm.resort?.liftOpen ? parseLiftClockHour(vm.resort.liftOpen, null) : null;
    const closeHr = vm.resort?.liftClose ? parseLiftClockHour(vm.resort.liftClose, null) : null;
    const lotCutoffHr = vm.resort?.lotCutoffLocal ? parseLiftClockHour(vm.resort.lotCutoffLocal, null) : null;
    const lateMin = Number.isFinite(openHr) ? Math.round((liftHr - openHr) * 60) : 0;
    const isAfternoonLaps = Boolean(Number.isFinite(openHr) && liftHr > openHr + 1.5 && Number.isFinite(closeHr) && closeHr > liftHr);
    const arrivesAfterClose = Boolean(Number.isFinite(closeHr) && liftHr >= closeHr - 1e-6);
    if (arrivesAfterClose) {
      return {
        step1Label: 'Depart',
        step1Time: formatClockCompactNoAmPm(pt.hour),
        midText: `${formatCompactDurationMin(Math.round(pt.durationS / 60))} drive`,
        step2Label: 'Arrive',
        step2Time: formatClockCompactNoAmPm(lotHr),
        refText: '',
        tone: 'ok',
        activeLot,
      };
    }
    const pastCutoff = Boolean(!activeLot?.turnoverActive && Number.isFinite(lotCutoffHr) && lotHr > lotCutoffHr + 1e-6);

    let tone = 'ok';
    let refText = '';
    if (isAfternoonLaps) {
      const remMin = Math.max(0, Math.round((closeHr - liftHr) * 60));
      refText = `~${formatCompactDurationMin(remMin)} to close`;
      tone = 'ok';
    } else {
      tone = lateMin > 0 || pastCutoff ? 'warn' : 'ok';
      refText = lateMin > 0 && Number.isFinite(openHr)
        ? `after ${formatClockCompactNoAmPm(openHr)}`
        : (pastCutoff && Number.isFinite(lotCutoffHr)
            ? `lot ~${formatClockCompactNoAmPm(lotCutoffHr)}`
            : (Number.isFinite(openHr) ? `(${formatClockCompactNoAmPm(openHr)})` : ''));
    }
    return {
      step1Label: 'Lot',
      step1Time: formatClockCompactNoAmPm(lotHr),
      midText: `+${accessMin}m ${resolveShortAccessLabel(vm.resort?.parkToLiftNote, activeLot?.shifted ? activeLot.transitMode : null)}`,
      step2Label: 'Lift',
      step2Time: formatClockCompactNoAmPm(liftHr),
      refText,
      tone,
      activeLot,
    };
  }
  const homeHr = pt.hour + pt.durationS / 3600;
  const closeHr = vm.resort?.liftClose ? parseLiftClockHour(vm.resort.liftClose, null) : null;
  const l2cMin = Math.max(
    GOLDEN_MIN_PARK_TO_LIFT_MIN,
    Number(vm.resort?.liftToCarMin) || Number(vm.resort?.parkToLiftMin) || 15,
  );
  if (!Number.isFinite(closeHr)) {
    return {
      step1Label: 'Depart',
      step1Time: formatClockCompactNoAmPm(pt.hour),
      midText: `+${l2cMin}m to car`,
      step2Label: 'Home',
      step2Time: formatClockCompactNoAmPm(homeHr),
      refText: '',
      tone: 'ok',
    };
  }
  if (pt.hour >= closeHr - 0.1) {
    const waitingAfter = pt.hour > closeHr + l2cMin / 60 + 0.55;
    return {
      step1Label: 'Last chair',
      step1Time: formatClockCompactNoAmPm(closeHr),
      midText: waitingAfter ? 'after rush' : `+${l2cMin}m to car`,
      step2Label: 'Home',
      step2Time: formatClockCompactNoAmPm(homeHr),
      refText: '',
      tone: 'ok',
    };
  }
  return {
    step1Label: 'Off snow',
    step1Time: formatClockCompactNoAmPm(Math.max(9, pt.hour - l2cMin / 60)),
    midText: `+${l2cMin}m to car`,
    step2Label: 'Home',
    step2Time: formatClockCompactNoAmPm(homeHr),
    refText: '(early)',
    tone: 'ok',
  };
}
