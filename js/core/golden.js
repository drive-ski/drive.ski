/**
 * drive.ski - Golden Window Engine, Resort Access Timing & B3 Hero Journey
 *
 * Pure, deterministic departure-window and access-time calculations shared by
 * the PWA view model, wave SVG renderer, and hosted/local MCP tools.
 */

import { isToMountain } from './region.js';

export const GOLDEN_DEFAULT_PARK_TO_LIFT_MIN = 30;

const GOLDEN_STEP_H = 0.25;
const GOLDEN_MIN_PARK_TO_LIFT_MIN = 5;
const GOLDEN_DAY_AREA_PARK_TO_LIFT_MIN = 18;
const GOLDEN_DAY_AREA_WKND_PARK_TO_LIFT_MIN = 25;
const GOLDEN_DEST_WKND_PARK_TO_LIFT_MIN = 38;
const GOLDEN_EARLY_CAP_NORMAL_MIN = 30;
const GOLDEN_EARLY_CAP_PEAK_MIN = 35;
const GOLDEN_WB_PRE_RUSH_SHIFT_H = 0.75;
const GOLDEN_WB_MAX_WINDOW_DELAY_MIN = 20;
const GOLDEN_WB_DELAY_TOL_MIN = 5;
const GOLDEN_WB_PEAK_TIE_DELAY_MIN = 2;
const GOLDEN_WB_POST_MAX_DELAY_MIN = 12;
const GOLDEN_WB_POST_RELIEF_MIN = 8;
const GOLDEN_WB_POST_MAX_SPAN_H = 1.0;
const GOLDEN_MIN_WB_SLOPE_H = 2.75;
const GOLDEN_SEVERE_DELAY_MIN = 33;
const GOLDEN_MAX_UP_BOUND_MIN = 45;
const GOLDEN_WB_RUSH_PEAK_MIN = 15;
const GOLDEN_WB_RUSH_SWING_MIN = 8;
const GOLDEN_EB_EXODUS_PEAK_MIN = 20;
const GOLDEN_EB_MIN_SAVINGS_MIN = 15;
const GOLDEN_EB_MAX_WINDOW_DELAY_MIN = 18;
const GOLDEN_MIN_SPLIT_GAP_H = 0.75;

export function formatDecimalClock(hourFloat) {
  if (!Number.isFinite(hourFloat)) return null;
  const totalMin = ((Math.round(hourFloat * 60) % 1440) + 1440) % 1440;
  const h24 = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(min).padStart(2, '0')} ${ampm}`;
}

export function parseLiftClockHour(clockStr, fallback) {
  if (typeof clockStr !== 'string') return fallback;
  const parts = clockStr.split(':').map(Number);
  if (parts.length < 2 || !Number.isFinite(parts[0]) || !Number.isFinite(parts[1])) return fallback;
  return parts[0] + parts[1] / 60;
}

export function resolveUpBoundMin(pt, baseS) {
  if (!pt) return 0;
  if (Number.isFinite(pt.upBoundMin)) return pt.upBoundMin;
  return Number.isFinite(pt.hiS) && Number.isFinite(baseS) ? Math.max(0, Math.round((pt.hiS - baseS) / 60)) : 0;
}

export function resolveDemandTier({
  dayKind = 'weekday',
  isHoliday = false,
  hourly = null,
  activeAlerts = null,
} = {}) {
  const dk = String(dayKind || '').trim().toLowerCase();
  const isWknd = dk === 'weekend';
  const upcoming = Array.isArray(hourly) ? hourly.filter((h) => h && !h.past && !h.closed) : [];
  const maxDelay = upcoming.length > 0 ? Math.max(...upcoming.map((h) => Math.max(0, Number(h.delayMin) || 0))) : 0;
  const hasSnowStorm = Array.isArray(activeAlerts) && activeAlerts.some((a) => /winter storm|blizzard|heavy snow/i.test(String(a?.event || '')));
  const hasHeavySnowSlot = upcoming.some((h) => Number(h.snowMmH) >= 2.0);
  if (isHoliday || (isWknd && (maxDelay >= 25 || hasSnowStorm || hasHeavySnowSlot)) || maxDelay >= 30) {
    return 'high_demand_peak';
  }
  if (isWknd || maxDelay >= 15 || hasSnowStorm || hasHeavySnowSlot) {
    return 'normal_weekend';
  }
  return 'quiet_weekday';
}

export function resolveEffectiveLiftTiming({
  liftOpen = '08:30',
  liftOpenWeekend = null,
  parkToLiftMin = null,
  parkToLiftWeekendMin = null,
  accessProfile = null,
  resortType = 'destination_town',
  dayKind = 'weekday',
  isHoliday = false,
  hourly = null,
  activeAlerts = null,
  closedPortals = null,
} = {}) {
  const isWknd = String(dayKind || '').trim().toLowerCase() === 'weekend' || Boolean(isHoliday);
  const isDayArea = String(resortType || '') === 'day_area';
  const demandTier = resolveDemandTier({ dayKind, isHoliday, hourly, activeAlerts });
  const effLiftOpen = (isWknd && liftOpenWeekend) ? liftOpenWeekend : (liftOpen || (isWknd ? '08:30' : '09:00'));

  const ap = accessProfile && typeof accessProfile === 'object' ? accessProfile : null;
  let baseP2l = null;
  let liftToCarMin = null;
  let lotCutoffLocal = null;
  let reservationNote = '';
  const activePortals = [];
  let portalDeltaMin = 0;

  if (ap) {
    const qMin = Number(ap.quiet_weekday_min);
    const wMin = Number(ap.normal_weekend_min);
    const pMin = Number(ap.high_demand_min);
    if (demandTier === 'high_demand_peak' && Number.isFinite(pMin)) baseP2l = pMin;
    else if (demandTier === 'normal_weekend' && Number.isFinite(wMin)) baseP2l = wMin;
    else if (Number.isFinite(qMin)) baseP2l = qMin;

    const l2cWk = Number(ap.lift_to_car_wkdy_min);
    const l2cPk = Number(ap.lift_to_car_peak_min);
    if (demandTier === 'quiet_weekday' && Number.isFinite(l2cWk)) liftToCarMin = l2cWk;
    else if (Number.isFinite(l2cPk)) liftToCarMin = l2cPk;
    else if (Number.isFinite(l2cWk)) liftToCarMin = l2cWk;

    if (demandTier === 'high_demand_peak') {
      lotCutoffLocal = ap.lot_cutoff_peak_local || ap.lot_cutoff_weekend_local || null;
    } else if (demandTier === 'normal_weekend') {
      lotCutoffLocal = ap.lot_cutoff_weekend_local || null;
    }
    reservationNote = String(ap.parking_reservation_window || '').trim();

    const closedSet = new Set(
      (Array.isArray(closedPortals) ? closedPortals : (closedPortals instanceof Set ? [...closedPortals] : []))
        .map((s) => String(s || '').trim().toLowerCase())
        .filter(Boolean),
    );
    const portals = Array.isArray(ap.portals) ? ap.portals : [];
    for (const p of portals) {
      const pid = String(p?.id || '').trim().toLowerCase();
      if (!pid) continue;
      if (closedSet.has(pid)) {
        portalDeltaMin += Math.max(0, Number(p.access_delta_when_closed_min) || 0);
      } else {
        activePortals.push(pid);
      }
    }
  }

  const fallbackP2l = isDayArea
    ? (isWknd ? GOLDEN_DAY_AREA_WKND_PARK_TO_LIFT_MIN : GOLDEN_DAY_AREA_PARK_TO_LIFT_MIN)
    : (isWknd ? GOLDEN_DEST_WKND_PARK_TO_LIFT_MIN : GOLDEN_DEFAULT_PARK_TO_LIFT_MIN);
  const rawP2l = baseP2l !== null
    ? baseP2l + portalDeltaMin
    : (isWknd && Number.isFinite(Number(parkToLiftWeekendMin)) && parkToLiftWeekendMin !== null
        ? Number(parkToLiftWeekendMin)
        : (Number.isFinite(Number(parkToLiftMin)) && parkToLiftMin !== null ? Number(parkToLiftMin) : fallbackP2l));
  const resolvedP2l = Math.max(GOLDEN_MIN_PARK_TO_LIFT_MIN, Math.round(rawP2l));
  const resolvedL2c = Math.max(
    GOLDEN_MIN_PARK_TO_LIFT_MIN,
    Math.round(liftToCarMin !== null ? liftToCarMin : resolvedP2l),
  );
  return {
    liftOpen: effLiftOpen,
    parkToLiftMin: resolvedP2l,
    liftToCarMin: resolvedL2c,
    demandTier,
    lotCutoffLocal,
    reservationNote,
    activePortals,
    isWeekend: isWknd,
  };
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

export function formatWindowRangeLabel(startHr, endHr, { closing = false } = {}) {
  if (!Number.isFinite(startHr) || !Number.isFinite(endHr)) return '';
  const fmtPart = (hr, withMeridiem = true) => {
    const totalMin = ((Math.round(hr * 60) % 1440) + 1440) % 1440;
    const h24 = Math.floor(totalMin / 60);
    const min = totalMin % 60;
    const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
    const suffix = withMeridiem ? (h24 >= 12 ? 'p' : 'a') : '';
    return `${h12}:${String(min).padStart(2, '0')}${suffix}`;
  };
  if (Math.abs(endHr - startHr) < 1e-6) {
    return closing ? `By ${fmtPart(endHr, true)}` : fmtPart(startHr, true);
  }
  const sAmPm = Math.floor((((Math.round(startHr * 60) % 1440) + 1440) % 1440) / 60) >= 12;
  const eAmPm = Math.floor((((Math.round(endHr * 60) % 1440) + 1440) % 1440) / 60) >= 12;
  return `${fmtPart(startHr, sAmPm !== eAmPm)}-${fmtPart(endHr, true)}`;
}

function splitContiguousRuns(list) {
  const runs = [];
  let cur = [];
  for (const s of list) {
    if (cur.length > 0 && s.t - cur[cur.length - 1].t > GOLDEN_STEP_H + 1e-6) {
      runs.push(cur);
      cur = [];
    }
    cur.push(s);
  }
  if (cur.length > 0) runs.push(cur);
  return runs;
}

function buildContiguousBand(pool, peakPicker, { maxWidthH = 1.25, delayTolMin = GOLDEN_WB_DELAY_TOL_MIN } = {}) {
  if (!Array.isArray(pool) || pool.length === 0) return null;
  const minDelay = Math.min(...pool.map((s) => s.delayMin));
  const clean = pool.filter((s) => s.delayMin <= minDelay + delayTolMin);
  if (clean.length === 0) return null;
  const runs = splitContiguousRuns(clean);
  const peak = peakPicker(clean, minDelay);
  if (!peak) return null;
  const run = runs.find((r) => r.includes(peak)) || [peak];
  let lo = run.indexOf(peak);
  let hi = lo;
  // Expand symmetrically around peak strictly within already-qualified run; zero cosmetic padding.
  while (lo > 0 || hi < run.length - 1) {
    const canLo = lo > 0 && run[hi].t - run[lo - 1].t <= maxWidthH + 1e-6;
    const canHi = hi < run.length - 1 && run[hi + 1].t - run[lo].t <= maxWidthH + 1e-6;
    if (!canLo && !canHi) break;
    if (canLo && canHi) {
      if (run[lo - 1].delayMin <= run[hi + 1].delayMin) lo -= 1;
      else hi += 1;
    } else if (canLo) {
      lo -= 1;
    } else {
      hi += 1;
    }
  }
  return {
    startHr: Math.round(run[lo].t * 4) / 4,
    endHr: Math.round(run[hi].t * 4) / 4,
    peakHr: Math.round(peak.t * 4) / 4,
    peakSample: peak,
  };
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
 * Compute 0..2 human-centric "golden departure windows" using hard arrival,
 * parking-cutoff, and traffic-clearance gates with zero cosmetic padding.
 *
 * - Going Up (WB): Primary morning window lands at lift <= liftOpen and
 *   <= 30m early (<= 35m peak/powder; shifted onto pre-rush/pre-closure plateau
 *   when beating a >=15m rush wall or mid-morning closure), respecting
 *   lotCutoffLocal. Vanishes once passed on flat days. On disrupted/rush-hump
 *   or accident/closure mornings, also surfaces a post-rush afternoon-skiing
 *   window (>= 2.75h on snow).
 * - Going Home (EB): Clear/mild days yield one window at liftClose + liftToCar
 *   (vanishing once passed). Busy exodus days surface both Early beat-the-rush
 *   (<= 2:00p, strictly pre-ramp) and Evening clear (town resorts or quick clear).
 */
export function computeGoldenWindows(
  hourly,
  {
    dir = 'wb',
    liftOpen = '08:30',
    liftClose = '16:00',
    hasEveningTown = false,
    parkToLiftMin = GOLDEN_DEFAULT_PARK_TO_LIFT_MIN,
    liftToCarMin = null,
    demandTier = 'quiet_weekday',
    lotCutoffLocal = null,
    opsContext = null,
    minDepartHr = null,
  } = {},
) {
  if (!Array.isArray(hourly) || hourly.length === 0) return [];
  const samples = sampleEligibleCurve(hourly, minDepartHr);
  if (samples.length === 0) return [];

  const minDelay = Math.min(...samples.map((s) => s.delayMin));
  if (minDelay >= GOLDEN_SEVERE_DELAY_MIN) return [];

  const fullSamples = Number.isFinite(minDepartHr) ? sampleEligibleCurve(hourly, null) : samples;
  const refSamples = fullSamples.length > 0 ? fullSamples : samples;
  const refMinDelay = Math.min(...refSamples.map((s) => s.delayMin));
  const refMaxDelay = Math.max(...refSamples.map((s) => s.delayMin));
  const delaySwing = refMaxDelay - refMinDelay;
  const { peakDelay, plateauStart, plateauEnd } = findRushPeakPlateau(refSamples, delaySwing);

  const openHr = parseLiftClockHour(liftOpen, 8.5);
  const closeHr = parseLiftClockHour(liftClose, 16.0);
  const p2lMin = Math.max(0, Number.isFinite(Number(parkToLiftMin)) ? Number(parkToLiftMin) : GOLDEN_DEFAULT_PARK_TO_LIFT_MIN);
  const p2lH = p2lMin / 60;
  const l2cMin = Math.max(0, Number.isFinite(Number(liftToCarMin)) && liftToCarMin !== null ? Number(liftToCarMin) : p2lMin);
  const l2cH = l2cMin / 60;
  const lotCutoffH = lotCutoffLocal ? parseLiftClockHour(lotCutoffLocal, null) : null;

  const sorted = hourly.slice().sort((a, b) => a.hour - b.hour);
  const openHrs = sorted.filter((h) => !h.past && !h.closed).map((h) => h.hour);
  const closedHrs = sorted.filter((h) => !h.past && h.closed).map((h) => h.hour);
  const midClosedHrs = openHrs.length >= 2
    ? closedHrs.filter((ch) => ch > openHrs[0] && ch < openHrs[openHrs.length - 1])
    : [];
  const hasClosureGap = midClosedHrs.length > 0;
  const firstClosureGapHr = hasClosureGap ? Math.min(...midClosedHrs) : Infinity;
  const hasEarlyClosure =
    openHrs.length >= 1 &&
    closedHrs.some((ch) => ch < openHrs[openHrs.length - 1] && ch <= 10);

  if (isToMountain(dir)) {
    const enrich = (arr) =>
      arr
        .map((s) => {
          const arrLotH = s.t + s.durationS / 3600;
          const lot = opsContext
            ? resolveLotForArrival(opsContext, arrLotH, { demandTier, fallbackAccessMin: p2lMin })
            : null;
          const effP2lH = (lot ? lot.effectiveAccessMin : p2lMin) / 60;
          const atLiftH = arrLotH + effP2lH;
          const onSnowH = Math.max(openHr, atLiftH);
          const slopeH = Math.max(0, closeHr - onSnowH);
          return { ...s, arrLotH, atLiftH, slopeH };
        })
        .filter((s) => s.slopeH >= GOLDEN_MIN_WB_SLOPE_H && s.delayMin < GOLDEN_SEVERE_DELAY_MIN);

    const viable = enrich(samples);
    if (viable.length === 0) return [];

    const naturalLotCeil = openHr - p2lH;
    const targetLotH = Number.isFinite(lotCutoffH) ? Math.min(naturalLotCeil, lotCutoffH) : naturalLotCeil;
    const earlyCapH = (demandTier === 'high_demand_peak' ? GOLDEN_EARLY_CAP_PEAK_MIN : GOLDEN_EARLY_CAP_NORMAL_MIN) / 60;
    const hasRushHump = peakDelay >= GOLDEN_WB_RUSH_PEAK_MIN && delaySwing >= GOLDEN_WB_RUSH_SWING_MIN;

    // 1. Primary Morning First-Chair Window (hard ceiling: atLift <= liftOpen AND arrLot <= targetLotH)
    const selectMorningPool = (pool) => {
      const belowCeil = pool.filter(
        (s) => s.arrLotH <= targetLotH + 1e-6 && s.atLiftH <= openHr + 1e-6 && s.delayMin < GOLDEN_WB_MAX_WINDOW_DELAY_MIN,
      );
      if (belowCeil.length === 0) return [];
      const latestDepartH = belowCeil[belowCeil.length - 1].t;
      const tightPool = belowCeil.filter((s) => s.t >= latestDepartH - earlyCapH - 1e-6);
      const minBelowDelay = Math.min(...belowCeil.map((s) => s.delayMin));
      const tightMinDelay = tightPool.length > 0 ? Math.min(...tightPool.map((s) => s.delayMin)) : Infinity;

      // Only shift earlier than <=30m early cap when a real rush hump or mid-morning closure hits the tight window
      if ((hasRushHump || hasClosureGap) && (tightPool.length === 0 || tightMinDelay >= minBelowDelay + 6)) {
        const preCutoff = hasClosureGap
          ? Math.min(hasRushHump ? plateauStart - 0.5 : Infinity, firstClosureGapHr - 1.0)
          : plateauStart - 0.5;
        const preRush = belowCeil.filter(
          (s) => s.t <= preCutoff + 1e-6 && s.arrLotH >= targetLotH - GOLDEN_WB_PRE_RUSH_SHIFT_H - 1e-6,
        );
        if (preRush.length > 0) return preRush;
      }
      if (tightPool.length > 0) return tightPool;
      // Fallback strictly for long drives where even the earliest slot exceeds tightPool floor but still beats liftOpen
      return belowCeil.filter((s) => s.arrLotH >= targetLotH - earlyCapH - 0.25 - 1e-6);
    };

    const morningPool = selectMorningPool(viable);
    const earlyBand = buildContiguousBand(
      morningPool,
      (clean, minD) => {
        const bestDelayPool = clean.filter((s) => s.delayMin <= minD + GOLDEN_WB_PEAK_TIE_DELAY_MIN);
        return bestDelayPool[bestDelayPool.length - 1];
      },
      { maxWidthH: 1.0, delayTolMin: GOLDEN_WB_DELAY_TOL_MIN },
    );

    const earlyClippedToClosing = Boolean(
      earlyBand &&
      Number.isFinite(minDepartHr) &&
      earlyBand.startHr === earlyBand.endHr &&
      earlyBand.startHr <= minDepartHr + 1e-6,
    );

    // 2. Secondary Post-Rush / Post-Accident / Post-Closure Afternoon-Ski Window
    let lateBand = null;
    const morningDisrupted =
      hasRushHump ||
      hasClosureGap ||
      hasEarlyClosure ||
      (earlyBand === null && peakDelay >= GOLDEN_WB_RUSH_PEAK_MIN && delaySwing >= GOLDEN_WB_RUSH_SWING_MIN);

    if (morningDisrupted) {
      const closedBeforeNoon = closedHrs.filter((ch) => ch <= 11);
      const lastClosedBeforeOpen = closedBeforeNoon.length > 0 ? Math.max(...closedBeforeNoon) : -Infinity;
      const postPool = viable.filter((s) => {
        if (earlyBand && s.t < earlyBand.endHr + GOLDEN_MIN_SPLIT_GAP_H - 1e-6) return false;
        if (hasClosureGap || hasEarlyClosure) {
          if (s.t < lastClosedBeforeOpen + 1.0 - 1e-6) return false;
          return s.delayMin <= GOLDEN_WB_POST_MAX_DELAY_MIN;
        }
        return (
          s.t >= plateauEnd + 0.5 - 1e-6 &&
          s.delayMin <= GOLDEN_WB_POST_MAX_DELAY_MIN &&
          peakDelay - s.delayMin >= GOLDEN_WB_POST_RELIEF_MIN
        );
      });
      if (postPool.length > 0) {
        lateBand = buildContiguousBand(
          postPool,
          (clean, minD) => {
            const bestDelayPool = clean.filter((s) => s.delayMin <= minD + GOLDEN_WB_PEAK_TIE_DELAY_MIN);
            return bestDelayPool[0];
          },
          { maxWidthH: GOLDEN_WB_POST_MAX_SPAN_H, delayTolMin: 4 },
        );
      }
    }

    const out = [];
    if (earlyBand) {
      const kind = lateBand ? 'early' : 'golden';
      const status = earlyClippedToClosing ? 'closing' : 'active';
      out.push({
        kind,
        label: 'Golden',
        windowLabel: formatWindowRangeLabel(earlyBand.startHr, earlyBand.endHr, { closing: earlyClippedToClosing }),
        startHr: earlyBand.startHr,
        endHr: earlyBand.endHr,
        peakHr: earlyBand.peakHr,
        arrivesLotHr: earlyBand.peakSample.arrLotH,
        atLiftHr: earlyBand.peakSample.atLiftH,
        demandTier,
        accessMin: Math.round(p2lMin),
        status,
      });
    }
    if (lateBand) {
      const kind = earlyBand ? 'late' : 'golden';
      out.push({
        kind,
        label: 'Golden',
        windowLabel: formatWindowRangeLabel(lateBand.startHr, lateBand.endHr),
        startHr: lateBand.startHr,
        endHr: lateBand.endHr,
        peakHr: lateBand.peakHr,
        arrivesLotHr: lateBand.peakSample.arrLotH,
        atLiftHr: lateBand.peakSample.atLiftH,
        demandTier,
        accessMin: Math.round(p2lMin),
        status: 'active',
      });
    }
    return out;
  }

  // Eastbound (Going Home): Mild vs Heavy Exodus split
  const targetExitH = closeHr + l2cH;
  const viable = samples.filter((s) => s.delayMin < GOLDEN_SEVERE_DELAY_MIN);
  if (viable.length === 0) return [];
  const closeSample = refSamples.reduce((a, b) => (Math.abs(b.t - targetExitH) < Math.abs(a.t - targetExitH) ? b : a));
  const closeDelay = closeSample.delayMin;
  const maxSavings = Math.max(0, peakDelay - refMinDelay);
  const closeSavings = Math.max(0, closeDelay - refMinDelay);

  const isHeavyExodus = peakDelay >= GOLDEN_EB_EXODUS_PEAK_MIN && Math.max(maxSavings, closeSavings) >= GOLDEN_EB_MIN_SAVINGS_MIN;

  const formatEbWin = (band, kind, closing = false) => ({
    kind,
    label: 'Golden',
    windowLabel: formatWindowRangeLabel(band.startHr, band.endHr, { closing }),
    startHr: band.startHr,
    endHr: band.endHr,
    peakHr: band.peakHr,
    arrivesLotHr: band.peakSample.t + band.peakSample.durationS / 3600,
    atLiftHr: null,
    demandTier,
    accessMin: Math.round(l2cMin),
    status: closing ? 'closing' : 'active',
  });

  if (!isHeavyExodus) {
    const mildPool = viable.filter(
      (s) =>
        s.t >= targetExitH - 0.25 - 1e-6 &&
        s.t <= targetExitH + 0.5 + 1e-6 &&
        s.delayMin < GOLDEN_EB_MAX_WINDOW_DELAY_MIN,
    );
    const band = buildContiguousBand(
      mildPool,
      (clean) =>
        clean.reduce((a, b) => {
          const da = Math.abs(a.t - targetExitH);
          const db = Math.abs(b.t - targetExitH);
          if (Math.abs(db - da) <= 1e-6) return b.t >= targetExitH ? b : a;
          return db < da ? b : a;
        }),
      { maxWidthH: 0.75, delayTolMin: 5 },
    );
    if (!band) return [];
    const closing = Boolean(
      Number.isFinite(minDepartHr) &&
      band.startHr === band.endHr &&
      band.startHr <= minDepartHr + 1e-6,
    );
    return [formatEbWin(band, 'golden', closing)];
  }

  // Heavy Exodus Day: surface BOTH Early Beat-the-Rush (1:00-2:00p pre-ramp) AND Evening Clear (6:00-7:00p)
  const out = [];
  const earlyPool = viable.filter(
    (s) =>
      s.t >= Math.max(12.5, closeHr - 3.5) - 1e-6 &&
      s.t <= Math.min(14.0, plateauStart - 0.5) + 1e-6 &&
      peakDelay - s.delayMin >= GOLDEN_EB_MIN_SAVINGS_MIN &&
      s.delayMin <= GOLDEN_EB_MAX_WINDOW_DELAY_MIN,
  );
  if (earlyPool.length > 0) {
    const earlyBand = buildContiguousBand(
      earlyPool,
      (clean, minD) => {
        const bestPool = clean.filter((s) => s.delayMin <= minD + 2);
        return bestPool[bestPool.length - 1];
      },
      { maxWidthH: 1.0, delayTolMin: 4 },
    );
    if (earlyBand) {
      const earlyClosing = Boolean(
        Number.isFinite(minDepartHr) &&
        earlyBand.startHr === earlyBand.endHr &&
        earlyBand.startHr <= minDepartHr + 1e-6,
      );
      out.push(formatEbWin(earlyBand, 'early', earlyClosing));
    }
  }

  const postPool = viable.filter(
    (s) =>
      s.t >= Math.max(targetExitH, plateauEnd + 0.5) - 1e-6 &&
      Math.max(closeDelay, peakDelay) - s.delayMin >= GOLDEN_EB_MIN_SAVINGS_MIN &&
      s.delayMin <= GOLDEN_EB_MAX_WINDOW_DELAY_MIN,
  );
  const eveningViable = postPool.length > 0 && (hasEveningTown || postPool.some((s) => s.t <= targetExitH + 1.0));
  if (eveningViable) {
    const lateBand = buildContiguousBand(
      postPool,
      (clean, minD) => {
        const bestPool = clean.filter((s) => s.delayMin <= minD + 2);
        return bestPool[0];
      },
      { maxWidthH: 1.25, delayTolMin: 4 },
    );
    if (lateBand && (out.length === 0 || lateBand.startHr - out[0].endHr >= GOLDEN_MIN_SPLIT_GAP_H - 1e-6)) {
      out.push(formatEbWin(lateBand, 'late'));
    }
  }

  if (out.length === 1) out[0].kind = 'golden';
  return out;
}

export function resolveGoldenWindowStatus(vm) {
  const wins = Array.isArray(vm?.goldenWindows) ? vm.goldenWindows : [];
  if (wins.length > 0) {
    return wins.some((w) => w.status === 'closing') ? 'closing' : 'active';
  }
  if (vm?.pastWindow) return 'passed';
  const openUpcoming = Array.isArray(vm?.hourly) ? vm.hourly.filter((h) => h && !h.past && !h.closed) : [];
  if (openUpcoming.length === 0) return 'none';
  const minDelay = Math.min(...openUpcoming.map((h) => Math.max(0, Number(h.delayMin) || 0)));
  if (minDelay >= GOLDEN_SEVERE_DELAY_MIN) return 'none';
  if (Number.isFinite(vm?.minDepartHr)) {
    const unclipped = computeGoldenWindows(
      (vm.hourly || []).map((h) => ({ ...h, past: false })),
      {
        dir: vm.dir,
        liftOpen: vm.resort?.liftOpen,
        liftClose: vm.resort?.liftClose,
        hasEveningTown: Boolean(vm.resort?.hasEveningTown),
        parkToLiftMin: vm.resort?.parkToLiftMin,
        liftToCarMin: vm.resort?.liftToCarMin,
        demandTier: vm.resort?.demandTier,
        lotCutoffLocal: vm.resort?.lotCutoffLocal,
        opsContext: vm.resort?.opsContext || null,
        minDepartHr: null,
      },
    );
    if (unclipped.length > 0) return 'passed';
  }
  return 'none';
}

export function buildGoldenWindowSummary(vm, optPt = null) {
  const wins = Array.isArray(vm?.goldenWindows) ? vm.goldenWindows : [];
  const status = vm?.goldenWindowStatus || resolveGoldenWindowStatus(vm);
  const goingUp = isToMountain(vm?.dir);
  const accessMin = Number(vm?.resort?.parkToLiftMin) || 0;
  const openClock = vm?.resort?.liftOpen ? formatDecimalClock(parseLiftClockHour(vm.resort.liftOpen, 9)) : '';
  const closeClock = vm?.resort?.liftClose ? formatDecimalClock(parseLiftClockHour(vm.resort.liftClose, 16)) : '';

  if (wins.length > 0) {
    const spanText = wins.map((w) => w.windowLabel || formatWindowRangeLabel(w.startHr, w.endHr)).join(' or ');
    const w0 = wins[0];
    if (goingUp) {
      const lotTxt = Number.isFinite(w0.arrivesLotHr) ? formatDecimalClock(w0.arrivesLotHr) : null;
      const liftTxt = Number.isFinite(w0.atLiftHr) ? formatDecimalClock(w0.atLiftHr) : null;
      const winAccessMin = Number.isFinite(w0.arrivesLotHr) && Number.isFinite(w0.atLiftHr)
        ? Math.max(0, Math.round((w0.atLiftHr - w0.arrivesLotHr) * 60))
        : accessMin;
      const tail = lotTxt && liftTxt
        ? `: parked ~${lotTxt} (+${winAccessMin}m to lift -> ~${liftTxt}${openClock ? `, first chair ${openClock}` : ''})`
        : '';
      return wins.length > 1
        ? `Golden windows ${spanText}${tail}.`
        : `${status === 'closing' ? 'Golden window closing' : 'Golden window'} ${spanText}${tail}.`;
    }
    const homeTxt = Number.isFinite(w0.arrivesLotHr) ? formatDecimalClock(w0.arrivesLotHr) : null;
    return wins.length > 1
      ? `Golden return windows ${spanText} (avoiding peak exodus${homeTxt ? `; early/clear arrival ~${homeTxt}` : ''}).`
      : `${status === 'closing' ? 'Golden return closing' : 'Golden return'} ${spanText}${closeClock ? ` after ${closeClock} last chair` : ''}${homeTxt ? ` (home ~${homeTxt})` : ''}.`;
  }
  if (status === 'passed') {
    if (goingUp && optPt && Number.isFinite(optPt.durationS)) {
      const lotTxt = formatDecimalClock(optPt.hour + optPt.durationS / 3600);
      const liftTxt = formatDecimalClock(optPt.hour + optPt.durationS / 3600 + accessMin / 60);
      return `Morning golden window has passed${openClock ? ` for ${openClock} first chair` : ''}; leaving ${optPt.label} reaches lot ~${lotTxt} (lift ~${liftTxt}).`;
    }
    return `Today's golden window has passed.`;
  }
  return 'No golden window today due to heavy corridor delays or volatility.';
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

const MS_TO_MPH = 2.23693629;
const M_TO_INCHES = 39.3700787;
const VALID_WIND_HOLD_RISKS = new Set(['NONE', 'ELEVATED', 'HIGH']);

/**
 * Clamp external wind-hold risk strings strictly to the MCP/UI schema enum.
 */
export function normalizeWindHoldRisk(val) {
  const norm = String(val || 'NONE').trim().toUpperCase();
  return VALID_WIND_HOLD_RISKS.has(norm) ? norm : 'NONE';
}

function parseOptionalStageMin(stage) {
  if (!stage || stage.access_min === null || stage.access_min === undefined || stage.access_min === '') return null;
  const n = Number(stage.access_min);
  return Number.isFinite(n) ? Math.max(GOLDEN_MIN_PARK_TO_LIFT_MIN, Math.round(n)) : null;
}

/**
 * Resolve active lot stage for a given arrival hour (`arrLotHr`) using certified
 * geometry-grounded `ops_context.lot_cascade`. Single source of truth for effective
 * walk/shuttle minutes across Hero, Why callout, Mountain & Parking card, and MCP.
 */
export function resolveLotForArrival(opsContext, arrLotHr, { demandTier = 'quiet_weekday', fallbackAccessMin = null } = {}) {
  const stages = Array.isArray(opsContext?.lot_cascade) ? opsContext.lot_cascade : [];
  if (stages.length === 0) return null;
  const primary = stages[0];
  const overflow = stages.length > 1 ? stages[1] : null;
  const baseMin = Math.max(
    GOLDEN_MIN_PARK_TO_LIFT_MIN,
    Number.isFinite(Number(fallbackAccessMin)) && fallbackAccessMin !== null
      ? Math.round(Number(fallbackAccessMin))
      : GOLDEN_DEFAULT_PARK_TO_LIFT_MIN,
  );
  const cutoffStr = primary?.typical_cutoff || null;
  const cutoffHr = cutoffStr ? parseLiftClockHour(cutoffStr, null) : null;
  const busy = demandTier !== 'quiet_weekday';
  const shifted = Boolean(
    busy && overflow && Number.isFinite(cutoffHr) && Number.isFinite(arrLotHr) && arrLotHr > cutoffHr + 1e-6,
  );
  const chosen = shifted ? overflow : primary;
  const overflowRaw = parseOptionalStageMin(overflow);
  const primaryDisplayMin = baseMin;
  const overflowDisplayMin = overflow ? (overflowRaw !== null ? Math.max(baseMin, overflowRaw) : baseMin) : null;
  const effectiveAccessMin = shifted && overflowDisplayMin !== null ? overflowDisplayMin : primaryDisplayMin;
  const deltaMin = shifted && overflowDisplayMin !== null ? Math.max(0, overflowDisplayMin - primaryDisplayMin) : 0;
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
  };
}

function buildTerseVmsCue(vmsAlert) {
  const clean = String(vmsAlert || '').replace(/\s+/g, ' ').trim();
  if (!clean) return null;
  if (/\bfull\b/i.test(clean)) return 'Highway sign: lot full';
  const clipped = clean.length <= 32 ? clean : `${clean.slice(0, 31).trimEnd()}…`;
  return `Highway sign: ${clipped}`;
}

/**
 * Resolve ultra-terse (3-7 word), physically verified hero cue and structured
 * mountain-ops facts for a target ISO date. Zero unproven inference.
 */
export function resolveOpsCueForDate(opsContext, dateIso, { isToday = false, activeLot = null } = {}) {
  if (!opsContext || typeof opsContext !== 'object') {
    return { cue: null, events: [], windRisk: 'NONE', maxGustMph: null, snowCheck: null, vmsAlert: null };
  }
  const allEvents = Array.isArray(opsContext.daily_events) ? opsContext.daily_events : [];
  const events = dateIso
    ? allEvents.filter((e) => e && e.title && (!e.start_date || e.start_date <= dateIso) && (!e.end_date || dateIso <= e.end_date))
    : [];

  const windObj = opsContext.wind_hold || {};
  const windRisk = isToday ? normalizeWindHoldRisk(windObj.expected_risk) : 'NONE';
  const maxGustMs = Number(windObj.max_gust_ms);
  const maxGustMph = isToday && Number.isFinite(maxGustMs) && maxGustMs > 0 ? Math.round(maxGustMs * MS_TO_MPH) : null;

  const rawSnow = opsContext.snow_check || null;
  const snowStatus = isToday ? String(rawSnow?.status || 'UNCONFIRMED').toUpperCase() : 'UNCONFIRMED';
  const confirmedM = Number(rawSnow?.confirmed_morning_snow_m);
  const forecastM = Number(rawSnow?.forecast_snow_24h_m);
  const confirmedIn = isToday && Number.isFinite(confirmedM) ? Math.round(confirmedM * M_TO_INCHES) : null;
  const forecastIn = isToday && Number.isFinite(forecastM) ? Math.round(forecastM * M_TO_INCHES) : null;
  const snowCheck = isToday && rawSnow
    ? { status: snowStatus, confirmedIn, forecastIn, source: rawSnow.source || null }
    : null;

  const vmsAlert = isToday && opsContext.vms_parking_alert ? String(opsContext.vms_parking_alert).trim() : null;

  let cue = null;
  if (vmsAlert) {
    const vmsTxt = buildTerseVmsCue(vmsAlert);
    if (vmsTxt) cue = { text: vmsTxt, tone: 'warn', kind: 'vms' };
  } else if (windRisk === 'HIGH') {
    cue = {
      text: maxGustMph ? `Wind hold risk · ${maxGustMph} mph gusts` : 'Wind hold risk today',
      tone: 'warn',
      kind: 'wind',
    };
  } else if (events.length > 0) {
    const primaryEv = events[0];
    const cleanTitle = String(primaryEv.title).trim();
    cue = { text: `Event: ${cleanTitle}`, tone: 'neutral', kind: 'event' };
  } else if (snowStatus === 'CONFIRMED_POWDER' && confirmedIn !== null) {
    cue = { text: `Confirmed ${confirmedIn}" snow`, tone: 'ok', kind: 'snow' };
  } else if (snowStatus === 'UNDERPERFORMED' && confirmedIn !== null && forecastIn !== null) {
    cue = { text: `${confirmedIn}" fell vs ${forecastIn}" forecast`, tone: 'warn', kind: 'snow' };
  } else if (windRisk === 'ELEVATED' && maxGustMph) {
    cue = { text: `Gusty ridges · ${maxGustMph} mph`, tone: 'warn', kind: 'wind' };
  } else if (activeLot?.shifted && activeLot.lotName) {
    const deltaTxt = activeLot.deltaMin > 0 ? ` (+${activeLot.deltaMin}m)` : '';
    cue = { text: `Later lot: ${activeLot.lotName}${deltaTxt}`, tone: 'neutral', kind: 'lot' };
  }

  return { cue, events, windRisk, maxGustMph, snowCheck, vmsAlert };
}

/**
 * Build the B3 Three-Beat Journey Chain for the hero card:
 *   WB: Lot 7:54 -> +25m boot/walk -> Lift 8:19 (8:30)
 *   EB: Last chair 4:00 -> +15m to car -> Home 5:52
 */
export function buildHeroJourney(vm, pt) {
  if (!vm || !pt || pt.past || pt.closed || !Number.isFinite(pt.durationS)) return null;
  const goingUp = isToMountain(vm.dir);
  if (goingUp) {
    const lotHr = pt.hour + pt.durationS / 3600;
    const baseAccessMin = Math.max(
      GOLDEN_MIN_PARK_TO_LIFT_MIN,
      Number(vm.resort?.parkToLiftMin) || GOLDEN_DEFAULT_PARK_TO_LIFT_MIN,
    );
    const activeLot = resolveLotForArrival(vm.resort?.opsContext, lotHr, {
      demandTier: vm.resort?.demandTier || 'quiet_weekday',
      fallbackAccessMin: baseAccessMin,
    });
    const accessMin = activeLot ? activeLot.effectiveAccessMin : baseAccessMin;
    const liftHr = lotHr + accessMin / 60;
    const openHr = vm.resort?.liftOpen ? parseLiftClockHour(vm.resort.liftOpen, null) : null;
    const lotCutoffHr = vm.resort?.lotCutoffLocal ? parseLiftClockHour(vm.resort.lotCutoffLocal, null) : null;
    const lateMin = Number.isFinite(openHr) ? Math.round((liftHr - openHr) * 60) : 0;
    const pastCutoff = Number.isFinite(lotCutoffHr) && lotHr > lotCutoffHr + 1e-6;
    const tone = lateMin > 0 || pastCutoff ? 'warn' : 'ok';
    const refText = lateMin > 0 && Number.isFinite(openHr)
      ? `after ${formatClockCompactNoAmPm(openHr)}`
      : (pastCutoff && Number.isFinite(lotCutoffHr)
          ? `lot ~${formatClockCompactNoAmPm(lotCutoffHr)}`
          : (Number.isFinite(openHr) ? `(${formatClockCompactNoAmPm(openHr)})` : ''));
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
