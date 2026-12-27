/**
 * drive.ski - Asymmetric Forecast Uncertainty Bands & Human Bound Formatting
 *
 * Computes slope-aware inner and outer travel-time envelopes clamped strictly
 * at the free-flow floor, scaling with reliability tier, forecast horizon, and
 * corridor sensor coverage. Formats human-readable "+Xm / -Ym" hero bounds.
 */

import { isToMountain } from './core/region.js';
import {
  GOLDEN_DEFAULT_PARK_TO_LIFT_MIN,
  computeWbRemainingSlopeH,
  formatDecimalClock,
  interpTurnoverRelOcc,
  minWbClosingLapsSlopeH,
  parseLiftClockHour,
  resolveUpBoundMin,
  resolveDemandTier,
  resolveEffectiveLiftTiming,
  formatWindowRangeLabel,
  computeGoldenWindows,
  resolveGoldenWindowStatus,
  buildGoldenWindowSummary,
  buildHeroJourney,
  normalizeWindHoldRisk,
  resolveLotForArrival,
  resolveOpsCueForDate,
} from './core/golden.js';

export {
  computeWbRemainingSlopeH,
  formatDecimalClock,
  interpTurnoverRelOcc,
  minWbClosingLapsSlopeH,
  normalizeWindHoldRisk,
  parseLiftClockHour,
  resolveDemandTier,
  resolveEffectiveLiftTiming,
  formatWindowRangeLabel,
  computeGoldenWindows,
  resolveGoldenWindowStatus,
  buildGoldenWindowSummary,
  buildHeroJourney,
  resolveLotForArrival,
  resolveOpsCueForDate,
};

const MIN_FREE_FLOW_S = 1800;
const SLOPE_NORM_S = 600;
const FLAT_UP_MULT = 1.12;
const FLAT_DN_MULT = 0.88;
const RISING_UP_DELTA = 0.30;
const RISING_DN_DELTA = 0.30;
const FALLING_UP_DELTA = 0.36;
const FALLING_DN_DELTA = 0.40;
const REL_SCALE_HIGH = 1.05;
const REL_SCALE_MOD = 1.32;
const REL_SCALE_LOW = 1.65;
const UNMEASURED_QUALITY_SCALE = 1.35;
const HORIZON_DAY_GROWTH = 0.035;
const CORE_SPREAD_CAP_S = 1200;
const MAX_CORE_SCALE = 1.65;
const MAX_DISPLAY_UP_S = 7200;
const HERO_BOUND_MIN_SHOW = 5;
const HERO_BOUND_DN_SHOW = 3;

const GOLDEN_EARLY_GRACE_H = 0.10;
const GOLDEN_LATE_GRACE_H = 0.05;
const GOLDEN_WB_EARLY_WEIGHT = 0.20;
const GOLDEN_WB_LATE_WEIGHT = 0.40;
const GOLDEN_EB_EARLY_GRACE_H = 0.10;
const GOLDEN_EB_LATE_GRACE_H = 0.15;
const GOLDEN_EB_EARLY_WEIGHT = 0.25;
const GOLDEN_EB_LATE_WEIGHT = 0.40;

const STRATEGY_LABELS = {
  first_chair: 'First chair',
  relaxed_morning: 'Relaxed morning',
  beat_the_rush: 'Beat the rush',
  after_last_chair: 'After last chair',
  apres_dinner_wait: 'Apres dinner wait',
};

export const STORM_SPREAD_THRESHOLD_S = 1200;

export function formatDurationHuman(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '--';
  const totalMin = Math.max(1, Math.round(seconds / 60));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h === 0 ? `${m}m` : `${h}h${String(m).padStart(2, '0')}m`;
}

export function formatHourParts(hour) {
  if (!Number.isFinite(hour)) return { main: '--:--', ampm: '', short: '--' };
  const totalMin = ((Math.round(hour * 60) % 1440) + 1440) % 1440;
  const h24 = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const minStr = String(min).padStart(2, '0');
  const short = min === 0 ? `${h12}${h24 >= 12 ? 'p' : 'a'}` : `${h12}:${minStr}${h24 >= 12 ? 'p' : 'a'}`;
  return { main: `${h12}:${minStr}`, ampm, short };
}

/**
 * Compute the earliest non-past :15 departure hour for Today from the feed's
 * local clock (`YYYY-MM-DD HH:MM TZ`). Returns null for future days or missing clocks.
 */
export function resolveMinDepartHour(localTime, dateMeta = null) {
  const isToday = !dateMeta || dateMeta.key === 'today' || dateMeta.horizonDays === 0;
  if (!isToday) return null;
  const m = String(localTime || '').match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})/);
  if (!m) return null;
  if (dateMeta?.date && m[1] !== dateMeta.date) return null;
  const h = Number(m[2]);
  const min = Number(m[3]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) return null;
  return Math.ceil((h * 60 + min) / 15) / 4;
}

export function resolveReliabilityTier(rel, confidence = 50) {
  if (typeof rel === 'string') {
    const s = rel.trim().toLowerCase();
    if (s === 'high' || s === 'low') return s;
    if (s === 'moderate' || s === 'mod' || s === 'mid' || s === 'medium') return 'moderate';
  }
  const cf = Number.isFinite(confidence) ? confidence : 50;
  return cf >= 70 ? 'high' : cf >= 45 ? 'moderate' : 'low';
}

function formatBoundMin(mins) {
  const m = Math.max(0, Math.round(mins));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  const rem = m % 60;
  return rem > 0 ? `${h}h${String(rem).padStart(2, '0')}m` : `${h}h`;
}

export function computeAsymmetricUncertaintyBands(
  hourly,
  { confidencePct = 55, dataQuality = 'high', horizonDays = 0 } = {},
) {
  if (!Array.isArray(hourly) || hourly.length === 0) return [];
  const baseVals = hourly.map((h) => (Number.isFinite(h.curveForecastS) ? h.curveForecastS : h.durationS));
  const qualScale = dataQuality === 'low_unmeasured' ? UNMEASURED_QUALITY_SCALE : 1.0;
  const horScale = 1 + Math.min(Math.max(0, Number(horizonDays) || 0), 7) * HORIZON_DAY_GROWTH;

  return hourly.map((pt, i) => {
    const baseS = baseVals[i];
    if (!Number.isFinite(baseS) || pt.past || pt.closed) {
      return { ...pt, s1LoS: null, s1HiS: null, s2LoS: null, s2HiS: null, upBoundMin: 0, dnBoundMin: 0 };
    }
    const delayS = Math.max(0, Number(pt.delayMin) || 0) * 60;
    const freeFlowS = Math.max(MIN_FREE_FLOW_S, baseS - delayS);
    const prevS = i > 0 ? baseVals[i - 1] : baseS;
    const nextS = i < hourly.length - 1 ? baseVals[i + 1] : baseS;
    const slopeS = i > 0 && i < hourly.length - 1 ? (nextS - prevS) / 2 : nextS - prevS;
    const sNorm = Math.max(-1, Math.min(1, slopeS / SLOPE_NORM_S));
    const upMult = sNorm >= 0 ? FLAT_UP_MULT + sNorm * RISING_UP_DELTA : FLAT_UP_MULT + sNorm * FALLING_UP_DELTA;
    const dnMult = sNorm >= 0 ? FLAT_DN_MULT - sNorm * RISING_DN_DELTA : FLAT_DN_MULT - sNorm * FALLING_DN_DELTA;

    const tier = resolveReliabilityTier(pt.rel, pt.confidence ?? confidencePct);
    const relScale = tier === 'high' ? REL_SCALE_HIGH : tier === 'moderate' ? REL_SCALE_MOD : REL_SCALE_LOW;
    const coreScale = Math.min(MAX_CORE_SCALE, relScale * qualScale * horScale);

    const rawUpS = Number.isFinite(pt.hiS) && pt.hiS > baseS ? pt.hiS - baseS : Math.max(240, delayS * 0.32 + 180);
    const rawDnS = Number.isFinite(pt.loS) && pt.loS < baseS ? baseS - pt.loS : Math.min(delayS, Math.max(120, delayS * 0.24));
    // Server hi_s already includes upper-range storm/incident tails; only scale the core traffic spread
    const coreUpS = Math.min(rawUpS, CORE_SPREAD_CAP_S);
    const tailUpS = Math.max(0, rawUpS - CORE_SPREAD_CAP_S);
    const up2S = Math.min(MAX_DISPLAY_UP_S, Math.max(0, coreUpS * coreScale * upMult + tailUpS));
    const dn2S = Math.min(Math.max(0, baseS - freeFlowS), Math.max(0, rawDnS * coreScale * dnMult));

    return {
      ...pt,
      s1LoS: Math.round(baseS - dn2S * 0.5),
      s1HiS: Math.round(baseS + up2S * 0.5),
      s2LoS: Math.round(baseS - dn2S),
      s2HiS: Math.round(baseS + up2S),
      upBoundMin: Math.round(up2S / 60),
      dnBoundMin: Math.round(dn2S / 60),
    };
  });
}

export function isVolatileRange(pt) {
  return Boolean(
    pt && !pt.past && Number.isFinite(pt.loS) && Number.isFinite(pt.hiS) && pt.hiS - pt.loS > STORM_SPREAD_THRESHOLD_S,
  );
}

export function formatHeroBounds(pt) {
  if (!pt || pt.past || pt.closed) return '';
  const baseS = Number.isFinite(pt.curveForecastS) ? pt.curveForecastS : pt.durationS;
  const upMin = resolveUpBoundMin(pt, baseS);
  const dnMin = Number.isFinite(pt.dnBoundMin)
    ? pt.dnBoundMin
    : (Number.isFinite(pt.loS) && Number.isFinite(baseS) ? Math.max(0, Math.round((baseS - pt.loS) / 60)) : 0);
  if (upMin < HERO_BOUND_MIN_SHOW && dnMin < HERO_BOUND_MIN_SHOW) return '';
  if (upMin >= HERO_BOUND_MIN_SHOW && dnMin >= HERO_BOUND_DN_SHOW) return `+${formatBoundMin(upMin)} / -${formatBoundMin(dnMin)}`;
  if (upMin >= HERO_BOUND_MIN_SHOW) return `+${formatBoundMin(upMin)}`;
  return upMin >= HERO_BOUND_DN_SHOW ? `+${formatBoundMin(upMin)} / -${formatBoundMin(dnMin)}` : `-${formatBoundMin(dnMin)}`;
}

function lerpOpt(a, b, f) {
  return Number.isFinite(a) && Number.isFinite(b) ? Math.round(a + (b - a) * f) : null;
}

function interpolateCandidates(aCands, bCands, f, fallback) {
  if (!Array.isArray(aCands) || aCands.length === 0 || !Array.isArray(bCands) || bCands.length === 0) {
    return fallback;
  }
  const bMap = new Map(bCands.map((c) => [c.gateway || c.route, c]));
  const merged = aCands.map((ca) => {
    const cb = bMap.get(ca.gateway || ca.route);
    if (!cb || ca.closed || cb.closed || !Number.isFinite(ca.totalS) || !Number.isFinite(cb.totalS)) {
      return f < 0.5 ? ca : (cb || ca);
    }
    const totalS = Math.round(ca.totalS + (cb.totalS - ca.totalS) * f);
    const delayMin = Math.round((Number(ca.delayMin) || 0) + ((Number(cb.delayMin) || 0) - (Number(ca.delayMin) || 0)) * f);
    return { ...(f < 0.5 ? ca : cb), totalS, durationHuman: formatDurationHuman(totalS), delayMin };
  });
  const open = merged.filter((c) => !c.closed).sort((x, y) => x.totalS - y.totalS);
  const closed = merged.filter((c) => c.closed);
  const ranked = [...open, ...closed];
  if (ranked.length === 0) return fallback;
  const winMin = Math.max(1, Math.round(ranked[0].totalS / 60));
  return ranked.map((c, idx) => ({
    ...c,
    deltaMin: idx === 0 ? 0 : Math.max(0, Math.round(c.totalS / 60) - winMin),
  }));
}

/**
 * Resolve an hourly entry at an exact integer hour or a smooth :15 increment
 * interpolated between two adjacent open, non-past hourly points.
 */
export function resolvePointAtHour(hourly, hour) {
  if (!Array.isArray(hourly) || hourly.length === 0 || !Number.isFinite(hour)) return null;
  const exact = hourly.find((h) => Math.abs(h.hour - hour) < 1e-6);
  if (exact) return exact;

  const qHr = Math.round(hour * 4) / 4;
  const loHr = Math.floor(qHr);
  const hiHr = loHr + 1;
  const a = hourly.find((h) => h.hour === loHr);
  const b = hourly.find((h) => h.hour === hiHr);
  if (a && b && !a.past && !b.past && !a.closed && !b.closed) {
    const f = qHr - loHr;
    const base = f < 0.5 ? a : b;
    const candidates = interpolateCandidates(a.candidates, b.candidates, f, base.candidates);
    const durS = Math.round(a.durationS + (b.durationS - a.durationS) * f);
    const cfA = Number.isFinite(a.curveForecastS) ? a.curveForecastS : a.durationS;
    const cfB = Number.isFinite(b.curveForecastS) ? b.curveForecastS : b.durationS;
    const curveForecastS = Math.round(cfA + (cfB - cfA) * f);
    const delayMin = Math.round((Number(a.delayMin) || 0) + ((Number(b.delayMin) || 0) - (Number(a.delayMin) || 0)) * f);
    const upBoundMin = Math.round((Number(a.upBoundMin) || 0) + ((Number(b.upBoundMin) || 0) - (Number(a.upBoundMin) || 0)) * f);
    const dnBoundMin = Math.round((Number(a.dnBoundMin) || 0) + ((Number(b.dnBoundMin) || 0) - (Number(a.dnBoundMin) || 0)) * f);
    const parts = formatHourParts(qHr);
    return {
      ...base,
      hour: qHr,
      label: `${parts.main} ${parts.ampm}`,
      shortAxis: parts.short,
      durationS: durS,
      curveForecastS,
      durationHuman: formatDurationHuman(durS),
      delayMin,
      candidates,
      loS: lerpOpt(a.loS, b.loS, f) ?? base.loS,
      hiS: lerpOpt(a.hiS, b.hiS, f) ?? base.hiS,
      s1LoS: lerpOpt(a.s1LoS, b.s1LoS, f),
      s1HiS: lerpOpt(a.s1HiS, b.s1HiS, f),
      s2LoS: lerpOpt(a.s2LoS, b.s2LoS, f),
      s2HiS: lerpOpt(a.s2HiS, b.s2HiS, f),
      upBoundMin,
      dnBoundMin,
      interpolated: true,
    };
  }
  const open = hourly.filter((h) => !h.past && !h.closed);
  const pool = open.length > 0 ? open : hourly;
  return pool.reduce((best, cur) => (Math.abs(cur.hour - qHr) < Math.abs(best.hour - qHr) ? cur : best));
}

/**
 * Pick the default active departure time pinned to a :15 increment on the hour
 * at the peak of the primary golden window, falling back cleanly to vm.bestHour.
 */
export function resolveDefaultActiveHour(vm) {
  if (!vm || vm.pastWindow || !Array.isArray(vm.hourly) || vm.hourly.length === 0) return null;
  const openUpcoming = vm.hourly.filter((h) => !h.past && !h.closed);
  if (openUpcoming.length === 0) return vm.bestHour ?? vm.hourly[0].hour;

  const minDep = Number.isFinite(vm.minDepartHr) ? vm.minDepartHr : resolveMinDepartHour(vm.localTime, vm.date);
  const minOpen = openUpcoming[0].hour;
  const maxOpen = openUpcoming[openUpcoming.length - 1].hour;
  const canUseQuarter = (qHr) => {
    if (!Number.isFinite(qHr) || qHr < minOpen - 1e-6 || qHr > maxOpen + 1e-6) return false;
    if (Number.isFinite(minDep) && qHr < minDep - 1e-6) return false;
    const pt = resolvePointAtHour(vm.hourly, qHr);
    return Boolean(pt && !pt.past && !pt.closed && Math.abs(pt.hour - qHr) < 1e-6);
  };

  const wins = Array.isArray(vm.goldenWindows) ? vm.goldenWindows : [];
  if (wins.length > 0) {
    const w0 = wins[0];
    const peakQ = Math.round(w0.peakHr * 4) / 4;
    if (canUseQuarter(peakQ)) return peakQ;
    if (Number.isFinite(minDep) && peakQ < minDep - 1e-6) {
      const clampedMin = Math.round(minDep * 4) / 4;
      if (canUseQuarter(clampedMin)) return clampedMin;
    }
    const eligibleOpen = Number.isFinite(minDep)
      ? openUpcoming.filter((h) => h.hour >= minDep - 1e-6)
      : openUpcoming;
    if (Number.isFinite(minDep) && eligibleOpen.length === 0) return null;
    const baseOpen = eligibleOpen;
    const inside = baseOpen.filter((h) => h.hour >= w0.startHr - 1e-6 && h.hour <= w0.endHr + 1e-6);
    const pool = inside.length > 0 ? inside : baseOpen.filter((h) => Math.abs(h.hour - w0.peakHr) <= 0.5);
    if (pool.length > 0) {
      return pool.reduce((best, cur) => {
        const dCur = Math.abs(cur.hour - w0.peakHr);
        const dBest = Math.abs(best.hour - w0.peakHr);
        if (Math.abs(dCur - dBest) < 1e-6) {
          if (cur.hour === vm.bestHour) return cur;
          if (best.hour === vm.bestHour) return best;
          return cur.hour < best.hour ? cur : best;
        }
        return dCur < dBest ? cur : best;
      }).hour;
    }
  }
  const fallbackHr = vm.bestHour ?? openUpcoming[0].hour;
  if (Number.isFinite(minDep) && Number.isFinite(fallbackHr) && fallbackHr < minDep - 1e-6) {
    const clampedMin = Math.round(minDep * 4) / 4;
    if (canUseQuarter(clampedMin)) return clampedMin;
    const nextOpen = openUpcoming.find((h) => h.hour >= minDep - 1e-6);
    if (nextOpen) return nextOpen.hour;
    // Zero-past-time invariant: never return a departure clock time behind Now
    return null;
  }
  return fallbackHr;
}

export function wbCost(entry, openHr, parkToLiftH = GOLDEN_DEFAULT_PARK_TO_LIFT_MIN / 60) {
  const arrHr = entry.hour + entry.durationS / 3600;
  const onLiftHr = arrHr + Math.max(0, parkToLiftH);
  const early = Math.max(0, (openHr - GOLDEN_EARLY_GRACE_H) - onLiftHr);
  const late = Math.max(0, onLiftHr - (openHr + GOLDEN_LATE_GRACE_H));
  return entry.durationS + early * 3600 * GOLDEN_WB_EARLY_WEIGHT + late * 3600 * GOLDEN_WB_LATE_WEIGHT;
}

export function ebCost(entry, closeHr, liftToCarH = GOLDEN_DEFAULT_PARK_TO_LIFT_MIN / 60) {
  const targetDepartHr = closeHr + Math.max(0, liftToCarH);
  const early = Math.max(0, (targetDepartHr - GOLDEN_EB_EARLY_GRACE_H) - entry.hour);
  const wait = Math.max(0, entry.hour - (targetDepartHr + 0.25));
  return entry.durationS + early * 3600 * GOLDEN_EB_EARLY_WEIGHT + wait * 3600 * GOLDEN_EB_LATE_WEIGHT;
}

export function strategyLabel(key) {
  return STRATEGY_LABELS[key] || String(key || '').replace(/_/g, ' ');
}

function makeOption(key, entry, extra = {}) {
  const start = formatHourParts(entry.hour);
  const end = formatHourParts(entry.hour + 1);
  return {
    key,
    label: STRATEGY_LABELS[key] || key,
    hour: entry.hour,
    window: `${start.main} ${start.ampm} - ${end.main} ${end.ampm}`,
    durationHuman: entry.durationHuman,
    delayMin: entry.delayMin,
    route: entry.route,
    savesMin: extra.savesMin ?? null,
  };
}

export function selectSkiDayWindow(
  hourly,
  {
    dir,
    liftOpen,
    liftClose,
    hasEveningTown,
    hasNightSkiing = false,
    isToday,
    parkToLiftMin = GOLDEN_DEFAULT_PARK_TO_LIFT_MIN,
    liftToCarMin = null,
    lotCutoffLocal = null,
    demandTier = 'quiet_weekday',
    opsContext = null,
    accessProfile = null,
    isWeekend = false,
    minDepartHr = null,
  },
) {
  const openHr = parseLiftClockHour(liftOpen, 8.5);
  const closeHr = parseLiftClockHour(liftClose, 16.0);
  const baseP2lMin = Math.max(
    0,
    Number.isFinite(Number(parkToLiftMin)) ? Number(parkToLiftMin) : GOLDEN_DEFAULT_PARK_TO_LIFT_MIN,
  );
  const p2lH = baseP2lMin / 60;
  const l2cH =
    (Number.isFinite(Number(liftToCarMin)) && liftToCarMin !== null
      ? Math.max(0, Number(liftToCarMin))
      : baseP2lMin) / 60;
  const p2lHFor = (entry, depHr = entry?.hour) => {
    if ((!opsContext && !accessProfile) || !Number.isFinite(entry?.durationS) || !Number.isFinite(depHr)) return p2lH;
    const arrLotH = depHr + entry.durationS / 3600;
    const lot = resolveLotForArrival(opsContext, arrLotH, {
      demandTier,
      fallbackAccessMin: baseP2lMin,
      accessProfile,
      isWeekend,
      vmsParkingAlert: isToday ? (opsContext?.vms_parking_alert || null) : null,
      lotCutoffLocal,
    });
    return (lot ? lot.effectiveAccessMin : baseP2lMin) / 60;
  };
  const upcoming = isToday ? hourly.filter((e) => !e.past) : hourly.slice();
  if (upcoming.length === 0) return { best: null, pastWindow: Boolean(isToday), options: [] };

  // Zero-past-time invariant: when Today's earliest non-past :15 exceeds the last upcoming slot hour, window passed
  const maxUpcomingHr = Math.max(...upcoming.map((e) => e.hour));
  if (isToday && Number.isFinite(minDepartHr) && minDepartHr > maxUpcomingHr + 1e-6) {
    return { best: null, pastWindow: true, options: [] };
  }

  if (isToMountain(dir)) {
    const viable = upcoming.filter((e) => {
      if (isToday && Number.isFinite(minDepartHr)) {
        if (e.hour < minDepartHr - 1.0 + 1e-6) return false;
        if (e.hour < minDepartHr - 1e-6) {
          const hasNext = upcoming.some((o) => o.hour === e.hour + 1);
          if (!hasNext) return false;
        }
      }
      return true;
    });
    if (viable.length === 0) return { best: null, pastWindow: Boolean(isToday), options: [] };
    const openPool = viable.filter((e) => !e.closed);
    const pool = openPool.length > 0 ? openPool : viable;
    const effDepHr = (e) => (
      isToday && Number.isFinite(minDepartHr) && e.hour < minDepartHr - 1e-6 ? minDepartHr : e.hour
    );
    const best = pool.reduce((a, b) => {
      const depA = effDepHr(a);
      const depB = effDepHr(b);
      const pa = p2lHFor(a, depA);
      const pb = p2lHFor(b, depB);
      const ca = wbCost({ ...a, hour: depA }, openHr, pa);
      const cb = wbCost({ ...b, hour: depB }, openHr, pb);
      if (Math.abs(cb - ca) <= 1e-6) {
        const da = Math.abs((depA + a.durationS / 3600 + pa) - openHr);
        const db = Math.abs((depB + b.durationS / 3600 + pb) - openHr);
        if (Math.abs(db - da) <= 1e-6) return b.hour > a.hour ? b : a;
        return db < da ? b : a;
      }
      return cb < ca ? b : a;
    });

    const options = [];
    const fcPool = pool.filter((e) => e.hour + e.durationS / 3600 + p2lHFor(e) <= openHr + 0.25);
    const fc = fcPool.length > 0
      ? fcPool.reduce((a, b) => {
          const ca = wbCost(a, openHr, p2lHFor(a));
          const cb = wbCost(b, openHr, p2lHFor(b));
          if (Math.abs(cb - ca) <= 1e-6) return b.hour > a.hour ? b : a;
          return cb < ca ? b : a;
        })
      : null;
    if (fc) options.push(makeOption('first_chair', fc));
    const latePool = pool.filter((e) => e.hour >= 8);
    if (latePool.length > 0) {
      const lm = latePool.reduce((a, b) => (b.durationS < a.durationS ? b : a));
      if (!fc || lm.hour !== fc.hour) options.push(makeOption('relaxed_morning', lm));
    }
    return { best, pastWindow: false, options };
  }

  let maxPrimary = 17;
  if (hasNightSkiing || closeHr > 16.0) {
    const effClose = hasNightSkiing ? Math.max(closeHr, 21.0) : closeHr;
    maxPrimary = Math.min(23, Math.max(17, Math.ceil(effClose) + (effClose < 22.0 ? 1 : 0)));
  }
  const apresHours = [maxPrimary + 1, maxPrimary + 2].filter((h) => h <= 23);

  let primary = upcoming.filter((e) => e.hour >= 13 && e.hour <= maxPrimary);
  if (primary.length === 0 && isToday && hasEveningTown && apresHours.length > 0) {
    primary = upcoming.filter((e) => apresHours.includes(e.hour));
  }
  if (primary.length === 0) return { best: null, pastWindow: isToday, options: [] };

  const openPrimary = primary.filter((e) => !e.closed);
  const pool = openPrimary.length > 0 ? openPrimary : primary;
  const targetDepartHr = closeHr + l2cH;
  const best = pool.reduce((a, b) => {
    const ca = ebCost(a, closeHr, l2cH);
    const cb = ebCost(b, closeHr, l2cH);
    if (Math.abs(cb - ca) <= 1e-6) {
      const da = Math.abs(a.hour - targetDepartHr);
      const db = Math.abs(b.hour - targetDepartHr);
      if (Math.abs(db - da) <= 1e-6) {
        if (b.durationS !== a.durationS) return b.durationS < a.durationS ? b : a;
        return b.hour < a.hour ? b : a;
      }
      return db < da ? b : a;
    }
    return cb < ca ? b : a;
  });

  const options = [];
  const closeSlotHr = Math.min(maxPrimary, Math.max(15, Math.floor(targetDepartHr + 0.5)));
  const afterClose = pool.find((e) => e.hour === closeSlotHr) || null;
  if (afterClose) options.push(makeOption('after_last_chair', afterClose));

  const early = pool.filter((e) => e.hour === 13 || e.hour === 14);
  if (early.length > 0) {
    const beat = early.reduce((a, b) => (b.durationS < a.durationS ? b : a));
    if (!afterClose || afterClose.durationS - beat.durationS >= 900) {
      options.push(makeOption('beat_the_rush', beat));
    }
  }
  if (hasEveningTown && afterClose && apresHours.length > 0) {
    const apresPool = upcoming.filter((e) => apresHours.includes(e.hour) && !e.closed);
    if (apresPool.length > 0) {
      const apres = apresPool.reduce((a, b) => (b.durationS < a.durationS ? b : a));
      if (afterClose.durationS - apres.durationS >= 1200) {
        options.push(makeOption('apres_dinner_wait', apres, { savesMin: Math.round((afterClose.durationS - apres.durationS) / 60) }));
      }
    }
  }
  return { best, pastWindow: false, options };
}

export function solveArriveBy(hourly, { arriveByHour, confidenceLevel = 'typical', resortClosed = false, resortName = '' } = {}) {
  const mode = confidenceLevel === 'conservative' ? 'conservative' : 'typical';
  const targetClock = Number.isFinite(arriveByHour) ? formatDecimalClock(arriveByHour) : null;
  const emptyRes = (note) => ({
    target_arrival: targetClock,
    confidence_level: mode,
    feasible: false,
    leave_by_hour: null,
    leave_by_clock: null,
    expected_duration_s: null,
    expected_duration_human: null,
    expected_arrival: null,
    upper_bound_arrival: null,
    route: null,
    buffer_min: null,
    note,
  });
  if (resortClosed) {
    return emptyRes(`${resortName || 'Resort'} is closed (no alpine operations).`);
  }
  if (!Array.isArray(hourly) || hourly.length === 0 || !Number.isFinite(arriveByHour)) {
    return emptyRes('No departure curve available to compute an arrive-by time.');
  }

  const eligible = hourly
    .filter((e) => e && !e.past && !e.closed && Number.isFinite(e.durationS))
    .slice()
    .sort((a, b) => a.hour - b.hour);
  if (eligible.length === 0) {
    return emptyRes('All departure slots in this window are closed or already past.');
  }

  const upperOf = (slot) =>
    Number.isFinite(slot.s2HiS) ? slot.s2HiS : Number.isFinite(slot.hiS) ? slot.hiS : slot.durationS;

  const samples = [];
  for (let i = 0; i < eligible.length; i += 1) {
    const a = eligible[i];
    const aTyp = a.durationS;
    const aUpper = Math.max(aTyp, upperOf(a));
    const b = eligible[i + 1];
    if (b && b.hour === a.hour + 1) {
      const bTyp = b.durationS;
      const bUpper = Math.max(bTyp, upperOf(b));
      for (let k = 0; k < 4; k += 1) {
        const f = k / 4;
        samples.push({
          depHr: a.hour + f,
          typS: Math.round(aTyp + (bTyp - aTyp) * f),
          upperS: Math.round(aUpper + (bUpper - aUpper) * f),
          route: f < 0.5 ? a.route || '' : b.route || '',
        });
      }
    } else {
      samples.push({ depHr: a.hour, typS: Math.round(aTyp), upperS: Math.round(aUpper), route: a.route || '' });
    }
  }

  let best = null;
  for (const s of samples) {
    const evalS = mode === 'conservative' ? s.upperS : s.typS;
    if (s.depHr + evalS / 3600 <= arriveByHour + 1e-9) best = s;
  }

  if (!best) {
    const first = samples[0];
    const firstEvalS = mode === 'conservative' ? first.upperS : first.typS;
    const earliestArrClock = formatDecimalClock(first.depHr + firstEvalS / 3600);
    return {
      ...emptyRes(
        `Target arrival ${targetClock} (${mode}) is unreachable within this window; earliest open departure at ${formatDecimalClock(first.depHr)} arrives around ${earliestArrClock}.`,
      ),
      expected_duration_s: first.typS,
      expected_duration_human: formatDurationHuman(first.typS),
      expected_arrival: formatDecimalClock(first.depHr + first.typS / 3600),
      upper_bound_arrival: formatDecimalClock(first.depHr + first.upperS / 3600),
      route: first.route || null,
    };
  }

  const typArrHr = best.depHr + best.typS / 3600;
  const upperArrHr = best.depHr + best.upperS / 3600;
  const evalArrHr = mode === 'conservative' ? upperArrHr : typArrHr;
  const bufferMin = Math.max(0, Math.round((arriveByHour - evalArrHr) * 60));
  const isLastSample = best === samples[samples.length - 1];
  let note;
  if (isLastSample && arriveByHour - evalArrHr >= 1.5) {
    note = 'Latest open departure slot in this ski-day window.';
  } else if (mode === 'conservative') {
    note = 'Uses upper forecast travel-time range (high_s) to meet target arrival under slower-than-typical conditions.';
  } else if (upperArrHr > arriveByHour + 1e-9) {
    note = 'Meets target on typical forecast; upper forecast travel-time range (high_s) arrives later. Use confidence_level="conservative" for upper-range arrival.';
  } else {
    note = 'Meets target arrival across both typical and upper forecast travel-time range (high_s).';
  }

  return {
    target_arrival: targetClock,
    confidence_level: mode,
    feasible: true,
    leave_by_hour: Number(best.depHr.toFixed(2)),
    leave_by_clock: formatDecimalClock(best.depHr),
    expected_duration_s: best.typS,
    expected_duration_human: formatDurationHuman(best.typS),
    expected_arrival: formatDecimalClock(typArrHr),
    upper_bound_arrival: formatDecimalClock(upperArrHr),
    route: best.route || null,
    buffer_min: bufferMin,
    note,
  };
}

export function isAlertActiveAtHour(alert, dateIso, hour) {
  if (!dateIso || !Number.isFinite(hour)) return true;
  const parseLocal = (iso) => {
    const m = String(iso || '').match(/^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})/);
    return m ? `${m[1]}T${m[2]}:${m[3]}` : null;
  };
  const hh = String(Math.floor(hour)).padStart(2, '0');
  const slotStart = `${dateIso}T${hh}:00`;
  const slotEnd = `${dateIso}T${hh}:59`;
  const onset = parseLocal(alert?.onset);
  const ends = parseLocal(alert?.ends || alert?.expires);
  if (onset && slotEnd < onset) return false;
  if (ends && ends <= slotStart) return false;
  return true;
}

export function resolveUpcomingWindowAlert(vm, activePt) {
  if (!vm || !activePt || activePt.past || !vm.date?.date || !Array.isArray(vm.activeAlerts) || vm.activeAlerts.length === 0) {
    return { headline: '', tone: 'none' };
  }
  const futureHrs = (vm.hourly || [])
    .filter((h) => h && !h.past && Number.isFinite(h.hour) && h.hour > Math.floor(activePt.hour))
    .map((h) => h.hour);
  if (futureHrs.length === 0) return { headline: '', tone: 'none' };
  const upcoming = [];
  for (const a of vm.activeAlerts) {
    const firstHr = futureHrs.find((hr) => isAlertActiveAtHour(a, vm.date.date, hr));
    if (firstHr !== undefined) upcoming.push({ alert: a, firstHr });
  }
  if (upcoming.length === 0) return { headline: '', tone: 'none' };
  upcoming.sort((x, y) => {
    const wDiff = (/warning/i.test(y.alert?.event || '') ? 1 : 0) - (/warning/i.test(x.alert?.event || '') ? 1 : 0);
    return wDiff !== 0 ? wDiff : x.firstHr - y.firstHr;
  });
  const pick = upcoming[0];
  return {
    headline: `${pick.alert.event || 'Winter Weather Alert'} from ${formatHourParts(pick.firstHr).short}`,
    tone: 'warn',
  };
}

export function resolvePeakWeatherCause(pt) {
  if (!pt || pt.closed) return '';
  const attrW = Number(pt.attr?.w ?? 0);
  const attrT = Number(pt.attr?.t ?? 0);
  const snowMmH = Number(pt.snowMmH ?? 0);
  const weatherDriven = (attrW >= 10 && attrW > attrT) || (snowMmH >= 2.0 && attrW >= attrT && attrW >= 5);
  if (!weatherDriven) return '';
  const reason = String(pt.reason || '');
  if (snowMmH >= 1.0 || /\bsnow|blizzard\b/i.test(reason)) return 'snow';
  if (/\bice|icy\b/i.test(reason)) return 'ice';
  if (/\bwind|gust/i.test(reason)) return 'wind';
  return 'weather';
}

export function summarizeCurvePeakDriver(vm, activePt) {
  if (!vm || !activePt || !Array.isArray(vm.hourly) || vm.hourly.length === 0) return null;
  const futureOpen = vm.hourly.filter((h) => h && !h.past && !h.closed && Number.isFinite(h.durationS));
  if (futureOpen.length === 0) return null;
  const peak = futureOpen.reduce((best, cur) => (cur.durationS > best.durationS ? cur : best), futureOpen[0]);
  const deltaMin = Math.round((peak.durationS - (activePt.durationS || 0)) / 60);
  const peakDelay = Math.round(peak.delayMin || 0);
  if (peak.hour === activePt.hour || deltaMin < 10 || peakDelay < 15) return null;
  const weatherCause = resolvePeakWeatherCause(peak);
  return {
    hour: peak.hour,
    label: peak.label || formatDecimalClock(peak.hour),
    durationHuman: peak.durationHuman || formatDurationHuman(peak.durationS),
    delayMin: peakDelay,
    deltaMin,
    cause: weatherCause || 'traffic',
    weatherMin: Math.round(Number(peak.attr?.w ?? 0)),
    trafficMin: Math.round(Number(peak.attr?.t ?? 0)),
  };
}
