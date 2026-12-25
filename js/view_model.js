/**
 * drive.ski - Pure v2.0 Adaptive Multi-Gateway View-Model
 *
 * Combines public OSRM Front Range gateway feeder times (/api/v1/feeders.json)
 * with server-precomputed per-gateway mountain legs (/api/v1/resorts/{slug}.json
 * route_days) via pure addition + min() across open routes for every anonymous
 * 6-character geohash and departure hour. Zero proprietary physics in client JS.
 */

import {
  formatActualScopeNote, formatActualScopeSuffix, parseFeedNowMin, resolveObservedActual, sampleGatewayRowAtHour,
} from './core/observed_actuals.js';
import { isFullResortClosure, resolveOpsCueForDate } from './core/parking_ops.js';
import { decodeGeohash, encodeGeohash, haversineKm, isInRegionGeohash } from './geohash.js';
import {
  DEFAULT_CO_HUBS, formatSpeed, getRegionConfig, getRegionDefaultGeohash, getRegionDefaultHubLabel,
  getRegionHubs, getRegionPrimaryCorridor, getRegionShortName, getRegionUnitSystem, isToMountain,
  resolveDirKey, resolveLiveCompass,
} from './core/region.js';
import {
  computeAsymmetricUncertaintyBands, computeGoldenWindows, formatDurationHuman, formatHeroBounds, formatHourParts,
  isAlertActiveAtHour, resolveEffectiveLiftTiming, resolveGoldenWindowStatus, resolveMinDepartHour,
  resolveReliabilityTier, resolveUpcomingWindowAlert, selectSkiDayWindow, strategyLabel,
} from './uncertainty.js';

export {
  formatSpeed, computeAsymmetricUncertaintyBands, computeGoldenWindows, formatDurationHuman, formatHeroBounds,
  formatHourParts, isAlertActiveAtHour, resolveEffectiveLiftTiming, resolveGoldenWindowStatus, resolveMinDepartHour,
  resolveReliabilityTier, sampleGatewayRowAtHour,
};
export {
  STORM_SPREAD_THRESHOLD_S, buildGoldenWindowSummary, buildHeroJourney, computeWbRemainingSlopeH, ebCost,
  formatDecimalClock, formatWindowRangeLabel, interpTurnoverRelOcc, isVolatileRange, minWbClosingLapsSlopeH,
  normalizeWindHoldRisk, parseLiftClockHour, resolveDefaultActiveHour, resolveDemandTier, resolveLotForArrival,
  resolveOpsCueForDate, resolvePeakWeatherCause, resolvePointAtHour, solveArriveBy, summarizeCurvePeakDriver, wbCost,
} from './uncertainty.js';

export const CANONICAL_HUBS = DEFAULT_CO_HUBS.map((h) => ({ ...h }));

export const DEFAULT_HUB_GEOHASH = CANONICAL_HUBS[0].geohash;

export function getCanonicalHubs(region = null) {
  return getRegionHubs(region);
}

export function getDefaultHubGeohash(region = null) {
  return getRegionDefaultGeohash(region);
}

const ROUTE_SHORT_MAP = {
  'US-6 Clear Creek': 'US-6',
  'I-70 Floyd Hill': 'I-70',
  'US-285 Hoosier': 'US-285',
  'US-24 Ute Pass': 'US-24',
  'CO-119 Boulder Cyn': 'CO-119',
  'CO-72 Coal Creek': 'CO-72',
  'US-40 Berthoud': 'US-40',
};

const DETOUR_NAME_MAP = {
  'US-285 Hoosier': 'Hoosier Pass',
  'US-6 Clear Creek': 'US-6 Clear Creek',
  'US-24 Ute Pass': 'Ute Pass',
  'CO-72 Coal Creek': 'Coal Creek',
  'CO-119 Boulder Cyn': 'Boulder Canyon',
  'I-70 Floyd Hill': 'I-70',
  'US-40 Berthoud': 'Berthoud Pass',
};

const OUTER_ROAD_SPEED_MPS = 20.1168;
const OUTER_ROAD_CIRCUITY = 1.28;
const METERS_TO_MILES = 1 / 1609.344;
const PLACE_EXACT_KM = 5.5;
const PLACE_NEAR_KM = 16.0;

export const STALE_FEED_THRESHOLD_S = 1200;

export function shortRouteLabel(route) {
  if (!route) return '';
  if (ROUTE_SHORT_MAP[route]) return ROUTE_SHORT_MAP[route];
  const m = String(route).match(/^((?:I|US|CO|CA|SR|NV|UT|WA|OR|WY|MT|HWY)-\d+)/i);
  return m ? m[1].toUpperCase() : String(route);
}

export function formatTempF(tempC) {
  if (!Number.isFinite(tempC)) return null;
  return `${Math.round((tempC * 9) / 5 + 32)}°F`;
}

export function formatTemp(tempC, unitSystem = null) {
  if (!Number.isFinite(tempC)) return null;
  const units = unitSystem || getRegionUnitSystem();
  if (units === 'metric') return `${Math.round(tempC)}°C`;
  return `${Math.round((tempC * 9) / 5 + 32)}°F`;
}

export function formatSnowInHr(snowMmH, unitSystem = null) {
  if (!Number.isFinite(snowMmH) || snowMmH <= 0.1) return null;
  const units = unitSystem || getRegionUnitSystem();
  if (units === 'metric') {
    const cmHr = snowMmH / 10;
    return `${cmHr < 0.2 ? '<0.2' : cmHr.toFixed(1)} cm/hr`;
  }
  const inHr = snowMmH / 25.4;
  return `${inHr < 0.1 ? '<0.1' : inHr.toFixed(1)} in/hr`;
}

export function formatSnowLabel(snowMmH, unitSystem = null) {
  if (!Number.isFinite(snowMmH) || snowMmH <= 0.1) return null;
  const units = unitSystem || getRegionUnitSystem();
  const inHr = snowMmH / 25.4;
  if (units === 'metric') {
    const cmHr = snowMmH / 10;
    if (inHr < 0.1) return 'Light snow';
    if (inHr < 0.25) return `Snow (${cmHr.toFixed(1)} cm/hr)`;
    return `Heavy snow (${cmHr.toFixed(1)} cm/hr)`;
  }
  if (inHr < 0.1) return 'Light snow';
  if (inHr < 0.25) return `Snow (${inHr.toFixed(1)} in/hr)`;
  return `Heavy snow (${inHr.toFixed(1)} in/hr)`;
}

function compactPlaceName(label) {
  if (!label) return 'Front Range';
  if (/Denver Airport/i.test(label)) return 'DEN';
  if (/Colorado Springs/i.test(label)) return 'Colo Spgs';
  return String(label).split(' / ')[0].trim();
}

/**
 * Exact client twin of server interp_grid_feeder over the 960-node OSRM mesh.
 * Adds bounded road-distance offset only when a point sits outside grid bounds.
 */
export function interpFeeders(feeders, lat, lon) {
  if (!feeders?.bounds || !Array.isArray(feeders.gateways) || !Array.isArray(feeders.dur_min)) {
    return null;
  }
  const b = feeders.bounds;
  const rows = Number(b.rows);
  const cols = Number(b.cols);
  const step = Number(b.step_deg);
  const gws = feeders.gateways;
  const nGw = gws.length;

  const clampedLat = Math.max(b.lat_min, Math.min(b.lat_max, lat));
  const clampedLon = Math.max(b.lon_min, Math.min(b.lon_max, lon));
  const outKm = haversineKm(lat, lon, clampedLat, clampedLon);
  const extraS = outKm > 0.5 ? Math.round((outKm * OUTER_ROAD_CIRCUITY * 1000) / OUTER_ROAD_SPEED_MPS) : 0;
  const extraM = outKm > 0.5 ? Math.round(outKm * OUTER_ROAD_CIRCUITY * 1000) : 0;

  const rf = Math.max(0, Math.min(rows - 1.0001, (clampedLat - b.lat_min) / step));
  const cf = Math.max(0, Math.min(cols - 1.0001, (clampedLon - b.lon_min) / step));
  const r0 = Math.floor(rf);
  const c0 = Math.floor(cf);
  const r1 = Math.min(rows - 1, r0 + 1);
  const c1 = Math.min(cols - 1, c0 + 1);
  const dr = rf - r0;
  const dc = cf - c0;

  const out = {};
  for (let j = 0; j < nGw; j += 1) {
    const at = (r, c, arr) => Number(arr[(r * cols + c) * nGw + j] || 0);
    const dMin =
      at(r0, c0, feeders.dur_min) * (1 - dr) * (1 - dc) +
      at(r1, c0, feeders.dur_min) * dr * (1 - dc) +
      at(r0, c1, feeders.dur_min) * (1 - dr) * dc +
      at(r1, c1, feeders.dur_min) * dr * dc;
    const dKm =
      at(r0, c0, feeders.dist_km) * (1 - dr) * (1 - dc) +
      at(r1, c0, feeders.dist_km) * dr * (1 - dc) +
      at(r0, c1, feeders.dist_km) * (1 - dr) * dc +
      at(r1, c1, feeders.dist_km) * dr * dc;
    out[gws[j].id] = {
      feederS: Math.round(dMin * 60) + extraS,
      feederM: Math.round(dKm * 1000) + extraM,
    };
  }
  return out;
}

export function resolveOriginZone(geohash, feeders = null, region = null) {
  const cfg = getRegionConfig(region);
  const hubs = getRegionHubs(cfg);
  const defaultHash = getRegionDefaultGeohash(cfg);
  const safeHash = isInRegionGeohash(geohash, cfg) ? geohash.toLowerCase().slice(0, 6) : defaultHash;
  const bounds = cfg?.bounds || cfg?.coverage_bounds || null;
  const boundsCenter =
    bounds && [bounds.lat_min, bounds.lat_max, bounds.lon_min, bounds.lon_max].every((n) => Number.isFinite(Number(n)))
      ? {
          lat: (Number(bounds.lat_min) + Number(bounds.lat_max)) / 2,
          lon: (Number(bounds.lon_min) + Number(bounds.lon_max)) / 2,
        }
      : null;
  const fallbackPt = hubs[0]
    ? { lat: hubs[0].lat, lon: hubs[0].lon }
    : (boundsCenter || { lat: 39.7392, lon: -104.9903 });
  const pt = decodeGeohash(safeHash) || fallbackPt;
  const resolvedHash = safeHash || encodeGeohash(pt.lat, pt.lon, 6);

  const nearestHub =
    hubs
      .map((hub) => ({ hub, distKm: haversineKm(pt.lat, pt.lon, hub.lat, hub.lon) }))
      .sort((a, b) => a.distKm - b.distKm)[0] || null;

  const places = Array.isArray(feeders?.places) && feeders.places.length > 0 ? feeders.places : hubs;
  const nearestPlace =
    places
      .map((p) => ({ place: p, distKm: haversineKm(pt.lat, pt.lon, p.lat, p.lon) }))
      .sort((a, b) => a.distKm - b.distKm)[0] || null;

  const regionZoneLabel = cfg?.region_id === 'co' ? 'Front Range' : (getRegionShortName(cfg) || 'Region');
  let displayLabel;
  let fullLabel;
  if (nearestPlace) {
    const shortPlace = compactPlaceName(nearestPlace.place.short || nearestPlace.place.label);
    if (nearestPlace.distKm <= PLACE_EXACT_KM) {
      displayLabel = shortPlace;
      fullLabel = `${nearestPlace.place.label} (${resolvedHash})`;
    } else if (nearestPlace.distKm <= PLACE_NEAR_KM) {
      displayLabel = `Near ${shortPlace}`;
      fullLabel = `Zone ${resolvedHash} (near ${nearestPlace.place.label})`;
    } else {
      displayLabel = `Zone ${resolvedHash}`;
      fullLabel = `Zone ${resolvedHash} (${regionZoneLabel})`;
    }
  } else {
    const hubFallback = getRegionDefaultHubLabel(cfg) || regionZoneLabel;
    displayLabel = hubFallback || (resolvedHash ? `Zone ${resolvedHash}` : 'Starting Zone');
    fullLabel = resolvedHash ? `${displayLabel} (${resolvedHash})` : displayLabel;
  }

  return {
    snapped: Boolean(nearestHub && nearestHub.distKm <= 4.0),
    hubId: nearestHub?.hub?.id || cfg?.default_hub || '',
    displayLabel,
    fullLabel,
    geohash: resolvedHash,
    lat: pt.lat,
    lon: pt.lon,
  };
}

export function buildDayOptions(resortFeed) {
  if (Array.isArray(resortFeed?.route_days) && resortFeed.route_days.length > 0) {
    return resortFeed.route_days.map((d, idx) => ({
      date: d.date,
      key: idx === 0 ? 'today' : idx === 1 ? 'tomorrow' : 'outlook',
      shortLabel: idx === 0 ? 'Today' : idx === 1 ? 'Tomorrow' : d.day_label,
      dayKind: d.day_kind,
      isHoliday: Boolean(d.is_holiday),
      horizonDays: d.horizon_days ?? idx,
    }));
  }
  const options = [];
  if (resortFeed?.summaries?.today?.date) {
    options.push({
      date: resortFeed.summaries.today.date,
      key: 'today',
      shortLabel: 'Today',
      dayKind: resortFeed.summaries.today.day_kind,
      isHoliday: Boolean(resortFeed.summaries.today.is_holiday),
      horizonDays: 0,
    });
  }
  if (resortFeed?.summaries?.tomorrow?.date) {
    options.push({
      date: resortFeed.summaries.tomorrow.date,
      key: 'tomorrow',
      shortLabel: 'Tomorrow',
      dayKind: resortFeed.summaries.tomorrow.day_kind,
      isHoliday: Boolean(resortFeed.summaries.tomorrow.is_holiday),
      horizonDays: 1,
    });
  }
  for (const d of resortFeed?.outlook_days || []) {
    options.push({
      date: d.date,
      key: 'outlook',
      shortLabel: d.day_label,
      dayKind: d.day_kind,
      isHoliday: Boolean(d.is_holiday),
      horizonDays: 2,
    });
  }
  return options;
}

function normalizeAttr(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pick = (a, b) => (Number.isFinite(Number(a ?? b)) ? Math.max(0, Number(a ?? b)) : 0);
  const clean = { t: pick(raw.t, raw.traffic), w: pick(raw.w, raw.weather), l: pick(raw.l, raw.live) };
  return clean.t > 0 || clean.w > 0 || clean.l > 0 ? clean : null;
}

export function formatHeroDuration(pt) {
  if (!pt) return '--';
  const base = pt.durationHuman || formatDurationHuman(pt.durationS);
  const bounds = formatHeroBounds(pt);
  return bounds ? `${base} ${bounds}` : base;
}

export function formatFreshClock(localTime) {
  const m = String(localTime || '').match(/(\d{2}):(\d{2})/);
  if (!m) return 'Live';
  const h24 = Number(m[1]);
  return `${h24 % 12 === 0 ? 12 : h24 % 12}:${m[2]} ${h24 >= 12 ? 'PM' : 'AM'}`;
}

export function resolveFeedFreshness({ generatedAtUtc, localTime, nowMs = Date.now() }) {
  const genMs = generatedAtUtc ? Date.parse(generatedAtUtc) : NaN;
  if (!Number.isFinite(genMs)) return { text: formatFreshClock(localTime), isStale: false, ageS: null };
  const ageS = Math.max(0, Math.floor((nowMs - genMs) / 1000));
  if (ageS <= STALE_FEED_THRESHOLD_S) return { text: formatFreshClock(localTime), isStale: false, ageS };
  const text = ageS >= 3600 ? `Updated ${Math.max(1, Math.round(ageS / 3600))}h ago` : `Updated ${Math.max(20, Math.round(ageS / 60))}m ago`;
  return { text, isStale: true, ageS };
}

export function buildReliabilityMeter(vm, activePt) {
  if ((!activePt && vm?.pastWindow) || activePt?.past) {
    const obsPt = activePt || [...(vm?.hourly || [])].reverse().find((h) => h.past && (Number.isFinite(h.actualS) || h.actualClosed)) || null;
    if (obsPt && (Number.isFinite(obsPt.actualS) || obsPt.actualClosed)) {
      const cov = Number.isFinite(obsPt.actualCovPct) ? Math.max(0, Math.min(100, Math.round(obsPt.actualCovPct))) : 85;
      const isInflight = obsPt.actualState === 'inflight';
      const scopeNote = formatActualScopeNote(obsPt.actualScope, obsPt.actualSpurPct, vm?.resort?.corridorId || null);
      const barClass = cov < 50 ? 'ds-hairline--low' : cov < 80 ? 'ds-hairline--mid' : '';
      const text = scopeNote
        ? isInflight
          ? `Measured ${cov}% · ${scopeNote} · en route`
          : `Measured ${cov}% · ${scopeNote}`
        : isInflight
          ? `Measured ${cov}% · en route`
          : `Measured ${cov}% of route`;
      return { value: cov, barClass, text, state: isInflight ? 'inflight' : 'observed' };
    }
    return { value: 0, barClass: 'ds-conf-bar--muted', text: 'Window passed · unmeasured', state: 'unmeasured' };
  }
  const tier = resolveReliabilityTier(activePt?.rel, activePt?.confidence ?? vm?.confidencePct);
  if (tier === 'high') return { value: 90, barClass: '', text: 'High reliability', state: 'high' };
  if (tier === 'moderate') return { value: 58, barClass: 'ds-hairline--mid', text: 'Moderate reliability', state: 'moderate' };
  return { value: 28, barClass: 'ds-hairline--low', text: 'Low reliability', state: 'low' };
}

function resolveTodayNowHour(routeDay, hourly, localTime) {
  if (Number.isFinite(routeDay?.now_hour)) return Number(routeDay.now_hour);
  const m = String(localTime || '').match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})/);
  if (m && (!routeDay?.date || m[1] === routeDay.date)) return Number(m[2]);
  return hourly.some((e) => e.past) ? (hourly.find((e) => !e.past)?.hour ?? null) : null;
}

const SECONDS_PER_HOUR = 3600;

export function solveAdaptiveRouteDay(routeDay, dir, feederMap, resortMeta, localTime = '', activeAlerts = null) {
  const dirRoutes = resolveDirKey(routeDay, dir);
  if (!dirRoutes || !feederMap) return null;
  const gwIds = Object.keys(dirRoutes);
  if (gwIds.length === 0) return null;

  const goingUp = isToMountain(dir);
  const feedNowMin = parseFeedNowMin(localTime, routeDay?.date || null);
  const byHour = new Map();
  for (const gwId of gwIds) {
    const gwBlock = dirRoutes[gwId];
    const f = feederMap[gwId];
    if (!f || !Array.isArray(gwBlock?.hours)) continue;
    const gwCompass = typeof gwBlock.compass === 'string' && gwBlock.compass.trim()
      ? gwBlock.compass.trim().toLowerCase()
      : null;
    const evalRows =
      Array.isArray(gwBlock.tail_hours) && gwBlock.tail_hours.length > 0
        ? [...gwBlock.hours, ...gwBlock.tail_hours]
        : gwBlock.hours;
    for (const departRow of gwBlock.hours) {
      const departPast = Boolean(departRow.past);
      const row = goingUp
        ? sampleGatewayRowAtHour(gwBlock, departRow.h + f.feederS / SECONDS_PER_HOUR, departPast)
        : departRow;
      if (!row) continue;
      if (!byHour.has(departRow.h)) byHour.set(departRow.h, []);
      const totalS = Math.round(f.feederS + row.m_s);
      const obs = resolveObservedActual({
        dir,
        hour: departRow.h,
        feederS: f.feederS,
        row: departRow,
        obsBins: gwBlock.obs_bins || null,
        evalRows: goingUp ? evalRows : null,
        feedNowMin,
      });
      byHour.get(departRow.h).push({
        gateway: gwId,
        compass: gwCompass,
        route: gwBlock.route,
        routeShort: shortRouteLabel(gwBlock.route),
        totalS,
        durationHuman: formatDurationHuman(totalS),
        loS: Math.round(f.feederS + row.lo_s),
        hiS: Math.round(f.feederS + row.hi_s),
        distMi: Number(((f.feederM + (gwBlock.dist_m || 0)) * METERS_TO_MILES).toFixed(1)),
        delayMin: row.d_m ?? 0,
        status: row.st || 'OPEN',
        closed: Boolean(row.cl),
        confidence: row.cf ?? 50,
        rel: typeof row.rel === 'string' ? row.rel : null,
        attr: normalizeAttr(row.attr),
        snowMmH: row.sn ?? 0,
        tempC: Number.isFinite(row.tc) ? row.tc : null,
        reason: row.r || '',
        past: departPast,
        actualS: obs.actualS,
        actualState: obs.actualState,
        actualCovPct: obs.actualCovPct,
        actualMeanMph: obs.actualMeanMph,
        actualClosed: obs.actualClosed,
        actualScope: obs.actualScope,
        actualSpurPct: obs.actualSpurPct,
      });
    }
  }

  const hoursSorted = [...byHour.keys()].sort((a, b) => a - b);
  const hourly = hoursSorted.map((hr) => {
    const cands = byHour.get(hr);
    const openCands = cands.filter((c) => !c.closed);
    const ranked = (openCands.length > 0 ? openCands : cands).slice().sort((a, b) => a.totalS - b.totalS);
    const closedTail = openCands.length > 0 ? cands.filter((c) => c.closed) : [];
    const winMin = Math.max(1, Math.round(ranked[0].totalS / 60));
    const allRanked = [...ranked, ...closedTail].map((c, idx) => ({
      ...c,
      deltaMin: idx === 0 ? 0 : Math.max(0, Math.round(c.totalS / 60) - winMin),
    }));
    const win = ranked[0];
    const alt = ranked[1] || closedTail[0] || null;
    const parts = formatHourParts(hr);

    let obsCand = null;
    if (win.past) {
      obsCand =
        (Number.isFinite(win.actualS) ? win : null) ||
        allRanked.find((c) => Number.isFinite(c.actualS)) ||
        (win.actualClosed ? win : null) ||
        allRanked.find((c) => c.actualClosed) ||
        null;
    }
    const actualS = obsCand && Number.isFinite(obsCand.actualS) ? obsCand.actualS : null;
    const actualClosed = Boolean(obsCand?.actualClosed && actualS === null);
    const actualGateway = obsCand ? obsCand.gateway : null;
    const actualMatchesWin = Boolean(obsCand && obsCand.gateway === win.gateway);
    const compareToObs = Boolean(obsCand && !obsCand.closed);
    const actualForecastS = compareToObs ? obsCand.totalS : win.totalS;
    const actualForecastHuman = compareToObs ? obsCand.durationHuman : win.durationHuman;
    const actualForecastRoute = compareToObs ? obsCand.routeShort : win.routeShort;
    const curveForecastS =
      win.past && actualS !== null && obsCand && Number.isFinite(obsCand.totalS)
        ? obsCand.totalS
        : win.totalS;
    const curveDelayMin =
      win.past && actualS !== null && obsCand && Number.isFinite(obsCand.delayMin)
        ? obsCand.delayMin
        : win.delayMin;

    return {
      hour: hr,
      label: `${parts.main} ${parts.ampm}`,
      shortAxis: parts.short,
      durationS: win.totalS,
      durationHuman: win.durationHuman,
      curveForecastS,
      curveDelayMin,
      delayMin: win.delayMin,
      loS: win.loS,
      hiS: win.hiS,
      distMi: win.distMi,
      gateway: win.gateway,
      compass: win.compass || null,
      route: win.route,
      routeShort: win.routeShort,
      altRoute: alt ? alt.route : null,
      altDeltaMin: alt && !alt.closed ? Math.max(0, Math.round(alt.totalS / 60) - winMin) : null,
      closed: win.closed,
      status: win.status,
      confidence: win.confidence,
      rel: win.rel,
      attr: win.attr,
      snowMmH: win.snowMmH,
      tempC: win.tempC,
      reason: win.reason,
      past: win.past,
      actualS,
      actualHuman: actualS !== null ? formatDurationHuman(actualS) : null,
      actualState: actualS !== null ? (obsCand?.actualState || 'settled') : null,
      actualScope: obsCand?.actualScope ?? null,
      actualSpurPct: obsCand?.actualSpurPct ?? null,
      actualTag:
        actualS !== null
          ? formatActualScopeSuffix(obsCand?.actualScope ?? null, obsCand?.actualState || 'settled', resortMeta?.corridor_id || null)
          : null,
      actualCovPct: obsCand?.actualCovPct ?? null,
      actualMeanMph: obsCand?.actualMeanMph ?? null,
      actualReason: obsCand ? obsCand.reason : '',
      actualGateway,
      actualRoute: obsCand ? obsCand.routeShort : null,
      actualMatchesWin,
      actualForecastS: actualS !== null ? actualForecastS : null,
      actualForecastHuman: actualS !== null ? actualForecastHuman : null,
      actualForecastRoute: actualS !== null ? actualForecastRoute : null,
      actualDeltaMin: actualS !== null && compareToObs ? Math.round((actualS - actualForecastS) / 60) : null,
      actualClosed,
      candidates: allRanked,
    };
  });

  const isToday = routeDay.horizon_days === 0;
  const liftTiming = resolveEffectiveLiftTiming({
    liftOpen: resortMeta.lift_open,
    liftOpenWeekend: resortMeta.lift_open_weekend,
    parkToLiftMin: resortMeta.park_to_lift_min,
    parkToLiftWeekendMin: resortMeta.park_to_lift_weekend_min,
    accessProfile: resortMeta.access_profile,
    resortType: resortMeta.resort_type,
    dayKind: routeDay.day_kind,
    isHoliday: routeDay.is_holiday,
    hourly,
    activeAlerts: activeAlerts || resortMeta.active_alerts || null,
    closedPortals: resortMeta.closed_portals || null,
  });
  const minDepartHrToday = isToday
    ? resolveMinDepartHour(localTime, { date: routeDay.date, horizonDays: 0 })
    : null;
  const isWkndDay = String(routeDay.day_kind || '').trim().toLowerCase() === 'weekend' || Boolean(routeDay.is_holiday);
  const { best, pastWindow, options } = selectSkiDayWindow(hourly, {
    dir,
    liftOpen: liftTiming.liftOpen,
    liftClose: resortMeta.lift_close,
    hasEveningTown: Boolean(resortMeta.has_evening_town),
    isToday,
    parkToLiftMin: liftTiming.parkToLiftMin,
    liftToCarMin: liftTiming.liftToCarMin,
    lotCutoffLocal: liftTiming.lotCutoffLocal,
    demandTier: liftTiming.demandTier,
    opsContext: resortMeta.ops_context || null,
    accessProfile: resortMeta.access_profile || null,
    isWeekend: isWkndDay,
    minDepartHr: minDepartHrToday,
  });

  const nowHour = isToday ? resolveTodayNowHour(routeDay, hourly, localTime) : null;
  let verdict = 'GO';
  if (pastWindow || !best) {
    verdict = 'WINDOW_PASSED';
  } else if (best.closed) {
    verdict = 'DONT_GO';
  } else {
    const nowEntry = isToday && Number.isFinite(nowHour)
      ? hourly.find((e) => e.hour === nowHour) || null
      : null;
    if (isToday && nowEntry && best.hour > nowHour && nowEntry.delayMin - best.delayMin >= 15) {
      verdict = 'WAIT';
    } else if (best.delayMin >= 30) {
      verdict = 'EXPECT_DELAYS';
    } else if (isToday && Number.isFinite(nowHour) && best.hour === nowHour) {
      verdict = 'LEAVE_NOW';
    } else {
      verdict = 'GO';
    }
  }

  const ref = best || hourly[0];
  return {
    verdict,
    pastWindow: Boolean(pastWindow || !best),
    bestHour: best ? best.hour : null,
    winningCompass: ref?.compass || null,
    recommendedRoute: ref?.route || '',
    recommendedRouteShort: ref?.routeShort || '',
    altRoute: ref?.altRoute || null,
    altDeltaMin: ref?.altDeltaMin ?? null,
    confidencePct: Math.round(ref?.confidence ?? 50),
    reason: ref?.reason || '',
    strategyOptions: options,
    hourly,
    hasObservedActuals: hourly.some((h) => h.past && Number.isFinite(h.actualS)),
    adaptiveMode: 'osrm_multi_gateway',
  };
}

function solveFallbackFromHubSummary(resortFeed, dayMeta, dir, hubId) {
  let hubEntries = [];
  if (dayMeta.key === 'today') hubEntries = resolveDirKey(resortFeed.summaries?.today, dir) || [];
  else if (dayMeta.key === 'tomorrow') hubEntries = resolveDirKey(resortFeed.summaries?.tomorrow, dir) || [];
  else hubEntries = resolveDirKey((resortFeed.outlook_days || []).find((d) => d.date === dayMeta.date), dir) || [];

  const summary = hubEntries.find((h) => h.hub === hubId) || hubEntries[0] || null;
  let bestHour = null;
  if (summary?.best_window) {
    const m = String(summary.best_window).match(/^(\d{1,2}):00\s*(AM|PM)/i);
    if (m) bestHour = (Number(m[1]) % 12) + (m[2].toUpperCase() === 'PM' ? 12 : 0);
  }
  const hourly = (summary?.hourly || []).map((pt) => {
    const parts = formatHourParts(pt.hour);
    const route = pt.route || summary?.recommended_route || '';
    return {
      hour: pt.hour,
      label: pt.label || `${parts.main} ${parts.ampm}`,
      shortAxis: parts.short,
      durationS: pt.duration_s,
      durationHuman: pt.duration_human || formatDurationHuman(pt.duration_s),
      curveForecastS: pt.duration_s,
      curveDelayMin: pt.delay_min ?? 0,
      delayMin: pt.delay_min ?? 0,
      loS: pt.lo_s ?? pt.duration_s,
      hiS: pt.hi_s ?? pt.duration_s,
      route,
      routeShort: shortRouteLabel(route),
      closed: pt.status === 'CLOSED',
      status: pt.status || 'OPEN',
      confidence: summary?.confidence_pct ?? 50,
      rel: typeof pt.rel === 'string' ? pt.rel : null,
      attr: normalizeAttr(pt.attr),
      snowMmH: pt.snow_mm_h ?? 0,
      tempC: Number.isFinite(pt.temp_c) ? pt.temp_c : null,
      reason: pt.reason || '',
      past: Boolean(pt.past),
      actualS: null,
      actualHuman: null,
      actualState: null,
      actualScope: null,
      actualSpurPct: null,
      actualTag: null,
      actualCovPct: null,
      actualMeanMph: null,
      actualReason: '',
      actualGateway: null,
      actualRoute: null,
      actualMatchesWin: false,
      actualForecastS: null,
      actualForecastHuman: null,
      actualForecastRoute: null,
      actualDeltaMin: null,
      actualClosed: false,
      candidates: [],
    };
  });

  return {
    verdict: summary?.verdict || 'GO',
    pastWindow: Boolean(summary?.past_window || summary?.verdict === 'WINDOW_PASSED'),
    bestHour,
    recommendedRoute: summary?.recommended_route || '',
    recommendedRouteShort: shortRouteLabel(summary?.recommended_route || ''),
    altRoute: summary?.alt_route || null,
    altDeltaMin: summary?.alt_delta_min ?? null,
    confidencePct: Math.round(summary?.confidence_pct ?? 50),
    reason: summary?.reason || '',
    strategyOptions: Object.entries(summary?.strategy_options || {}).map(([key, val]) => ({
      key,
      label: strategyLabel(key),
      hour: val.hour,
      window: val.window,
      durationHuman: val.duration_human || formatDurationHuman(val.duration_s),
      delayMin: val.delay_min ?? 0,
      route: val.route || summary?.recommended_route || '',
      savesMin: val.saves_min_vs_close ?? null,
    })),
    hourly,
    hasObservedActuals: false,
    adaptiveMode: 'hub_fallback',
  };
}

export function resolveDefaultDate(resortFeed, dir = 'wb', geohash = null, feeders = null, region = null) {
  const days = buildDayOptions(resortFeed);
  if (days.length === 0) return null;
  const origin = resolveOriginZone(geohash ?? getRegionDefaultGeohash(region), feeders, region);

  if (feeders && Array.isArray(resortFeed?.route_days) && resortFeed.route_days[0]) {
    const fMap = interpFeeders(feeders, origin.lat, origin.lon);
    const solved = solveAdaptiveRouteDay(
      resortFeed.route_days[0],
      dir,
      fMap,
      resortFeed.resort,
      resortFeed.local_time || '',
      resortFeed.active_alerts || null,
    );
    if (solved?.pastWindow && days[1]) return days[1].date;
    return days[0].date;
  }

  const entries = resolveDirKey(resortFeed?.summaries?.today, dir) || [];
  const hubEntry = entries.find((h) => h.hub === origin.hubId) || entries[0];
  if (hubEntry && (hubEntry.past_window || hubEntry.verdict === 'WINDOW_PASSED') && days[1]) {
    return days[1].date;
  }
  return days[0].date;
}

function matchesCorridorId(cand, cid) {
  if (!cand || !cid) return false;
  return cand.routeShort === cid || String(cand.route || '').startsWith(cid);
}

function isPrimaryCorridorCandidate(cand, corridorId, { candidates = null, region = null } = {}) {
  if (!cand) return false;
  const cid = String(corridorId || '').trim().toUpperCase();
  if (matchesCorridorId(cand, cid)) return true;
  if (cand.isPrimary === true || cand.usesPrimaryTrunk === true) return true;
  const cfg = getRegionConfig(region);
  const metaParent = cfg?.corridor_meta?.[cid]?.parent_corridor;
  if (metaParent && matchesCorridorId(cand, String(metaParent).trim().toUpperCase())) return true;
  const primaryTrunk = getRegionPrimaryCorridor(cfg);
  if (!primaryTrunk || primaryTrunk === cid) return false;
  if (!matchesCorridorId(cand, primaryTrunk)) return false;
  if (cid === 'US-40') return true;
  const hasDirectCidCand = Array.isArray(candidates) && candidates.some((c) => matchesCorridorId(c, cid));
  return !hasDirectCidCand;
}

function formatClosureLabel(vm, fallbackRoute = '') {
  const cid = vm.resort?.corridorId || 'Corridor';
  const hasLiveClosure = Boolean(vm.date?.key === 'today' && vm.liveCorridor?.has_closure);
  if (hasLiveClosure) return `${cid} Closure Active`;
  return `${fallbackRoute || cid} Closed`;
}

export function hasPrimaryClosureAtHour(vm, activePt) {
  if (!vm || !activePt) return false;
  if (activePt.closed) return true;
  const opts = { candidates: activePt.candidates, region: vm.region || null };
  return (activePt.candidates || []).some(
    (c) => c.closed && isPrimaryCorridorCandidate(c, vm.resort?.corridorId, opts),
  );
}

export function resolveDetourNotice(vm, activePt) {
  if (!vm || !activePt || activePt.closed) return null;
  if (activePt.past && Number.isFinite(activePt.actualS)) return null;
  const cid = vm.resort?.corridorId;
  const opts = { candidates: activePt.candidates, region: vm.region || null };
  if (isPrimaryCorridorCandidate(activePt, cid, opts)) return null;
  const closedPrimary = (activePt.candidates || []).find(
    (c) => c.closed && isPrimaryCorridorCandidate(c, cid, opts),
  );
  if (!closedPrimary) return null;

  const detourName = DETOUR_NAME_MAP[activePt.route] || activePt.routeShort || activePt.route || 'Alternate';
  return { detourName, closedLabel: formatClosureLabel(vm, closedPrimary.route) };
}

function formatResortClosedHeadline(resort) {
  return `${resort?.short || resort?.name || 'Resort'} Closed · No Operations`;
}

export function resolveHourAlert(vm, activePt) {
  if (!vm) return { headline: '', tone: 'none' };
  if (activePt?.closed) {
    return { headline: formatClosureLabel(vm), tone: 'danger' };
  }
  if (vm.resortClosed) {
    return { headline: formatResortClosedHeadline(vm.resort), tone: 'danger' };
  }
  if (!activePt && vm.verdict === 'DONT_GO') {
    return { headline: formatClosureLabel(vm), tone: 'danger' };
  }
  const alerts = (vm.activeAlerts || []).filter((a) =>
    activePt ? isAlertActiveAtHour(a, vm.date?.date, activePt.hour) : true,
  );
  if (alerts.length > 0) {
    const severe = alerts.find((a) => /warning/i.test(a.event || '')) || alerts[0];
    return { headline: severe.event || 'Winter Weather Alert', tone: 'warn' };
  }
  if (vm.resort?.dataQuality === 'low_unmeasured') {
    return { headline: 'Unmeasured canyon', tone: 'warn' };
  }
  return { headline: '', tone: 'none' };
}

export function resolveWindowAlertCue(vm, activePt) {
  const direct = resolveHourAlert(vm, activePt);
  return direct.headline ? direct : resolveUpcomingWindowAlert(vm, activePt);
}

function pickAlertSummary(resortFeed, liveCorridor, isToday, resortClosed = false) {
  if (isToday && liveCorridor?.has_closure) {
    return { headline: `${resortFeed.resort.corridor_id} Closure Active`, tone: 'danger' };
  }
  if (resortClosed) {
    return { headline: formatResortClosedHeadline(resortFeed.resort), tone: 'danger' };
  }
  const alerts = resortFeed?.active_alerts || [];
  if (alerts.length > 0) {
    const severe = alerts.find((a) => /warning/i.test(a.event || '')) || alerts[0];
    return { headline: severe.event || 'Winter Weather Alert', tone: 'warn' };
  }
  if (resortFeed?.resort?.data_provenance?.data_quality === 'low_unmeasured') {
    return { headline: 'Unmeasured canyon', tone: 'warn' };
  }
  return { headline: '', tone: 'none' };
}

export function buildTripViewModel({ resortFeed, feeders = null, geohash = null, dir = 'wb', dateIso = null, region = null }) {
  if (!resortFeed?.resort) return null;
  const origin = resolveOriginZone(geohash ?? getRegionDefaultGeohash(region), feeders, region);
  const dayOptions = buildDayOptions(resortFeed);
  const resolvedDate =
    (dateIso && dayOptions.some((d) => d.date === dateIso) ? dateIso : null) ||
    resolveDefaultDate(resortFeed, dir, origin.geohash, feeders, region) ||
    dayOptions[0]?.date;

  const dayMeta = dayOptions.find((d) => d.date === resolvedDate) || dayOptions[0];
  if (!dayMeta) return null;
  const routeDay = (resortFeed.route_days || []).find((d) => d.date === dayMeta.date);
  const feederMap = feeders ? interpFeeders(feeders, origin.lat, origin.lon) : null;

  const solved =
    (routeDay && feederMap
      ? solveAdaptiveRouteDay(
          routeDay,
          dir,
          feederMap,
          resortFeed.resort,
          resortFeed.local_time || '',
          resortFeed.active_alerts || null,
        )
      : null) ||
    solveFallbackFromHubSummary(resortFeed, dayMeta, dir, origin.hubId);

  const liveCompass = solved.winningCompass || null;
  const liveCorridor = resolveLiveCompass(
    resortFeed.live_corridor,
    dir,
    liveCompass,
    resortFeed.resort.corridor_id,
    region,
    resortFeed.trip_directions || null,
  );
  const liveRoutes = resolveLiveCompass(
    resortFeed.live_routes,
    dir,
    null,
    resortFeed.resort.corridor_id,
    region,
    resortFeed.trip_directions || null,
  );

  const isToday = dayMeta.key === 'today';
  const confPct = solved.confidencePct;
  const confTier = confPct >= 70 ? 'high' : confPct >= 45 ? 'mid' : 'low';
  const dayOpsInfo = resolveOpsCueForDate(resortFeed.resort.ops_context || null, dayMeta?.date || null, { isToday });
  const resortOpsClosed = dayOpsInfo.advisories.some(isFullResortClosure);
  const resortClosed = Boolean(isToMountain(dir) && resortOpsClosed);
  const alert = pickAlertSummary(resortFeed, liveCorridor, isToday, resortClosed);
  const prov = resortFeed.resort.data_provenance || {};
  const hourly = computeAsymmetricUncertaintyBands(solved.hourly || [], {
    confidencePct: confPct,
    dataQuality: prov.data_quality || 'high',
    horizonDays: dayMeta?.horizonDays ?? 0,
  });
  const liftTiming = resolveEffectiveLiftTiming({
    liftOpen: resortFeed.resort.lift_open,
    liftOpenWeekend: resortFeed.resort.lift_open_weekend,
    parkToLiftMin: resortFeed.resort.park_to_lift_min,
    parkToLiftWeekendMin: resortFeed.resort.park_to_lift_weekend_min,
    accessProfile: resortFeed.resort.access_profile,
    resortType: resortFeed.resort.resort_type,
    dayKind: dayMeta?.dayKind,
    isHoliday: dayMeta?.isHoliday,
    hourly,
    activeAlerts: resortFeed.active_alerts || [],
    closedPortals: resortFeed.resort.closed_portals || null,
  });
  const minDepartHr = resolveMinDepartHour(resortFeed.local_time || '', dayMeta);
  const isWkndMeta = String(dayMeta?.dayKind || '').trim().toLowerCase() === 'weekend' || Boolean(dayMeta?.isHoliday);
  const effVerdict = resortClosed && !solved.pastWindow ? 'DONT_GO' : solved.verdict;
  const goldenWindows = solved.pastWindow || resortOpsClosed
    ? []
    : computeGoldenWindows(hourly, {
        dir,
        liftOpen: liftTiming.liftOpen,
        liftClose: resortFeed.resort.lift_close,
        hasEveningTown: Boolean(resortFeed.resort.has_evening_town),
        parkToLiftMin: liftTiming.parkToLiftMin,
        liftToCarMin: liftTiming.liftToCarMin,
        demandTier: liftTiming.demandTier,
        lotCutoffLocal: liftTiming.lotCutoffLocal,
        opsContext: resortFeed.resort.ops_context || null,
        accessProfile: resortFeed.resort.access_profile || null,
        isWeekend: isWkndMeta,
        vmsParkingAlert: isToday ? (resortFeed.resort.ops_context?.vms_parking_alert || null) : null,
        minDepartHr,
      });

  const vmOut = {
    origin,
    resort: {
      slug: resortFeed.resort.slug,
      name: resortFeed.resort.name,
      short: resortFeed.resort.short || resortFeed.resort.name,
      corridorId: resortFeed.resort.corridor_id,
      resortType: resortFeed.resort.resort_type || '',
      escapeNote: resortFeed.resort.escape_note || '',
      dataQuality: prov.data_quality || 'high',
      trafficModel: prov.traffic_model || '',
      publicTelemetrySources: Array.isArray(prov.public_telemetry_sources) ? prov.public_telemetry_sources : [],
      caveat: prov.caveat || '',
      liftOpen: liftTiming.liftOpen || '',
      liftOpenWeekend: resortFeed.resort.lift_open_weekend || '',
      liftClose: resortFeed.resort.lift_close || '',
      parkToLiftMin: liftTiming.parkToLiftMin,
      liftToCarMin: liftTiming.liftToCarMin,
      parkToLiftNote: resortFeed.resort.park_to_lift_note || '',
      demandTier: liftTiming.demandTier,
      lotCutoffLocal: liftTiming.lotCutoffLocal || null,
      reservationNote: liftTiming.reservationNote || '',
      activePortals: liftTiming.activePortals || [],
      accessProfile: resortFeed.resort.access_profile || null,
      opsContext: resortFeed.resort.ops_context || null,
      hasEveningTown: Boolean(resortFeed.resort.has_evening_town),
      passes: Array.isArray(resortFeed.resort.passes) ? resortFeed.resort.passes : [],
      passSeason: resortFeed.resort.pass_season || resortFeed.pass_season || null,
    },
    date: dayMeta,
    dayOptions,
    dir,
    liveCompass,
    generatedAtUtc: resortFeed.generated_at_utc || '',
    localTime: resortFeed.local_time || '',
    minDepartHr,
    ...solved,
    verdict: effVerdict,
    resortClosed,
    resortOpsClosed,
    hourly,
    goldenWindows,
    confidenceTier: confTier,
    alertHeadline: alert.headline,
    alertTone: alert.tone,
    activeAlerts: resortFeed.active_alerts || [],
    liveCorridor,
    liveRoutes,
  };
  vmOut.goldenWindowStatus = resolveGoldenWindowStatus(vmOut);
  return vmOut;
}
