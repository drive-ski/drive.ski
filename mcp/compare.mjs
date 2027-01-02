/**
 * drive.ski - Multi-Resort Comparison Solver (`compare_resorts`)
 *
 * Reads the compact `/api/v1/compare.json` schema (hoisted
 * `resorts[slug].routes` + ski-day `wb`/`eb` tuple arrays) and solves
 * door-to-door multi-gateway rankings using `/api/v1/feeders.json`.
 */

import {
  APPROACH_CONF_SHORT_RANGE_BASE,
  APPROACH_SLOW_DELAY_MIN,
} from '../js/core/approach_composition.js';
import { isFullResortClosure } from '../js/core/parking_ops.js';
import {
  getRegionResortSlugs,
  isToMountain,
  resolveDirKey,
  resolveLiveCompass,
} from '../js/core/region.js';
import {
  computeAsymmetricUncertaintyBands,
  computeGoldenWindows,
  formatDecimalClock,
  formatDurationHuman,
  formatWindowRangeLabel,
  interpFeeders,
  resolveDefaultActiveHour,
  resolveEffectiveLiftTiming,
  resolveGoldenWindowStatus,
  resolveMinDepartHour,
  resolveOpsCueForDate,
  resolveOriginZone,
  resolvePointAtHour,
  solveAdaptiveRouteDay,
  solveArriveBy,
} from '../js/view_model.js';
import {
  VALID_CONFIDENCE_LEVELS,
  VALID_PASSES,
  VALID_SORT_BY,
  bandBounds,
  buildShortUrl,
  isPlainObject,
  resolveMcpArriveBy,
  resolveMcpDate,
  resolveMcpDirection,
  resolveMcpEnum,
  resolveMcpResortSlug,
  resolveOriginToGeohash,
  tryResolveOriginWithoutPlaces,
} from './args.mjs';
import { DEFAULT_UPSTREAM_TIMEOUT_MS, fetchJson } from './http.mjs';
import { buildCompareSummaryMcp } from './summary.mjs';

const DEFAULT_WB_MAX_HOUR = 14;
const DEFAULT_APPROACH_WB_START_HOUR = 4;
const DEFAULT_APPROACH_EB_START_HOUR = 12;
const APPROACH_SPREAD_FRAC_NOWCAST = 0.05;
const APPROACH_SPREAD_FRAC_SHORT_RANGE = 0.08;
const APPROACH_SPREAD_FRAC_SYNOPTIC = 0.12;
const APPROACH_SPREAD_DELAY_FRAC = 0.25;
const APPROACH_LO_SPREAD_MULT = 0.55;
const APPROACH_LO_FLOOR_FF_FRAC = 0.92;
const APPROACH_MIN_SPREAD_S = 120;
const APPROACH_CONF_NOWCAST_BASE = 86;
const APPROACH_CONF_SYNOPTIC_BASE = 72;
const APPROACH_CONF_CLOSED_CAP = 45;
const APPROACH_ATTRIBUTION_STEP_MIN = 5;
const APPROACH_RUSH_AM_START_H = 6;
const APPROACH_RUSH_AM_END_H = 10;
const APPROACH_RUSH_PM_START_H = 14;
const APPROACH_RUSH_PM_END_H = 19;
const BAY_APPROACH_CORRIDORS = new Set(['I-80-BAY', 'I-680']);

function approachPublicHighway(cid) {
  const up = String(cid || '').trim().toUpperCase();
  if (up.endsWith('-BAY')) return up.slice(0, -4);
  if (up.endsWith('-VALLEY')) return up.slice(0, -7);
  return up || 'Approach';
}

function unpackApproachSeries(tuples, startHour, conn, { horizonDays, dayKind, isHoliday }) {
  if (!Array.isArray(tuples) || tuples.length === 0) return [];
  const spreadFrac =
    horizonDays <= 0
      ? APPROACH_SPREAD_FRAC_NOWCAST
      : horizonDays <= 2
        ? APPROACH_SPREAD_FRAC_SHORT_RANGE
        : APPROACH_SPREAD_FRAC_SYNOPTIC;
  const baseCf =
    horizonDays <= 0
      ? APPROACH_CONF_NOWCAST_BASE
      : horizonDays <= 2
        ? APPROACH_CONF_SHORT_RANGE_BASE
        : APPROACH_CONF_SYNOPTIC_BASE;
  const baseRel = horizonDays >= 3 ? 'low' : horizonDays >= 1 ? 'moderate' : 'high';
  const isBay = BAY_APPROACH_CORRIDORS.has(String(conn?.approach_corridor_id || '').toUpperCase());
  const isWknd = String(dayKind || '').toLowerCase() === 'weekend' || Boolean(isHoliday);
  const hwy = approachPublicHighway(conn?.approach_corridor_id);
  const out = [];
  for (let i = 0; i < tuples.length; i += 1) {
    const t = tuples[i];
    if (!Array.isArray(t) || t.length < 2 || !Number.isFinite(t[0])) continue;
    const h = startHour + i;
    const durS = Math.round(t[0]);
    const delayM = Number.isFinite(t[1]) ? Math.round(t[1]) : 0;
    const cl = Boolean(t[2]);
    const delayS = Math.max(0, delayM * 60);
    const baseS = Number.isFinite(conn?.base_s) ? Number(conn.base_s) : Math.max(0, durS - delayS);
    const spreadS = Math.max(APPROACH_MIN_SPREAD_S, durS * spreadFrac + delayS * APPROACH_SPREAD_DELAY_FRAC);
    const loS = Math.min(durS, Math.round(Math.max(baseS * APPROACH_LO_FLOOR_FF_FRAC, durS - spreadS * APPROACH_LO_SPREAD_MULT)));
    const hiS = Math.round(durS + spreadS);
    const inRush =
      (h >= APPROACH_RUSH_AM_START_H && h <= APPROACH_RUSH_AM_END_H) ||
      (h >= APPROACH_RUSH_PM_START_H && h <= APPROACH_RUSH_PM_END_H);
    const reason = cl
      ? `${hwy} closure`
      : delayM >= APPROACH_SLOW_DELAY_MIN
        ? isWknd
          ? (isBay ? 'Bay Area weekend traffic' : 'Valley weekend traffic')
          : inRush
            ? (isBay ? 'Bay Area rush hour' : 'Sacramento rush hour')
            : (isBay ? 'Bay Area congestion' : 'Sacramento Valley congestion')
        : 'clear approach';
    out.push({
      h,
      dur_s: durS,
      lo_s: loS,
      hi_s: hiS,
      delay_m: delayM,
      cl,
      cf: cl ? APPROACH_CONF_CLOSED_CAP : baseCf,
      rel: cl ? 'low' : baseRel,
      attr: { t: Math.round(delayM / APPROACH_ATTRIBUTION_STEP_MIN) * APPROACH_ATTRIBUTION_STEP_MIN, l: 0 },
      r: reason,
    });
  }
  return out;
}

function tupleToHourRow(row, heavySnowHrs = null) {
  const h = Math.round(row[0]);
  const dMin = Number.isFinite(row[4]) ? row[4] : 0;
  const closed = Boolean(row[5]);
  return {
    h,
    m_s: row[1],
    lo_s: Number.isFinite(row[2]) ? row[2] : row[1],
    hi_s: Number.isFinite(row[3]) ? row[3] : row[1],
    d_m: dMin,
    st: closed ? 'CLOSED' : dMin >= 30 ? 'CONGESTED' : dMin >= 10 ? 'SLOW' : 'OPEN',
    cl: closed,
    cf: Number.isFinite(row[6]) ? row[6] : 50,
    ...(heavySnowHrs?.has(h) ? { sn: 2.0 } : {}),
    past: Boolean(row[7]),
  };
}

function unpackCompareDirBlock(rawBlock, routesMap, wbMaxHour = null, routeDistsMap = null, dirCompassMap = null, heavySnowHrs = null) {
  if (!isPlainObject(rawBlock)) return null;
  const splitTail = Number.isFinite(wbMaxHour);
  const out = {};
  for (const [gwId, gwVal] of Object.entries(rawBlock)) {
    const rawTuples = Array.isArray(gwVal) ? gwVal : Array.isArray(gwVal?.h) ? gwVal.h : null;
    if (!rawTuples) continue;
    const route = String(
      (isPlainObject(routesMap) && routesMap[gwId]) ||
        (!Array.isArray(gwVal) && (gwVal?.r || gwVal?.route)) ||
        gwId,
    );
    const distM =
      !Array.isArray(gwVal) && Number.isFinite(gwVal?.dist_m)
        ? gwVal.dist_m
        : (isPlainObject(routeDistsMap) && Number.isFinite(Number(routeDistsMap[gwId]))
          ? Number(routeDistsMap[gwId])
          : 0);
    const rawCompass =
      !Array.isArray(gwVal) && typeof gwVal?.compass === 'string'
        ? gwVal.compass
        : (isPlainObject(dirCompassMap) && typeof dirCompassMap[gwId] === 'string' ? dirCompassMap[gwId] : null);
    const compass = rawCompass ? rawCompass.trim().toLowerCase() : null;
    const hours = [];
    const tailHours = [];
    for (const tuple of rawTuples) {
      if (!Array.isArray(tuple) || tuple.length < 4 || !Number.isFinite(tuple[0]) || !Number.isFinite(tuple[1])) {
        continue;
      }
      const row = tupleToHourRow(tuple, heavySnowHrs);
      if (splitTail && row.h > wbMaxHour) tailHours.push(row);
      else hours.push(row);
    }
    if (hours.length > 0) {
      const entry = { route, dist_m: distM, hours };
      if (tailHours.length > 0) entry.tail_hours = tailHours;
      if (compass) entry.compass = compass;
      out[gwId] = entry;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

function unpackCompareLocalDir(rawTuples, heavySnowHrs = null) {
  if (!Array.isArray(rawTuples) || rawTuples.length === 0) return null;
  const out = [];
  for (const t of rawTuples) {
    if (!Array.isArray(t) || t.length < 4 || !Number.isFinite(t[0])) continue;
    const h = Math.round(t[0]);
    const row = {
      h,
      d_s: Math.round(Number(t[1] || 0)),
      lo_d_s: Math.round(Number(t[2] || 0)),
      hi_d_s: Math.round(Number(t[3] || 0)),
      cl: Boolean(t[4]),
      cf: Number.isFinite(t[5]) ? Number(t[5]) : 75,
      ...(heavySnowHrs?.has(h) ? { sn: 2.0 } : {}),
      past: Boolean(t[6]),
    };
    if (t.length >= 11 && Number.isFinite(t[7])) {
      row.sp_d_s = Math.round(Number(t[7]));
      row.sp_lo_d_s = Math.round(Number(t[8] || 0));
      row.sp_hi_d_s = Math.round(Number(t[9] || 0));
      row.sp_cl = Boolean(t[10]);
    }
    out.push(row);
  }
  return out.length > 0 ? out : null;
}

export function unpackCompareResortDay(
  dayObj,
  resortDayRaw,
  resortMeta = {},
  { wbMaxHour = null, approachConnectors = null, approachDay = null, approachHours = null } = {},
) {
  if (!isPlainObject(resortDayRaw)) return null;
  const routesMap = resortMeta?.routes || {};
  const routeDistsMap = resortMeta?.route_dists || resortMeta?.in_basin?.gw_dists || null;
  const routeCompassMap = isPlainObject(resortMeta?.route_compass) ? resortMeta.route_compass : null;
  const wbCompassMap = routeCompassMap?.wb || null;
  const ebCompassMap = routeCompassMap?.eb || null;
  const effWbMax = Number.isFinite(resortMeta?.wb_max_hour)
    ? Number(resortMeta.wb_max_hour)
    : Number.isFinite(wbMaxHour)
      ? Number(wbMaxHour)
      : Number.isFinite(dayObj?.wb_max_hour)
        ? Number(dayObj.wb_max_hour)
        : DEFAULT_WB_MAX_HOUR;
  const heavySnowHrs = Array.isArray(resortDayRaw.heavy_snow_h) && resortDayRaw.heavy_snow_h.length > 0
    ? new Set(resortDayRaw.heavy_snow_h.map((h) => Math.round(Number(h))))
    : null;
  const unpacked = {
    date: dayObj.date,
    day_label: dayObj.day_label,
    day_kind: dayObj.day_kind,
    horizon_days: dayObj.horizon_days ?? 0,
    is_holiday: Boolean(dayObj.is_holiday),
    wb: unpackCompareDirBlock(resortDayRaw.wb, routesMap, effWbMax, routeDistsMap, wbCompassMap, heavySnowHrs),
    eb: unpackCompareDirBlock(resortDayRaw.eb, routesMap, null, routeDistsMap, ebCompassMap, heavySnowHrs),
  };
  if (resortDayRaw.to_mountain) unpacked.to_mountain = unpackCompareDirBlock(resortDayRaw.to_mountain, routesMap, effWbMax, routeDistsMap, wbCompassMap, heavySnowHrs);
  if (resortDayRaw.from_mountain) unpacked.from_mountain = unpackCompareDirBlock(resortDayRaw.from_mountain, routesMap, null, routeDistsMap, ebCompassMap, heavySnowHrs);
  if (isPlainObject(resortDayRaw.local)) {
    const rawWb = unpackCompareLocalDir(resolveDirKey(resortDayRaw.local, 'wb'), heavySnowHrs);
    const locWb = rawWb && Number.isFinite(effWbMax) ? rawWb.filter((r) => r.h <= effWbMax) : rawWb;
    const locEb = unpackCompareLocalDir(resolveDirKey(resortDayRaw.local, 'eb'), heavySnowHrs);
    if ((locWb && locWb.length > 0) || locEb) {
      unpacked.local = {};
      if (locWb && locWb.length > 0) unpacked.local.wb = locWb;
      if (locEb) unpacked.local.eb = locEb;
    }
  }
  if (Array.isArray(approachConnectors) && approachConnectors.length > 0 && isPlainObject(approachDay)) {
    const resortGws = new Set([
      ...Object.keys(unpacked.wb || {}),
      ...Object.keys(unpacked.eb || {}),
      ...Object.keys(unpacked.to_mountain || {}),
      ...Object.keys(unpacked.from_mountain || {}),
    ]);
    const relevant = approachConnectors.filter((c) => c && resortGws.has(c.target_gateway_id));
    if (relevant.length > 0) {
      const wbHourRaw = resolveDirKey(approachHours, 'wb');
      const ebHourRaw = resolveDirKey(approachHours, 'eb');
      const wbStart = Number.isFinite(wbHourRaw) ? Number(wbHourRaw) : DEFAULT_APPROACH_WB_START_HOUR;
      const ebStart = Number.isFinite(ebHourRaw) ? Number(ebHourRaw) : DEFAULT_APPROACH_EB_START_HOUR;
      const wbDayMap = resolveDirKey(approachDay, 'wb') || {};
      const ebDayMap = resolveDirKey(approachDay, 'eb') || {};
      const ctx = {
        horizonDays: unpacked.horizon_days,
        dayKind: unpacked.day_kind,
        isHoliday: unpacked.is_holiday,
      };
      const approaches = { wb: {}, eb: {} };
      for (const conn of relevant) {
        const wbRows = unpackApproachSeries(wbDayMap[conn.id], wbStart, conn, ctx);
        const ebRows = unpackApproachSeries(ebDayMap[conn.id], ebStart, conn, ctx);
        if (wbRows.length > 0) approaches.wb[conn.id] = wbRows;
        if (ebRows.length > 0) approaches.eb[conn.id] = ebRows;
      }
      if (Object.keys(approaches.wb).length > 0 || Object.keys(approaches.eb).length > 0) {
        unpacked.approach_connectors = relevant;
        unpacked.approaches = approaches;
      }
    }
  }
  return unpacked;
}

export function solveCompareResortOnDay(
  slug,
  meta,
  dayObj,
  resortDayRaw,
  feederMap,
  localTime,
  { dir, arriveByHour, confidenceLevel, activeAlerts = null, wbMaxHour = null, approachConnectors = null, approachDay = null, approachHours = null },
) {
  const opsCtx = meta.ops_context || meta.ops_summary || null;
  const effectiveAlerts = meta.active_alerts || dayObj.active_alerts || activeAlerts || null;
  const metaWithOps = meta.ops_context ? meta : (opsCtx ? { ...meta, ops_context: opsCtx } : meta);
  const unpacked = unpackCompareResortDay(dayObj, resortDayRaw, metaWithOps, {
    wbMaxHour,
    approachConnectors,
    approachDay,
    approachHours,
  });
  const solved = unpacked
    ? solveAdaptiveRouteDay(unpacked, dir, feederMap, metaWithOps, localTime, effectiveAlerts, unpacked.approach_connectors || null)
    : null;
  if (!solved) {
    return { slug, meta, solved: null, hourly: [], bestPt: null, arriveByRec: null, pastWindow: true };
  }
  const hourly = computeAsymmetricUncertaintyBands(solved.hourly || [], {
    confidencePct: solved.confidencePct,
    dataQuality: meta.data_quality || 'high',
    horizonDays: dayObj.horizon_days ?? 0,
  });
  const liftTiming = resolveEffectiveLiftTiming({
    liftOpen: meta.lift_open,
    liftOpenWeekend: meta.lift_open_weekend,
    parkToLiftMin: meta.park_to_lift_min,
    parkToLiftWeekendMin: meta.park_to_lift_weekend_min,
    accessProfile: meta.access_profile,
    resortType: meta.resort_type,
    dayKind: dayObj.day_kind,
    isHoliday: Boolean(dayObj.is_holiday),
    hourly,
    activeAlerts: effectiveAlerts,
    closedPortals: meta.closed_portals || null,
  });
  const minDepartHr = resolveMinDepartHour(localTime, {
    date: dayObj.date,
    horizonDays: dayObj.horizon_days ?? 0,
  });
  const isTodayCmp = (dayObj.horizon_days ?? 0) === 0;
  const isWkndCmp = String(dayObj.day_kind || '').trim().toLowerCase() === 'weekend' || Boolean(dayObj.is_holiday);
  const opsInfo = opsCtx ? resolveOpsCueForDate(opsCtx, dayObj.date, { isToday: isTodayCmp }) : null;
  const opsClosed = Boolean(opsInfo && opsInfo.advisories.some(isFullResortClosure));
  const resortClosed = Boolean(isToMountain(dir) && opsClosed);
  const goldenWindows = solved.pastWindow || opsClosed
    ? []
    : computeGoldenWindows(hourly, {
        dir,
        liftOpen: liftTiming.liftOpen,
        liftClose: meta.lift_close,
        hasEveningTown: Boolean(meta.has_evening_town),
        hasNightSkiing: Boolean(meta.has_night_skiing),
        parkToLiftMin: liftTiming.parkToLiftMin,
        liftToCarMin: liftTiming.liftToCarMin,
        demandTier: liftTiming.demandTier,
        lotCutoffLocal: liftTiming.lotCutoffLocal,
        opsContext: opsCtx,
        accessProfile: meta.access_profile || null,
        isWeekend: isWkndCmp,
        vmsParkingAlert: isTodayCmp ? (opsCtx?.vms_parking_alert || null) : null,
        minDepartHr,
      });
  const goldenWindowStatus = resolveGoldenWindowStatus({
    dir,
    hourly,
    pastWindow: Boolean(solved.pastWindow),
    resortClosed,
    resortOpsClosed: opsClosed,
    minDepartHr,
    goldenWindows,
    date: {
      key: isTodayCmp ? 'today' : ((dayObj.horizon_days ?? 0) === 1 ? 'tomorrow' : 'outlook'),
      horizonDays: dayObj.horizon_days ?? 0,
      dayKind: dayObj.day_kind,
      isHoliday: Boolean(dayObj.is_holiday),
    },
    resort: {
      liftOpen: liftTiming.liftOpen,
      liftClose: meta.lift_close,
      hasEveningTown: Boolean(meta.has_evening_town),
      hasNightSkiing: Boolean(meta.has_night_skiing),
      parkToLiftMin: liftTiming.parkToLiftMin,
      liftToCarMin: liftTiming.liftToCarMin,
      demandTier: liftTiming.demandTier,
      lotCutoffLocal: liftTiming.lotCutoffLocal,
      opsContext: opsCtx,
      accessProfile: meta.access_profile || null,
    },
  });
  const optHour = resolveDefaultActiveHour({
    hourly,
    bestHour: solved.bestHour,
    pastWindow: Boolean(solved.pastWindow),
    goldenWindows,
    minDepartHr,
    localTime,
    date: { date: dayObj.date, horizonDays: dayObj.horizon_days ?? 0 },
  });
  const optPt = Number.isFinite(optHour) ? resolvePointAtHour(hourly, optHour) : null;
  const bestPt = solved.bestHour !== null ? hourly.find((h) => h.hour === solved.bestHour) || null : null;
  const arriveByRec = arriveByHour !== null
    ? solveArriveBy(hourly, { arriveByHour, confidenceLevel, resortClosed, resortName: meta.name || slug })
    : null;
  return {
    slug,
    meta,
    solved,
    hourly,
    bestPt,
    optHour,
    optPt,
    liftTiming,
    goldenWindows,
    goldenWindowStatus,
    arriveByRec,
    opsInfo,
    opsClosed,
    resortClosed,
    pastWindow: Boolean(solved.pastWindow),
  };
}

const UTF8_ENC = new TextEncoder();
const COMPARE_MAX_BYTES = 7168;

function byteLen(val) {
  return UTF8_ENC.encode(JSON.stringify(val)).length;
}

function compactShortUrl(urlStr) {
  const m = /^([^?]+)\?to=([^&]+)&dir=([^&]+)&at=([^&]+)(?:&date=([^&]+))?(?:&.*)?$/.exec(String(urlStr || ''));
  return m ? `${m[1]}?${m[2]}/${m[3]}/${m[4]}${m[5] ? `/${m[5]}` : ''}` : String(urlStr || '').replace('&utm_source=mcp', '');
}

function fitComparePayloadBudget(payload, maxBytes = COMPARE_MAX_BYTES) {
  let bytes = byteLen(payload);
  if (bytes <= maxBytes) return payload;
  const rows = Array.isArray(payload.resorts) ? payload.resorts : [];
  const dropKey = (row, key) => {
    if (!(key in row)) return;
    bytes -= UTF8_ENC.encode(`,"${key}":`).length + byteLen(row[key]);
    delete row[key];
  };
  const setVal = (row, key, next) => {
    const prev = byteLen(row[key]);
    row[key] = next;
    bytes += byteLen(next) - prev;
  };
  for (let i = rows.length - 1; i >= 0 && bytes > maxBytes; i--) {
    if (typeof rows[i].caveat === 'string' && rows[i].caveat.length > 72) {
      setVal(rows[i], 'caveat', `${rows[i].caveat.slice(0, 71).trimEnd()}…`);
    }
  }
  for (let i = rows.length - 1; i >= 0 && bytes > maxBytes; i--) {
    dropKey(rows[i], 'events');
  }
  for (let i = rows.length - 1; i >= 0 && bytes > maxBytes; i--) {
    if (Array.isArray(rows[i].advisories)) {
      const kept = rows[i].advisories.filter((a) => a && a.severity !== 'info');
      if (kept.length === 0) dropKey(rows[i], 'advisories');
      else if (kept.length < rows[i].advisories.length) setVal(rows[i], 'advisories', kept);
    }
  }
  for (let i = rows.length - 1; i >= 0 && bytes > maxBytes; i--) {
    if (typeof rows[i].caveat === 'string' && rows[i].caveat.length > 0) setVal(rows[i], 'caveat', '');
  }
  for (let i = rows.length - 1; i >= 0 && bytes > maxBytes; i--) {
    if (Array.isArray(rows[i].advisories) && rows[i].advisories.length > 1) {
      setVal(rows[i], 'advisories', rows[i].advisories.slice(0, 1));
    }
  }
  for (let i = rows.length - 1; i >= 0 && bytes > maxBytes; i--) {
    dropKey(rows[i], 'wind_hold_risk');
  }
  for (let i = rows.length - 1; i >= 3 && bytes > maxBytes; i--) {
    if (rows[i].golden_window_clock) setVal(rows[i], 'golden_window_clock', null);
  }
  for (let i = rows.length - 1; i >= 1 && bytes > maxBytes; i--) {
    if (typeof rows[i].short_url === 'string') {
      const nextUrl = compactShortUrl(rows[i].short_url);
      if (nextUrl.length < rows[i].short_url.length) setVal(rows[i], 'short_url', nextUrl);
    }
  }
  for (let i = rows.length - 1; i >= 1 && bytes > maxBytes; i--) {
    dropKey(rows[i], 'advisories');
  }
  for (let i = Math.min(2, rows.length - 1); i >= 0 && bytes > maxBytes; i--) {
    if (rows[i].golden_window_clock) setVal(rows[i], 'golden_window_clock', null);
  }
  for (let i = rows.length - 1; i >= 3 && bytes > maxBytes; i--) {
    if (typeof rows[i].recommended_route === 'string' && rows[i].recommended_route.length > 0) {
      setVal(rows[i], 'recommended_route', '');
    }
  }
  if (rows[0] && bytes > maxBytes) dropKey(rows[0], 'advisories');
  return payload;
}

export async function executeCompareResorts(
  safeArgs,
  {
    baseUrl = 'https://drive.ski',
    publicBaseUrl = null,
    regionCfg = null,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
  } = {},
) {
  const fetchBase = baseUrl;
  const canonicalBase = publicBaseUrl || baseUrl;
  const activeRegion = regionCfg;

  const dirResolved = resolveMcpDirection(safeArgs.direction, activeRegion);
  const passFilter = resolveMcpEnum(safeArgs.pass, 'pass', VALID_PASSES, null);
  const confidenceLevel = resolveMcpEnum(safeArgs.confidence_level, 'confidence_level', VALID_CONFIDENCE_LEVELS, 'typical');
  const sortBy = resolveMcpEnum(safeArgs.sort_by, 'sort_by', VALID_SORT_BY, 'duration');
  const arriveByHour = resolveMcpArriveBy(safeArgs.arrive_by);

  let resortFilter = null;
  if (safeArgs.resorts !== undefined && safeArgs.resorts !== null) {
    if (!Array.isArray(safeArgs.resorts)) {
      throw new Error('Invalid resorts: expected an array of resort slugs or names.');
    }
    const seen = new Set();
    resortFilter = [];
    for (const item of safeArgs.resorts) {
      const slug = resolveMcpResortSlug(item, activeRegion);
      if (!slug) {
        const validList = [...getRegionResortSlugs(activeRegion)].join(', ');
        throw new Error(`Unknown resort. Valid slugs: ${validList}.`);
      }
      if (!seen.has(slug)) {
        seen.add(slug);
        resortFilter.push(slug);
      }
    }
  }

  const fastOrigin = tryResolveOriginWithoutPlaces(safeArgs.origin, activeRegion);
  const [compareFeed, feeders, places] = await Promise.all([
    fetchJson(fetchBase, 'api/v1/compare.json', fetchImpl, { timeoutMs, cacheTtlS: 120 }),
    fetchJson(fetchBase, 'api/v1/feeders.json', fetchImpl, { timeoutMs, cacheTtlS: 300 }),
    fastOrigin.resolved
      ? Promise.resolve(null)
      : fetchJson(fetchBase, 'api/v1/places.json', fetchImpl, { timeoutMs, cacheTtlS: 300 }).catch(() => null),
  ]);

  const resortMetaMap = isPlainObject(compareFeed?.resorts) ? compareFeed.resorts : {};
  const days = Array.isArray(compareFeed?.days) ? compareFeed.days : [];
  if (Object.keys(resortMetaMap).length === 0 || days.length === 0) {
    throw new Error('Unable to build resort comparison from compare feed.');
  }

  const validDates = Array.isArray(compareFeed.valid_dates) && compareFeed.valid_dates.length > 0
    ? compareFeed.valid_dates
    : days.map((d) => d.date).filter(Boolean);
  const dateResolved = resolveMcpDate(safeArgs.date, compareFeed.local_time || '', validDates);
  const originResolved = fastOrigin.resolved
    ? { geohash: fastOrigin.geohash, fallback: fastOrigin.fallback, note: fastOrigin.note }
    : resolveOriginToGeohash(safeArgs.origin, places, activeRegion);

  const originZone = resolveOriginZone(originResolved.geohash, feeders, activeRegion);
  const feederMap = interpFeeders(feeders, originZone.lat, originZone.lon);
  if (!feederMap) {
    throw new Error('Unable to interpolate regional feeder grid.');
  }

  let slugs = resortFilter ? resortFilter.filter((s) => Boolean(resortMetaMap[s])) : Object.keys(resortMetaMap);
  if (passFilter) {
    slugs = slugs.filter((s) => {
      const passes = Array.isArray(resortMetaMap[s]?.passes) ? resortMetaMap[s].passes : [];
      return passes.some((p) => String(p).toLowerCase() === passFilter);
    });
  }

  const resolveCompareAlerts = (slug) => {
    const raw = compareFeed?.active_alerts;
    if (Array.isArray(raw)) return raw;
    if (isPlainObject(raw) && Array.isArray(raw[slug])) return raw[slug];
    return null;
  };
  const feedWbMaxHour = Number.isFinite(compareFeed?.wb_max_hour) ? Number(compareFeed.wb_max_hour) : DEFAULT_WB_MAX_HOUR;
  const approachConnectors = Array.isArray(compareFeed?.approach_connectors) ? compareFeed.approach_connectors : null;
  const approachHours = isPlainObject(compareFeed?.approach_hours) ? compareFeed.approach_hours : null;
  const approachDaysByDate = new Map(
    (Array.isArray(compareFeed?.approach_days) ? compareFeed.approach_days : [])
      .filter((d) => d && d.date)
      .map((d) => [String(d.date), d]),
  );
  const approachDayFor = (d) => (d?.date ? approachDaysByDate.get(String(d.date)) || null : null);
  const baseSolveOpts = {
    dir: dirResolved.dir,
    arriveByHour,
    confidenceLevel,
    wbMaxHour: feedWbMaxHour,
    approachConnectors,
    approachHours,
  };
  const day0Cache = new Map();
  let dayObj;
  if (dateResolved.dateIso) {
    dayObj = days.find((d) => d.date === dateResolved.dateIso) || days[0];
  } else {
    dayObj = days[0];
    if (days.length > 1 && slugs.length > 0) {
      let allPastToday = true;
      for (const s of slugs) {
        const probed = solveCompareResortOnDay(
          s,
          resortMetaMap[s],
          days[0],
          days[0].resorts?.[s],
          feederMap,
          compareFeed.local_time || '',
          { ...baseSolveOpts, approachDay: approachDayFor(days[0]), activeAlerts: resolveCompareAlerts(s) },
        );
        day0Cache.set(s, probed);
        if (!probed.pastWindow) allPastToday = false;
      }
      if (allPastToday) dayObj = days[1];
    }
  }
  const reuseDay0 = dayObj === days[0] && day0Cache.size > 0;

  const solvedRows = slugs.map((slug) => {
    const meta = resortMetaMap[slug];
    const res = reuseDay0 && day0Cache.has(slug)
      ? day0Cache.get(slug)
      : solveCompareResortOnDay(
          slug,
          meta,
          dayObj,
          dayObj.resorts?.[slug],
          feederMap,
          compareFeed.local_time || '',
          { ...baseSolveOpts, approachDay: approachDayFor(dayObj), activeAlerts: resolveCompareAlerts(slug) },
        );
    const {
      solved, hourly, bestPt, optHour, optPt, liftTiming, goldenWindows, goldenWindowStatus, arriveByRec, opsInfo, resortClosed,
    } = res;
    const useArriveBy = Boolean(!resortClosed && arriveByRec?.feasible);
    let refPt = optPt || bestPt;
    if (useArriveBy && Number.isFinite(arriveByRec.leave_by_hour) && hourly.length > 0) {
      refPt = resolvePointAtHour(hourly, arriveByRec.leave_by_hour) || refPt;
    }

    const bestDurS = useArriveBy
      ? arriveByRec.expected_duration_s
      : Number.isFinite(bestPt?.durationS)
        ? Math.round(bestPt.durationS)
        : null;
    const bestDurHuman = useArriveBy
      ? arriveByRec.expected_duration_human
      : bestPt?.durationHuman || (Number.isFinite(bestDurS) ? formatDurationHuman(bestDurS) : null);
    const optDurS = useArriveBy
      ? arriveByRec.expected_duration_s
      : Number.isFinite(optPt?.durationS)
        ? Math.round(optPt.durationS)
        : bestDurS;
    const optDurHuman = useArriveBy
      ? arriveByRec.expected_duration_human
      : optPt?.durationHuman || bestDurHuman;
    const { lowS, highS } = bandBounds(refPt);
    const delayMin = Number.isFinite(refPt?.delayMin) ? Math.round(refPt.delayMin) : null;
    const corridorRaw = meta.live_corridor_status;
    const corridorStatus =
      typeof corridorRaw === 'string'
        ? corridorRaw
        : isPlainObject(corridorRaw)
          ? resolveLiveCompass(
              corridorRaw,
              dirResolved.dir,
              solved?.winningCompass,
              meta.corridor_id,
              activeRegion,
              meta.trip_directions || null,
            ) ?? null
          : null;
    const dayEvents = opsInfo ? opsInfo.events.map((e) => String(e.title)).slice(0, 2) : [];
    const dayAdvs = opsInfo ? opsInfo.advisories.slice(0, 2).map((a) => ({ category: a.category, severity: a.severity })) : [];
    const effVerdict = resortClosed && !solved?.pastWindow ? 'DONT_GO' : (solved?.verdict || 'WINDOW_PASSED');
    const isOpen = Boolean(solved && !solved.pastWindow && !bestPt?.closed && !resortClosed);
    const tier = arriveByHour !== null
      ? (useArriveBy && !resortClosed ? 0 : isOpen ? 1 : 2)
      : isOpen ? 0 : (bestPt?.closed || resortClosed) ? 1 : 2;

    return {
      _tier: tier,
      slug,
      name: String(meta.name || slug),
      passes: Array.isArray(meta.passes) ? meta.passes : [],
      verdict: effVerdict,
      lift_open: liftTiming?.liftOpen || String(meta.lift_open || ''),
      lift_close: String(meta.lift_close || ''),
      best_hour: Number.isFinite(solved?.bestHour) ? Math.round(solved.bestHour) : null,
      best_duration_s: bestDurS,
      best_duration_human: bestDurHuman,
      optimal_depart_hour: Number.isFinite(optHour) ? optHour : null,
      optimal_depart_local: Number.isFinite(optHour) ? formatDecimalClock(optHour) : null,
      optimal_duration_s: optDurS,
      optimal_duration_human: optDurHuman,
      low_s: lowS,
      high_s: highS,
      delay_min: delayMin,
      recommended_route: (useArriveBy ? arriveByRec.route : optPt?.route || solved?.recommendedRoute) || '',
      corridor_status: corridorStatus,
      data_quality: String(meta.data_quality || 'high'),
      caveat: String(meta.caveat || ''),
      confidence_pct: Math.round(solved?.confidencePct ?? 50),
      golden_window_status: resortClosed ? 'none' : (goldenWindowStatus || 'none'),
      golden_window_clock:
        !resortClosed && Array.isArray(goldenWindows) && goldenWindows.length > 0
          ? goldenWindows.map((w) => w.windowLabel || formatWindowRangeLabel(w.startHr, w.endHr, { closing: w.status === 'closing' })).join(' / ')
          : null,
      arrive_by_leave_clock: !resortClosed && arriveByRec?.feasible ? arriveByRec.leave_by_clock : null,
      ...(dayEvents.length > 0 ? { events: dayEvents } : {}),
      ...(dayAdvs.length > 0 ? { advisories: dayAdvs } : {}),
      ...(opsInfo && opsInfo.windRisk !== 'NONE' ? { wind_hold_risk: opsInfo.windRisk } : {}),
      short_url: buildShortUrl(slug, dirResolved.dir, originZone.geohash, dayObj.date, (dayObj.horizon_days ?? 0) >= 2, canonicalBase),
    };
  });

  solvedRows.sort((a, b) => {
    if (a._tier !== b._tier) return a._tier - b._tier;
    const durA = Number.isFinite(a.best_duration_s) ? a.best_duration_s : Infinity;
    const durB = Number.isFinite(b.best_duration_s) ? b.best_duration_s : Infinity;
    if (sortBy === 'delay') {
      const delA = Number.isFinite(a.delay_min) ? a.delay_min : Infinity;
      const delB = Number.isFinite(b.delay_min) ? b.delay_min : Infinity;
      return delA !== delB ? delA - delB : durA - durB;
    }
    if (sortBy === 'confidence') {
      return a.confidence_pct !== b.confidence_pct ? b.confidence_pct - a.confidence_pct : durA - durB;
    }
    return durA - durB;
  });

  const ranked = solvedRows.map(({ _tier, ...row }, idx) => ({ rank: idx + 1, ...row }));
  const topUrl = ranked[0]?.short_url || `${canonicalBase.replace(/\/+$/, '')}/?utm_source=mcp`;
  const summary = buildCompareSummaryMcp({
    originLabel: originZone.displayLabel,
    dayLabel: dayObj.day_label ?? null,
    dir: dirResolved.dir,
    passFilter,
    ranked,
    topUrl,
  });

  return fitComparePayloadBudget({
    summary,
    url: topUrl,
    generated_at_utc: compareFeed.generated_at_utc ?? null,
    local_time: compareFeed.local_time ?? null,
    pass_season: compareFeed.pass_season ?? null,
    origin: {
      label: originZone.displayLabel,
      zone_geohash: originZone.geohash,
      hub_id: originZone.hubId,
    },
    origin_fallback: originResolved.fallback,
    origin_note: originResolved.note,
    date: dayObj.date ?? null,
    day_label: dayObj.day_label ?? null,
    valid_dates: validDates,
    date_fallback: dateResolved.fallback,
    date_note: dateResolved.note,
    direction: dirResolved.dir,
    direction_fallback: dirResolved.fallback,
    direction_note: dirResolved.note,
    pass_filter: passFilter,
    confidence_level: confidenceLevel,
    sort_by: sortBy,
    arrive_by: arriveByHour !== null ? formatDecimalClock(arriveByHour) : null,
    resort_count: ranked.length,
    resorts: ranked,
  });
}
