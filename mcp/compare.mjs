/**
 * drive.ski - Multi-Resort Comparison Solver (`compare_resorts`)
 *
 * Reads the compact `/api/v1/compare.json` schema (hoisted
 * `resorts[slug].routes` + ski-day `wb`/`eb` tuple arrays) and solves
 * door-to-door multi-gateway rankings using `/api/v1/feeders.json`.
 */

import {
  getRegionResortSlugs,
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

function tupleToHourRow(row) {
  const dMin = Number.isFinite(row[4]) ? row[4] : 0;
  const closed = Boolean(row[5]);
  return {
    h: Math.round(row[0]),
    m_s: row[1],
    lo_s: Number.isFinite(row[2]) ? row[2] : row[1],
    hi_s: Number.isFinite(row[3]) ? row[3] : row[1],
    d_m: dMin,
    st: closed ? 'CLOSED' : dMin >= 30 ? 'CONGESTED' : dMin >= 10 ? 'SLOW' : 'OPEN',
    cl: closed,
    cf: Number.isFinite(row[6]) ? row[6] : 50,
    past: Boolean(row[7]),
  };
}

function unpackCompareDirBlock(rawBlock, routesMap) {
  if (!isPlainObject(rawBlock)) return null;
  const out = {};
  for (const [gwId, gwVal] of Object.entries(rawBlock)) {
    const rawTuples = Array.isArray(gwVal) ? gwVal : Array.isArray(gwVal?.h) ? gwVal.h : null;
    if (!rawTuples) continue;
    const route = String(
      (isPlainObject(routesMap) && routesMap[gwId]) ||
        (!Array.isArray(gwVal) && (gwVal?.r || gwVal?.route)) ||
        gwId,
    );
    const distM = !Array.isArray(gwVal) && Number.isFinite(gwVal?.dist_m) ? gwVal.dist_m : 0;
    const compass = !Array.isArray(gwVal) && typeof gwVal?.compass === 'string' ? gwVal.compass.trim().toLowerCase() : null;
    const hours = [];
    for (const tuple of rawTuples) {
      if (!Array.isArray(tuple) || tuple.length < 4 || !Number.isFinite(tuple[0]) || !Number.isFinite(tuple[1])) {
        continue;
      }
      hours.push(tupleToHourRow(tuple));
    }
    if (hours.length > 0) {
      const entry = { route, dist_m: distM, hours };
      if (compass) entry.compass = compass;
      out[gwId] = entry;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

export function unpackCompareResortDay(dayObj, resortDayRaw, resortMeta = {}) {
  if (!isPlainObject(resortDayRaw)) return null;
  const routesMap = resortMeta?.routes || {};
  const unpacked = {
    date: dayObj.date,
    day_label: dayObj.day_label,
    day_kind: dayObj.day_kind,
    horizon_days: dayObj.horizon_days ?? 0,
    is_holiday: Boolean(dayObj.is_holiday),
    wb: unpackCompareDirBlock(resortDayRaw.wb, routesMap),
    eb: unpackCompareDirBlock(resortDayRaw.eb, routesMap),
  };
  if (resortDayRaw.to_mountain) unpacked.to_mountain = unpackCompareDirBlock(resortDayRaw.to_mountain, routesMap);
  if (resortDayRaw.from_mountain) unpacked.from_mountain = unpackCompareDirBlock(resortDayRaw.from_mountain, routesMap);
  return unpacked;
}

export function solveCompareResortOnDay(
  slug,
  meta,
  dayObj,
  resortDayRaw,
  feederMap,
  localTime,
  { dir, arriveByHour, confidenceLevel, activeAlerts = null },
) {
  const opsCtx = meta.ops_context || meta.ops_summary || null;
  const effectiveAlerts = meta.active_alerts || dayObj.active_alerts || activeAlerts || null;
  const metaWithOps = meta.ops_context ? meta : (opsCtx ? { ...meta, ops_context: opsCtx } : meta);
  const unpacked = unpackCompareResortDay(dayObj, resortDayRaw, metaWithOps);
  const solved = unpacked
    ? solveAdaptiveRouteDay(unpacked, dir, feederMap, metaWithOps, localTime, effectiveAlerts)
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
  const goldenWindows = solved.pastWindow
    ? []
    : computeGoldenWindows(hourly, {
        dir,
        liftOpen: liftTiming.liftOpen,
        liftClose: meta.lift_close,
        hasEveningTown: Boolean(meta.has_evening_town),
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
  const arriveByRec = arriveByHour !== null ? solveArriveBy(hourly, { arriveByHour, confidenceLevel }) : null;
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
    pastWindow: Boolean(solved.pastWindow),
  };
}

const UTF8_ENC = new TextEncoder();
const COMPARE_MAX_BYTES = 7168;

function fitComparePayloadBudget(payload, maxBytes = COMPARE_MAX_BYTES) {
  const sizeOf = () => UTF8_ENC.encode(JSON.stringify(payload)).length;
  if (sizeOf() <= maxBytes) return payload;
  const rows = Array.isArray(payload.resorts) ? payload.resorts : [];
  for (let i = rows.length - 1; i >= 0 && sizeOf() > maxBytes; i--) {
    if (rows[i].events) delete rows[i].events;
  }
  for (let i = rows.length - 1; i >= 1 && sizeOf() > maxBytes; i--) {
    if (Array.isArray(rows[i].advisories) && rows[i].advisories.length > 1) {
      rows[i].advisories = rows[i].advisories.slice(0, 1);
    }
  }
  for (let i = rows.length - 1; i >= 0 && sizeOf() > maxBytes; i--) {
    if (typeof rows[i].caveat === 'string' && rows[i].caveat.length > 72) {
      rows[i].caveat = `${rows[i].caveat.slice(0, 71).trimEnd()}…`;
    }
  }
  for (let i = rows.length - 1; i >= 1 && sizeOf() > maxBytes; i--) {
    if (rows[i].advisories) delete rows[i].advisories;
  }
  for (let i = rows.length - 1; i >= 0 && sizeOf() > maxBytes; i--) {
    if (rows[i].wind_hold_risk) delete rows[i].wind_hold_risk;
  }
  if (rows[0] && Array.isArray(rows[0].advisories) && rows[0].advisories.length > 1 && sizeOf() > maxBytes) {
    rows[0].advisories = rows[0].advisories.slice(0, 1);
  }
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
  const baseSolveOpts = { dir: dirResolved.dir, arriveByHour, confidenceLevel };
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
          { ...baseSolveOpts, activeAlerts: resolveCompareAlerts(s) },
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
          { ...baseSolveOpts, activeAlerts: resolveCompareAlerts(slug) },
        );
    const {
      solved, hourly, bestPt, optHour, optPt, liftTiming, goldenWindows, goldenWindowStatus, arriveByRec,
    } = res;
    const useArriveBy = Boolean(arriveByRec?.feasible);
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
    const isOpen = Boolean(solved && !solved.pastWindow && !bestPt?.closed);
    const tier = arriveByHour !== null ? (useArriveBy ? 0 : isOpen ? 1 : 2) : isOpen ? 0 : bestPt?.closed ? 1 : 2;

    return {
      _tier: tier,
      slug,
      name: String(meta.name || slug),
      passes: Array.isArray(meta.passes) ? meta.passes : [],
      verdict: solved?.verdict || 'WINDOW_PASSED',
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
      golden_window_status: goldenWindowStatus || 'none',
      golden_window_clock:
        Array.isArray(goldenWindows) && goldenWindows.length > 0
          ? goldenWindows.map((w) => w.windowLabel || formatWindowRangeLabel(w.startHr, w.endHr, { closing: w.status === 'closing' })).join(' / ')
          : null,
      arrive_by_leave_clock: arriveByRec?.feasible ? arriveByRec.leave_by_clock : null,
      ...(() => {
        const opsMeta = meta.ops_summary || meta.ops_context || null;
        if (!opsMeta) return {};
        const opsInfo = resolveOpsCueForDate(opsMeta, dayObj.date, { isToday: dayObj.horizon_days === 0 });
        const dayEvents = opsInfo.events.map((e) => String(e.title)).slice(0, 2);
        const dayAdvs = opsInfo.advisories.slice(0, 2).map((a) => ({ category: a.category, severity: a.severity }));
        return {
          ...(dayEvents.length > 0 ? { events: dayEvents } : {}),
          ...(dayAdvs.length > 0 ? { advisories: dayAdvs } : {}),
          ...(opsInfo.windRisk !== 'NONE' ? { wind_hold_risk: opsInfo.windRisk } : {}),
        };
      })(),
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
