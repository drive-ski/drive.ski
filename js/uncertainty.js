/**
 * drive.ski - Asymmetric Forecast Uncertainty Bands & Human Bound Formatting
 *
 * Computes slope-aware inner and outer travel-time envelopes clamped strictly
 * at the free-flow floor, scaling with reliability tier, forecast horizon, and
 * corridor sensor coverage. Formats human-readable "+Xm / -Ym" hero bounds.
 */

import { isToMountain } from './core/region.js';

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

const GOLDEN_STEP_H = 0.25;
const GOLDEN_MIN_PARK_TO_LIFT_MIN = 5;
const GOLDEN_DEFAULT_PARK_TO_LIFT_MIN = 30;
const GOLDEN_DAY_AREA_PARK_TO_LIFT_MIN = 15;
const GOLDEN_DAY_AREA_WKND_PARK_TO_LIFT_MIN = 25;
const GOLDEN_DEST_WKND_PARK_TO_LIFT_MIN = 40;
const GOLDEN_EARLY_GRACE_H = 0.10;
const GOLDEN_LATE_GRACE_H = 0.05;
const GOLDEN_WB_EARLY_WEIGHT = 0.20;
const GOLDEN_WB_LATE_WEIGHT = 0.40;
const GOLDEN_EB_EARLY_GRACE_H = 0.10;
const GOLDEN_EB_LATE_GRACE_H = 0.15;
const GOLDEN_EB_EARLY_WEIGHT = 0.25;
const GOLDEN_EB_LATE_WEIGHT = 0.40;
const GOLDEN_EARLY_COST_PER_H = 36;
const GOLDEN_LATE_COST_PER_H = 72;
const GOLDEN_MIN_WB_SLOPE_H = 2.75;
const GOLDEN_SEVERE_DELAY_MIN = 33;
const GOLDEN_MAX_UP_BOUND_MIN = 45;
const GOLDEN_WB_RUSH_PEAK_MIN = 15;
const GOLDEN_WB_RUSH_SWING_MIN = 5;
const GOLDEN_WB_POST_RELIEF_MIN = 5;
const GOLDEN_EB_EXODUS_PEAK_MIN = 20;
const GOLDEN_EB_EXODUS_SWING_MIN = 14;
const GOLDEN_EB_MIN_SAVINGS_MIN = 15;
const GOLDEN_EB_MAX_WINDOW_DELAY_MIN = 25;
const GOLDEN_MIN_WINDOW_SPAN_H = 0.5;
const GOLDEN_MIN_SPLIT_GAP_H = 0.75;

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

export function resolveEffectiveLiftTiming({
  liftOpen = '08:30',
  liftOpenWeekend = null,
  parkToLiftMin = null,
  parkToLiftWeekendMin = null,
  resortType = 'destination_town',
  dayKind = 'weekday',
  isHoliday = false,
} = {}) {
  const isWknd = String(dayKind || '').trim().toLowerCase() === 'weekend' || Boolean(isHoliday);
  const isDayArea = String(resortType || '') === 'day_area';
  const effLiftOpen = (isWknd && liftOpenWeekend) ? liftOpenWeekend : (liftOpen || (isWknd ? '08:30' : '09:00'));
  const fallbackP2l = isDayArea
    ? (isWknd ? GOLDEN_DAY_AREA_WKND_PARK_TO_LIFT_MIN : GOLDEN_DAY_AREA_PARK_TO_LIFT_MIN)
    : (isWknd ? GOLDEN_DEST_WKND_PARK_TO_LIFT_MIN : GOLDEN_DEFAULT_PARK_TO_LIFT_MIN);
  const rawP2l = isWknd && Number.isFinite(Number(parkToLiftWeekendMin)) && parkToLiftWeekendMin !== null
    ? Number(parkToLiftWeekendMin)
    : (Number.isFinite(Number(parkToLiftMin)) && parkToLiftMin !== null ? Number(parkToLiftMin) : fallbackP2l);
  return { liftOpen: effLiftOpen, parkToLiftMin: Math.max(GOLDEN_MIN_PARK_TO_LIFT_MIN, Math.round(rawP2l)), isWeekend: isWknd };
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

export function formatDecimalClock(hourFloat) {
  if (!Number.isFinite(hourFloat)) return null;
  const totalMin = ((Math.round(hourFloat * 60) % 1440) + 1440) % 1440;
  const h24 = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(min).padStart(2, '0')} ${ampm}`;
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

function resolveUpBoundMin(pt, baseS) {
  if (!pt) return 0;
  if (Number.isFinite(pt.upBoundMin)) return pt.upBoundMin;
  return Number.isFinite(pt.hiS) && Number.isFinite(baseS) ? Math.max(0, Math.round((pt.hiS - baseS) / 60)) : 0;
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

function parseLiftClockHour(clockStr, fallback) {
  if (typeof clockStr !== 'string') return fallback;
  const parts = clockStr.split(':').map(Number);
  if (parts.length < 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) return fallback;
  return parts[0] + parts[1] / 60;
}

function isVolatileForGolden(pt, durS) {
  return !pt || resolveUpBoundMin(pt, durS) >= GOLDEN_MAX_UP_BOUND_MIN;
}

function sampleEligibleCurve(hourly, minDepartHr = null) {
  const sorted = hourly.slice().sort((a, b) => a.hour - b.hour);
  const samples = [];
  const pushIfEligible = (sample) => {
    if (Number.isFinite(minDepartHr) && sample.t < minDepartHr - 1e-6) return;
    samples.push(sample);
  };
  for (let i = 0; i < sorted.length; i += 1) {
    const a = sorted[i];
    const aDur = Number.isFinite(a?.curveForecastS) ? a.curveForecastS : a?.durationS;
    if (!a || a.past || a.closed || !Number.isFinite(aDur) || isVolatileForGolden(a, aDur)) continue;
    const aDelay = Math.max(0, Number(a.delayMin) || 0);
    const b = sorted[i + 1];
    const bDur = Number.isFinite(b?.curveForecastS) ? b.curveForecastS : b?.durationS;
    const bOk = Boolean(
      b && b.hour === a.hour + 1 && !b.past && !b.closed && Number.isFinite(bDur) && !isVolatileForGolden(b, bDur),
    );
    if (bOk) {
      const bDelay = Math.max(0, Number(b.delayMin) || 0);
      for (let k = 0; k < 4; k += 1) {
        const f = k / 4;
        pushIfEligible({
          t: a.hour + f,
          durationS: aDur + (bDur - aDur) * f,
          delayMin: aDelay + (bDelay - aDelay) * f,
        });
      }
    } else {
      pushIfEligible({ t: a.hour, durationS: aDur, delayMin: aDelay });
    }
  }
  return samples;
}

function extractGoldenBand(
  pool,
  scoreFn,
  tol,
  maxWidthH = 1.5,
  minWidthH = 0.75,
  tieFn = null,
  minSpanH = GOLDEN_MIN_WINDOW_SPAN_H,
) {
  if (pool.length === 0) return null;
  const scored = pool.map((s) => ({ ...s, cost: scoreFn(s) }));
  const best = scored.reduce((a, b) => {
    if (Math.abs(b.cost - a.cost) <= 1e-6 && tieFn) {
      return tieFn(b) < tieFn(a) ? b : a;
    }
    return b.cost < a.cost ? b : a;
  });
  const idx = scored.indexOf(best);
  let lo = idx;
  let hi = idx;
  while (lo > 0 && scored[lo - 1].t >= scored[lo].t - GOLDEN_STEP_H - 1e-6 && scored[lo - 1].cost <= best.cost + tol) {
    if (scored[hi].t - scored[lo - 1].t > maxWidthH + 1e-6) break;
    lo -= 1;
  }
  while (hi < scored.length - 1 && scored[hi + 1].t <= scored[hi].t + GOLDEN_STEP_H + 1e-6 && scored[hi + 1].cost <= best.cost + tol) {
    if (scored[hi + 1].t - scored[lo].t > maxWidthH + 1e-6) break;
    hi += 1;
  }
  let startHr = scored[lo].t;
  let endHr = scored[hi].t;
  const minT = pool[0].t;
  const maxT = pool[pool.length - 1].t;
  if (endHr - startHr < minWidthH) {
    const pad = (minWidthH - (endHr - startHr)) / 2;
    startHr = Math.max(minT, startHr - pad);
    endHr = Math.min(maxT, endHr + pad);
    if (endHr - startHr < minWidthH) {
      startHr = Math.max(minT, endHr - minWidthH);
      endHr = Math.min(maxT, startHr + minWidthH);
    }
  }
  startHr = Math.round(startHr * 4) / 4;
  endHr = Math.round(endHr * 4) / 4;
  if (endHr - startHr < minSpanH - 1e-6) return null;
  return { startHr, endHr, peakHr: best.t };
}

function findRushPeakPlateau(samples, delaySwing) {
  const peak = samples.reduce((a, b) => (b.delayMin > a.delayMin ? b : a));
  const nearTol = Math.max(0.5, Math.min(1.5, delaySwing * 0.08));
  const nearPeak = samples.filter((s) => s.delayMin >= peak.delayMin - nearTol);
  return {
    peakDelay: peak.delayMin,
    plateauStart: nearPeak[0].t,
    plateauEnd: nearPeak[nearPeak.length - 1].t,
  };
}

/**
 * Compute 0..2 "golden departure windows" balancing usable on-snow slope time
 * against sitting in peak congestion. Flat/clear days yield one window; rush-hump
 * or mid-day closure days yield an early window and a later post-rush window.
 */
export function computeGoldenWindows(
  hourly,
  {
    dir = 'wb',
    liftOpen = '08:30',
    liftClose = '16:00',
    hasEveningTown = false,
    parkToLiftMin = GOLDEN_DEFAULT_PARK_TO_LIFT_MIN,
    minDepartHr = null,
  } = {},
) {
  if (!Array.isArray(hourly) || hourly.length === 0) return [];
  const samples = sampleEligibleCurve(hourly, minDepartHr);
  if (samples.length < 2) return [];

  const minDelay = Math.min(...samples.map((s) => s.delayMin));
  if (minDelay >= GOLDEN_SEVERE_DELAY_MIN) return [];

  const openHr = parseLiftClockHour(liftOpen, 8.5);
  const closeHr = parseLiftClockHour(liftClose, 16.0);
  const p2lH = Math.max(0, Number.isFinite(Number(parkToLiftMin)) ? Number(parkToLiftMin) : GOLDEN_DEFAULT_PARK_TO_LIFT_MIN) / 60;
  const maxDelay = Math.max(...samples.map((s) => s.delayMin));
  const delaySwing = maxDelay - minDelay;
  const { peakDelay, plateauStart, plateauEnd } = findRushPeakPlateau(samples, delaySwing);

  const sorted = hourly.slice().sort((a, b) => a.hour - b.hour);
  const openHrs = sorted.filter((h) => !h.past && !h.closed).map((h) => h.hour);
  const hasClosureGap =
    openHrs.length >= 2 &&
    sorted.some((h) => !h.past && h.closed && h.hour > openHrs[0] && h.hour < openHrs[openHrs.length - 1]);

  if (isToMountain(dir)) {
    const viable = samples
      .map((s) => {
        const arrH = s.t + s.durationS / 3600;
        const onLiftH = arrH + p2lH;
        const onSnowH = Math.max(openHr, onLiftH);
        const slopeH = Math.max(0, closeHr - onSnowH);
        const earlyWaitH = Math.max(0, (openHr - GOLDEN_EARLY_GRACE_H) - onLiftH);
        const lateMissH = Math.max(0, onLiftH - (openHr + GOLDEN_LATE_GRACE_H));
        return { ...s, onLiftH, slopeH, earlyWaitH, lateMissH };
      })
      .filter((s) => s.slopeH >= GOLDEN_MIN_WB_SLOPE_H && s.delayMin < GOLDEN_SEVERE_DELAY_MIN);
    if (viable.length < 2) return [];

    const earlyCost = (s) => 3.0 * s.delayMin + GOLDEN_EARLY_COST_PER_H * s.earlyWaitH + GOLDEN_LATE_COST_PER_H * s.lateMissH;
    const wbTie = (s) => Math.abs(s.onLiftH - openHr);
    const hasRushHump = peakDelay >= GOLDEN_WB_RUSH_PEAK_MIN && delaySwing >= GOLDEN_WB_RUSH_SWING_MIN;

    const minBandSpan = Number.isFinite(minDepartHr) ? GOLDEN_STEP_H : GOLDEN_MIN_WINDOW_SPAN_H;
    if (!hasRushHump && !hasClosureGap) {
      const single = extractGoldenBand(viable, earlyCost, 12, 1.25, 0.75, wbTie, minBandSpan);
      return single ? [{ kind: 'golden', label: 'Golden', ...single }] : [];
    }

    if (hasClosureGap) {
      const islands = [];
      let cur = [];
      for (const s of viable) {
        if (cur.length > 0 && s.t - cur[cur.length - 1].t > GOLDEN_STEP_H + 1e-6) {
          islands.push(cur);
          cur = [];
        }
        cur.push(s);
      }
      if (cur.length > 0) islands.push(cur);
      const out = [];
      for (let i = 0; i < islands.length && out.length < 2; i += 1) {
        const fn = i === 0 ? earlyCost : (s) => 3.0 * s.delayMin + 24 * Math.max(0, 4.5 - s.slopeH);
        const band = extractGoldenBand(islands[i], fn, 12, 1.25, 0.75, i === 0 ? wbTie : null);
        if (band) out.push(band);
      }
      if (out.length === 1) return [{ kind: 'golden', label: 'Golden', ...out[0] }];
      if (out.length === 2) {
        return [
          { kind: 'early', label: 'Early', ...out[0] },
          { kind: 'late', label: 'Later', ...out[1] },
        ];
      }
      return [];
    }

    const prePlateau = viable.filter((s) => s.t <= plateauStart - 0.5);
    const earlyPool =
      prePlateau.length >= 3 && Math.min(...prePlateau.map((s) => s.delayMin)) <= peakDelay - 3
        ? prePlateau
        : viable;
    const earlyWin = extractGoldenBand(earlyPool, earlyCost, 12, 1.25, 0.75, wbTie);

    const postPlateau = viable.filter(
      (s) => s.t >= plateauEnd + 0.5 && s.delayMin <= peakDelay - 4 && s.delayMin <= Math.max(22, peakDelay * 0.8),
    );
    let lateWin = null;
    if (postPlateau.length >= 3) {
      const bestPostDelay = Math.min(...postPlateau.map((s) => s.delayMin));
      if (peakDelay - bestPostDelay >= GOLDEN_WB_POST_RELIEF_MIN) {
        const lateCost = (s) => 3.5 * s.delayMin + 22 * Math.max(0, 4.25 - s.slopeH) + 6 * (s.t - plateauEnd);
        const cand = extractGoldenBand(postPlateau, lateCost, 10, 1.25, 0.75);
        if (cand && (!earlyWin || cand.startHr - earlyWin.endHr >= GOLDEN_MIN_SPLIT_GAP_H)) {
          lateWin = cand;
        }
      }
    }

    const out = [];
    if (earlyWin) out.push({ kind: lateWin ? 'early' : 'golden', label: lateWin ? 'Early' : 'Golden', ...earlyWin });
    if (lateWin) out.push({ kind: 'late', label: 'Later', ...lateWin });
    return out;
  }

  // Eastbound (Going Home): anchor departure after last chair + lift-to-car transition
  const targetDepartH = closeHr + p2lH;
  const minBandSpan = Number.isFinite(minDepartHr) ? GOLDEN_STEP_H : GOLDEN_MIN_WINDOW_SPAN_H;
  const enriched = samples.map((s) => ({
    ...s,
    lostSlopeH: Math.max(0, (targetDepartH - GOLDEN_EB_EARLY_GRACE_H) - s.t),
    waitAfterH: Math.max(0, s.t - (targetDepartH + GOLDEN_EB_LATE_GRACE_H)),
  }));
  const viable = enriched.filter((s) => s.delayMin < GOLDEN_SEVERE_DELAY_MIN);
  if (viable.length < 2) return [];

  const targetSample = enriched.reduce((a, b) => (Math.abs(b.t - targetDepartH) < Math.abs(a.t - targetDepartH) ? b : a));
  const hasEbExodus = peakDelay >= GOLDEN_EB_EXODUS_PEAK_MIN && delaySwing >= GOLDEN_EB_EXODUS_SWING_MIN;
  const baseEbCost = (s) => 2.5 * s.delayMin + 34 * s.lostSlopeH + 34 * s.waitAfterH;
  const ebTie = (s) => Math.abs(s.t - targetDepartH);

  if (!hasEbExodus) {
    const single = extractGoldenBand(viable, baseEbCost, 12, 1.5, 0.75, ebTie, minBandSpan);
    return single ? [{ kind: 'golden', label: 'Golden', ...single }] : [];
  }

  const out = [];
  const preEb = viable.filter(
    (s) =>
      s.t >= Math.max(12.5, closeHr - 3.0) &&
      s.t <= plateauStart - 0.75 &&
      peakDelay - s.delayMin >= GOLDEN_EB_MIN_SAVINGS_MIN &&
      s.delayMin <= GOLDEN_EB_MAX_WINDOW_DELAY_MIN,
  );
  if (preEb.length >= 3) {
    const earlyEb = extractGoldenBand(preEb, (s) => 3.0 * s.delayMin + 24 * s.lostSlopeH, 10, 1.25, 0.75);
    if (earlyEb) out.push({ kind: 'early', label: 'Early', ...earlyEb });
  }

  const postEb = viable.filter(
    (s) =>
      s.t >= Math.max(targetDepartH, plateauEnd + 0.75) &&
      targetSample.delayMin - s.delayMin >= GOLDEN_EB_MIN_SAVINGS_MIN &&
      s.delayMin <= GOLDEN_EB_MAX_WINDOW_DELAY_MIN,
  );
  if (postEb.length >= 3 && (hasEveningTown || postEb.some((s) => s.t <= targetDepartH + 0.5))) {
    const lateEb = extractGoldenBand(postEb, (s) => 3.0 * s.delayMin + 16 * s.waitAfterH, 10, 1.25, 0.75);
    if (lateEb && (out.length === 0 || lateEb.startHr - out[0].endHr >= GOLDEN_MIN_SPLIT_GAP_H)) {
      out.push({ kind: 'late', label: 'Later', ...lateEb });
    }
  }

  if (out.length === 0) {
    const single = extractGoldenBand(viable, baseEbCost, 12, 1.5, 0.75, ebTie, minBandSpan);
    return single ? [{ kind: 'golden', label: 'Golden', ...single }] : [];
  }
  if (out.length === 1) {
    out[0].kind = 'golden';
    out[0].label = 'Golden';
  }
  return out;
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
    const baseOpen = eligibleOpen.length > 0 ? eligibleOpen : openUpcoming;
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

export function ebCost(entry, closeHr, parkToLiftH = GOLDEN_DEFAULT_PARK_TO_LIFT_MIN / 60) {
  const targetDepartHr = closeHr + Math.max(0, parkToLiftH);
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
  { dir, liftOpen, liftClose, hasEveningTown, isToday, parkToLiftMin = GOLDEN_DEFAULT_PARK_TO_LIFT_MIN },
) {
  const openHr = parseLiftClockHour(liftOpen, 8.5);
  const closeHr = parseLiftClockHour(liftClose, 16.0);
  const p2lH = Math.max(0, Number.isFinite(Number(parkToLiftMin)) ? Number(parkToLiftMin) : GOLDEN_DEFAULT_PARK_TO_LIFT_MIN) / 60;
  const upcoming = isToday ? hourly.filter((e) => !e.past) : hourly.slice();

  if (isToMountain(dir)) {
    const viable = upcoming.filter((e) => e.hour + e.durationS / 3600 <= closeHr - 2.0);
    if (viable.length === 0) return { best: null, pastWindow: isToday, options: [] };
    const openPool = viable.filter((e) => !e.closed);
    const pool = openPool.length > 0 ? openPool : viable;
    const best = pool.reduce((a, b) => {
      const ca = wbCost(a, openHr, p2lH);
      const cb = wbCost(b, openHr, p2lH);
      if (Math.abs(cb - ca) <= 1e-6) {
        const da = Math.abs((a.hour + a.durationS / 3600 + p2lH) - openHr);
        const db = Math.abs((b.hour + b.durationS / 3600 + p2lH) - openHr);
        if (Math.abs(db - da) <= 1e-6) return b.hour > a.hour ? b : a;
        return db < da ? b : a;
      }
      return cb < ca ? b : a;
    });

    const options = [];
    const fcPool = pool.filter((e) => e.hour + e.durationS / 3600 + p2lH <= openHr + 0.25);
    const fc = fcPool.length > 0
      ? fcPool.reduce((a, b) => {
          const ca = wbCost(a, openHr, p2lH);
          const cb = wbCost(b, openHr, p2lH);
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

  let primary = upcoming.filter((e) => e.hour >= 13 && e.hour <= 17);
  if (primary.length === 0 && isToday && hasEveningTown) {
    primary = upcoming.filter((e) => e.hour === 18 || e.hour === 19);
  }
  if (primary.length === 0) return { best: null, pastWindow: isToday, options: [] };

  const openPrimary = primary.filter((e) => !e.closed);
  const pool = openPrimary.length > 0 ? openPrimary : primary;
  const targetDepartHr = closeHr + p2lH;
  const best = pool.reduce((a, b) => {
    const ca = ebCost(a, closeHr, p2lH);
    const cb = ebCost(b, closeHr, p2lH);
    if (Math.abs(cb - ca) <= 1e-6) {
      return Math.abs(b.hour - targetDepartHr) < Math.abs(a.hour - targetDepartHr) ? b : a;
    }
    return cb < ca ? b : a;
  });

  const options = [];
  const closeSlotHr = Math.min(17, Math.max(15, Math.round(targetDepartHr)));
  const afterClose = pool.find((e) => e.hour === closeSlotHr) || null;
  if (afterClose) options.push(makeOption('after_last_chair', afterClose));

  const early = pool.filter((e) => e.hour === 13 || e.hour === 14);
  if (early.length > 0) {
    const beat = early.reduce((a, b) => (b.durationS < a.durationS ? b : a));
    if (!afterClose || afterClose.durationS - beat.durationS >= 900) {
      options.push(makeOption('beat_the_rush', beat));
    }
  }
  if (hasEveningTown && afterClose) {
    const apresPool = upcoming.filter((e) => (e.hour === 18 || e.hour === 19) && !e.closed);
    if (apresPool.length > 0) {
      const apres = apresPool.reduce((a, b) => (b.durationS < a.durationS ? b : a));
      if (afterClose.durationS - apres.durationS >= 1200) {
        options.push(makeOption('apres_dinner_wait', apres, { savesMin: Math.round((afterClose.durationS - apres.durationS) / 60) }));
      }
    }
  }
  return { best, pastWindow: false, options };
}

export function solveArriveBy(hourly, { arriveByHour, confidenceLevel = 'typical' } = {}) {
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
