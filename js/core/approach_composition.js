/**
 * drive.ski - Pure Phase B 2-Stage Compositional Approach Routing Engine
 *
 * Exact JS twin of SkiLLM `scripts/drive_ski_approaches.py`:
 * - Geometric connector selector (no-backtrack + material-coverage + most-upstream per corridor)
 * - Fractional-hour approach sampler with closure-boundary non-interpolation guard
 * - Causal 2-stage composition for outbound (wb/to_mountain) and return (eb/from_mountain)
 * - Replaces static unmodeled gateway candidate whenever >=1 connector survives
 */

import { haversineKm } from '../geohash.js';
import { resolveObservedActual, sampleGatewayRowAtHour } from './observed_actuals.js';
import { isToMountain, resolveDirKey } from './region.js';

export const APPROACH_NO_BACKTRACK_RATIO = 1.06;
export const APPROACH_NO_BACKTRACK_SLACK_M = 4500;
export const APPROACH_CORRIDOR_ENTRY_DIST_WEIGHT = 0.5;
export const APPROACH_MATERIAL_COVERAGE_RATIO = 0.65;
export const APPROACH_CONGESTED_DELAY_MIN = 30;
export const APPROACH_SLOW_DELAY_MIN = 10;
export const APPROACH_REASON_MIN_DELAY_MIN = 10;
export const APPROACH_CONF_SHORT_RANGE_BASE = 80;
export const CATCHMENT_CROSS_DIVIDE_MARGIN_M = 80000;
// Intentional +0.05 slack over SkiLLM's 0.70 OSRM override ratio so 1.38x haversine circuity
// on unanchored northeast-shore basin ZIPs (e.g. Incline 89451 -> Heavenly ~0.737) qualifies,
// while in_basin.bounds strictly fences out outer-catchment metros (Reno/Carson/Placerville).
export const IN_BASIN_DIRECT_DETOUR_RATIO = 0.75;
export const IN_BASIN_ROAD_CIRCUITY = 1.38;
export const IN_BASIN_ROAD_SPEED_MPS = 17.1;
export const IN_BASIN_MIN_BASE_S = 300;
export const IN_BASIN_ANCHOR_SNAP_KM = 5.5;
export const ORIGIN_OVERRIDE_SNAP_KM = 5.5;

const GATEWAY_SHIFT_NEAREST_MIDPOINT = 0.5;
const GATEWAY_SHIFT_REL_INTERIOR_LO = 0.15;
const GATEWAY_SHIFT_REL_INTERIOR_HI = 0.85;
const SECONDS_PER_HOUR = 3600;
const METERS_TO_MILES = 1 / 1609.344;

const REL_TIER_RANK = Object.freeze({ low: 0, moderate: 1, high: 2 });
const REL_TIER_ALIASES = Object.freeze({
  low: 'low', moderate: 'moderate', mod: 'moderate', mid: 'moderate', medium: 'moderate', high: 'high',
});
const CLEAR_APPROACH_REASONS = new Set(['', 'clear approach', 'clear window']);
const CLEAR_MTN_REASONS = new Set(['', 'clear window', 'clear approach', 'live flow']);

function normalizeRelTier(raw) {
  if (typeof raw !== 'string') return null;
  return REL_TIER_ALIASES[raw.trim().toLowerCase()] || null;
}

function worstRelTier(a, b) {
  const ra = normalizeRelTier(a);
  const rb = normalizeRelTier(b);
  if (ra && rb) return REL_TIER_RANK[ra] <= REL_TIER_RANK[rb] ? ra : rb;
  return ra || rb || null;
}

function copyAppRow(row) {
  const out = { ...row };
  if (row.attr && typeof row.attr === 'object') out.attr = { ...row.attr };
  return out;
}

/**
 * Exact JS twin of Python `select_approach_connectors`.
 * Enforces no-backtrack (`localM + c.dist_m <= directM * 1.06 + 4500`),
 * material-coverage (`localM < directM * 0.65`), and keeps only the single
 * best non-backtracking upstream entry per `approach_corridor_id` ranked by
 * `localM + 0.5 * c.dist_m`.
 */
export function selectApproachConnectors(gwId, connectors, feederMap, availableIds = null) {
  if (!gwId || !Array.isArray(connectors) || connectors.length === 0 || !feederMap) return [];
  const direct = feederMap[gwId];
  if (!direct || !Number.isFinite(direct.feederM) || direct.feederM <= 0) return [];
  const directM = direct.feederM;
  const maxTotalM = directM * APPROACH_NO_BACKTRACK_RATIO + APPROACH_NO_BACKTRACK_SLACK_M;
  const maxLocalM = directM * APPROACH_MATERIAL_COVERAGE_RATIO;

  const bestByCorridor = new Map();
  for (const c of connectors) {
    if (!c || c.target_gateway_id !== gwId) continue;
    const cid = String(c.id || '');
    if (!cid || (availableIds && !availableIds.has(cid))) continue;
    const local = feederMap[c.entry_id];
    const distM = Number(c.dist_m);
    if (!local || !Number.isFinite(local.feederS) || !Number.isFinite(local.feederM)) continue;
    if (local.feederS < 0 || local.feederM < 0 || !Number.isFinite(distM) || distM <= 0) continue;
    const localM = local.feederM;
    if (localM + distM > maxTotalM || localM >= maxLocalM) continue;

    const corId = String(c.approach_corridor_id || cid);
    const score = localM + APPROACH_CORRIDOR_ENTRY_DIST_WEIGHT * distM;
    const prev = bestByCorridor.get(corId);
    const beats =
      !prev ||
      score < prev.score ||
      (score === prev.score && localM < prev.localM) ||
      (score === prev.score && localM === prev.localM && distM > prev.distM) ||
      (score === prev.score && localM === prev.localM && distM === prev.distM && cid < prev.cid);
    if (beats) bestByCorridor.set(corId, { score, localM, distM, cid, conn: c });
  }

  return [...bestByCorridor.keys()].sort().map((k) => bestByCorridor.get(k).conn);
}

function resolveGatewaySideMap(feederMap, gatewaySides = null) {
  const sideMap = new Map();
  if (feederMap && typeof feederMap === 'object') {
    for (const [gwId, entry] of Object.entries(feederMap)) {
      const raw = entry?.catchmentSide ?? entry?.catchment_side;
      if (typeof raw === 'string' && raw.trim()) sideMap.set(gwId, raw.trim().toLowerCase());
    }
  }
  if (gatewaySides && typeof gatewaySides === 'object') {
    for (const [gwId, raw] of Object.entries(gatewaySides)) {
      if (typeof raw === 'string' && raw.trim()) sideMap.set(gwId, raw.trim().toLowerCase());
    }
  }
  return sideMap;
}

/**
 * Exact JS twin of Python `classify_origin_catchment_side`.
 * Classifies origin side from unambiguous surviving approach connectors or
 * >= 80 km nearest-side advantage across gateways declaring `catchment_side`.
 */
export function classifyOriginCatchmentSide({
  gatewayIds,
  feederMap,
  connectors = [],
  availableIds = null,
  gatewaySides = null,
}) {
  if (!feederMap || typeof feederMap !== 'object') return null;
  const sideMap = resolveGatewaySideMap(feederMap, gatewaySides);
  if (new Set(sideMap.values()).size < 2) return null;

  if (Array.isArray(connectors) && connectors.length > 0 && availableIds && availableIds.size > 0) {
    const connSides = new Set();
    for (const gwId of gatewayIds || []) {
      const side = sideMap.get(gwId);
      if (side && selectApproachConnectors(gwId, connectors, feederMap, availableIds).length > 0) {
        connSides.add(side);
      }
    }
    if (connSides.size === 1) return [...connSides][0];
  }

  const minBySide = new Map();
  for (const [gwId, side] of sideMap.entries()) {
    const fm = feederMap[gwId]?.feederM;
    if (!Number.isFinite(fm) || fm <= 0) continue;
    const prev = minBySide.get(side);
    if (prev === undefined || fm < prev) minBySide.set(side, fm);
  }
  if (minBySide.size >= 2) {
    const ranked = [...minBySide.entries()].sort((a, b) => a[1] - b[1] || a[0].localeCompare(b[0]));
    if (ranked[0][1] + CATCHMENT_CROSS_DIVIDE_MARGIN_M < ranked[1][1]) {
      return ranked[0][0];
    }
  }
  return null;
}

/**
 * Exact JS twin of Python `filter_gateways_by_catchment_side` (fail-safe non-empty).
 */
export function filterGatewayIdsByCatchmentSide({
  gatewayIds,
  feederMap,
  connectors = [],
  availableIds = null,
  gatewaySides = null,
}) {
  const ids = Array.isArray(gatewayIds) ? [...gatewayIds] : [];
  const originSide = classifyOriginCatchmentSide({ gatewayIds: ids, feederMap, connectors, availableIds, gatewaySides });
  if (!originSide) return ids;
  const sideMap = resolveGatewaySideMap(feederMap, gatewaySides);
  const kept = ids.filter((gwId) => {
    const side = sideMap.get(gwId);
    return !side || side === originSide;
  });
  return kept.length > 0 ? kept : ids;
}

/**
 * Sample an approach connector's hourly series at fractional clock `targetHour`,
 * preserving closure-boundary non-interpolation and conservative reliability.
 */
export function sampleApproachRowAtHour(appRows, targetHour) {
  if (!Array.isArray(appRows) || appRows.length === 0 || !Number.isFinite(targetHour)) return null;
  const byH = new Map();
  for (const r of appRows) {
    if (r && Number.isFinite(r.h) && !byH.has(r.h)) byH.set(r.h, r);
  }
  if (byH.size === 0) return null;
  const ordered = [...byH.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
  const t = Math.max(ordered[0].h, Math.min(ordered[ordered.length - 1].h, Number(targetHour)));
  let lo = ordered[0];
  let hi = ordered[ordered.length - 1];
  for (const r of ordered) {
    if (r.h <= t) lo = r;
    if (r.h >= t) {
      hi = r;
      break;
    }
  }
  const span = hi.h - lo.h;
  const frac = span > 0 ? (t - lo.h) / span : 0;
  const nearest = frac <= GATEWAY_SHIFT_NEAREST_MIDPOINT ? lo : hi;
  if (span <= 0 || frac <= 1e-9 || frac >= 1 - 1e-9 || Boolean(lo.cl) !== Boolean(hi.cl)) {
    return copyAppRow(nearest);
  }

  const lerpR = (a, b) => Math.round(a + frac * (b - a));
  const loDur = Number(lo.dur_s);
  const hiDur = Number(hi.dur_s);
  const loLo = Number.isFinite(lo.lo_s) ? lo.lo_s : loDur;
  const hiLo = Number.isFinite(hi.lo_s) ? hi.lo_s : hiDur;
  const loHi = Number.isFinite(lo.hi_s) ? lo.hi_s : loDur;
  const hiHi = Number.isFinite(hi.hi_s) ? hi.hi_s : hiDur;
  const out = {
    h: nearest.h,
    dur_s: lerpR(loDur, hiDur),
    lo_s: lerpR(loLo, hiLo),
    hi_s: lerpR(loHi, hiHi),
    delay_m: lerpR(Number.isFinite(lo.delay_m) ? lo.delay_m : 0, Number.isFinite(hi.delay_m) ? hi.delay_m : 0),
    cl: Boolean(nearest.cl),
    cf: lerpR(
      Number.isFinite(lo.cf) ? lo.cf : APPROACH_CONF_SHORT_RANGE_BASE,
      Number.isFinite(hi.cf) ? hi.cf : APPROACH_CONF_SHORT_RANGE_BASE,
    ),
    r: nearest.r || '',
  };
  const la = lo.attr && typeof lo.attr === 'object' ? lo.attr : null;
  const ha = hi.attr && typeof hi.attr === 'object' ? hi.attr : null;
  if (la || ha) {
    out.attr = {
      t: lerpR(Number(la?.t || 0), Number(ha?.t || 0)),
      l: lerpR(Number(la?.l || 0), Number(ha?.l || 0)),
    };
  }
  let relVal = nearest.rel;
  if (frac > GATEWAY_SHIFT_REL_INTERIOR_LO && frac < GATEWAY_SHIFT_REL_INTERIOR_HI) {
    const worst = worstRelTier(lo.rel, hi.rel);
    if (worst) relVal = worst;
  }
  if (relVal !== undefined) out.rel = relVal;
  return out;
}

/**
 * Combine urban approach congestion/closure reason with mountain snow/chain reason.
 */
export function combineApproachAndMountainReason(appRow, mtnRow) {
  const appR = String(appRow?.r || '').trim();
  const mtnR = String(mtnRow?.r || '').trim();
  const appCl = Boolean(appRow?.cl);
  const appDm = Number.isFinite(appRow?.delay_m) ? appRow.delay_m : 0;
  if (!appCl && appDm < APPROACH_REASON_MIN_DELAY_MIN) return mtnR;

  const appPart = appR && !CLEAR_APPROACH_REASONS.has(appR.toLowerCase())
    ? appR
    : (appCl ? 'approach closure' : 'urban congestion');
  const mtnPart = mtnR && !CLEAR_MTN_REASONS.has(mtnR.toLowerCase()) ? mtnR : '';
  if (appPart && mtnPart) {
    if (mtnPart.toLowerCase().includes(appPart.toLowerCase())) return mtnPart;
    if (appPart.toLowerCase().includes(mtnPart.toLowerCase())) return appPart;
    return `${appPart}, ${mtnPart}`;
  }
  return appPart || mtnPart || 'clear window';
}

/**
 * Compose one 2-stage door-to-door candidate (`local -> approach -> mountain` WB,
 * `mountain -> approach -> local` EB) matching Python `compose_two_stage_candidate`.
 */
export function composeTwoStageCandidate({
  hr,
  departPast,
  goingUp,
  gwId,
  gwBlock,
  gwCompass,
  departRow,
  connector,
  appRows,
  localS,
  localM,
  shortRouteLabelFn,
  normalizeAttrFn,
  formatDurationHumanFn,
  dir,
  evalRows,
  feedNowMin,
}) {
  let appRow;
  let mtnRow;
  if (goingUp) {
    const tApp = hr + localS / SECONDS_PER_HOUR;
    appRow = sampleApproachRowAtHour(appRows, tApp);
    if (!appRow) return null;
    const tMtn = tApp + appRow.dur_s / SECONDS_PER_HOUR;
    mtnRow = sampleGatewayRowAtHour(gwBlock, tMtn, departPast);
    if (!mtnRow) return null;
  } else {
    mtnRow = departRow;
    if (!mtnRow) return null;
    const tApp = hr + mtnRow.m_s / SECONDS_PER_HOUR;
    appRow = sampleApproachRowAtHour(appRows, tApp);
    if (!appRow) return null;
  }

  const appDurS = Number(appRow.dur_s);
  const mtnDurS = Number(mtnRow.m_s);
  const totalS = Math.round(localS + appDurS + mtnDurS);
  const rawLoS = Math.round(localS + (Number.isFinite(appRow.lo_s) ? appRow.lo_s : appDurS) + (Number.isFinite(mtnRow.lo_s) ? mtnRow.lo_s : mtnDurS));
  const rawHiS = Math.round(localS + (Number.isFinite(appRow.hi_s) ? appRow.hi_s : appDurS) + (Number.isFinite(mtnRow.hi_s) ? mtnRow.hi_s : mtnDurS));
  const loS = Math.min(totalS, rawLoS);
  const hiS = Math.max(totalS, rawHiS);

  const delayMin = (Number.isFinite(appRow.delay_m) ? appRow.delay_m : 0) + (Number.isFinite(mtnRow.d_m) ? mtnRow.d_m : 0);
  const closed = Boolean(appRow.cl || mtnRow.cl);
  const mtnSt = String(mtnRow.st || 'OPEN').toUpperCase();
  const status = closed
    ? 'CLOSED'
    : (delayMin >= APPROACH_CONGESTED_DELAY_MIN || mtnSt === 'CONGESTED')
      ? 'CONGESTED'
      : (delayMin >= APPROACH_SLOW_DELAY_MIN || mtnSt === 'SLOW')
        ? 'SLOW'
        : 'OPEN';

  const appAttr = appRow.attr && typeof appRow.attr === 'object' ? appRow.attr : {};
  const mtnAttr = mtnRow.attr && typeof mtnRow.attr === 'object' ? mtnRow.attr : {};
  const attr = normalizeAttrFn({
    t: Number(appAttr.t || 0) + Number(mtnAttr.t ?? mtnAttr.traffic ?? 0),
    w: Number(mtnAttr.w ?? mtnAttr.weather ?? 0),
    l: Number(appAttr.l || 0) + Number(mtnAttr.l ?? mtnAttr.live ?? 0),
  });
  const gwRoute = String(gwBlock.route || gwId);
  const connShort = String(connector.short || '').trim();
  const route = connShort ? `${connShort} -> ${gwRoute}` : gwRoute;
  const routeShort = connShort ? `${connShort} -> ${shortRouteLabelFn(gwRoute)}` : shortRouteLabelFn(gwRoute);

  const compositeFeederS = localS + appDurS;
  const obs = resolveObservedActual({
    dir,
    hour: hr,
    feederS: compositeFeederS,
    row: departRow,
    obsBins: gwBlock.obs_bins || null,
    evalRows: goingUp ? evalRows : null,
    feedNowMin,
  });

  return {
    gateway: `${gwId}:${connector.id}`,
    targetGateway: gwId,
    connectorId: String(connector.id),
    gatewayRoute: gwRoute,
    compass: gwCompass,
    route,
    routeShort,
    totalS,
    durationHuman: formatDurationHumanFn(totalS),
    loS,
    hiS,
    distMi: Number(((localM + Number(connector.dist_m || 0) + Number(gwBlock.dist_m || 0)) * METERS_TO_MILES).toFixed(1)),
    delayMin,
    status,
    closed,
    confidence: Math.min(
      Number.isFinite(appRow.cf) ? appRow.cf : APPROACH_CONF_SHORT_RANGE_BASE,
      Number.isFinite(mtnRow.cf) ? mtnRow.cf : 50,
    ),
    rel: worstRelTier(appRow.rel, mtnRow.rel),
    attr,
    snowMmH: mtnRow.sn ?? 0,
    tempC: Number.isFinite(mtnRow.tc) ? mtnRow.tc : null,
    reason: combineApproachAndMountainReason(appRow, mtnRow),
    past: departPast,
    actualS: obs.actualS,
    actualState: obs.actualState,
    actualCovPct: obs.actualCovPct,
    actualMeanMph: obs.actualMeanMph,
    actualClosed: obs.actualClosed,
    actualScope: obs.actualScope,
    actualSpurPct: obs.actualSpurPct,
  };
}

function resolveDirectCompass(originPt, inBasin, goingUp) {
  const fbTo = typeof inBasin.to_compass === 'string' ? inBasin.to_compass.trim().toLowerCase() : null;
  const fbFrom = typeof inBasin.from_compass === 'string' ? inBasin.from_compass.trim().toLowerCase() : null;
  const oLat = Number(originPt?.lat);
  const oLon = Number(originPt?.lon);
  const rLat = Number(inBasin?.lat);
  const rLon = Number(inBasin?.lon);
  if (![oLat, oLon, rLat, rLon].every(Number.isFinite)) return goingUp ? fbTo : fbFrom;
  const dlat = rLat - oLat;
  const cosLat = Math.max(1e-6, Math.cos((((oLat + rLat) * 0.5) * Math.PI) / 180));
  const dlon = (rLon - oLon) * cosLat;
  if (Math.abs(dlat) < 1e-6 && Math.abs(dlon) < 1e-6) return goingUp ? fbTo : fbFrom;
  const useEw = fbTo === 'eb' || fbTo === 'wb' ? true : fbTo === 'nb' || fbTo === 'sb' ? false : Math.abs(dlon) >= Math.abs(dlat);
  const toC = useEw ? (dlon >= 0 ? 'eb' : 'wb') : (dlat >= 0 ? 'nb' : 'sb');
  const fromC = useEw ? (dlon >= 0 ? 'wb' : 'eb') : (dlat >= 0 ? 'sb' : 'nb');
  return goingUp ? toC : fromC;
}

/**
 * Synthesize direct in-basin local-road candidates matching Python
 * `build_in_basin_direct_candidate` when origin lies inside `resortMeta.in_basin.bounds`.
 */
export function buildInBasinLocalCandidates({
  dirRoutes,
  routeDay,
  dir,
  feederMap,
  resortMeta,
  originPt,
  formatDurationHumanFn,
}) {
  const inBasin = resortMeta?.in_basin;
  const localRows = resolveDirKey(routeDay?.local, dir);
  if (!inBasin || !Array.isArray(localRows) || localRows.length === 0 || !originPt) return [];
  const oLat = Number(originPt.lat);
  const oLon = Number(originPt.lon);
  const b = inBasin.bounds;
  if (
    !b ||
    ![oLat, oLon, b.lat_min, b.lat_max, b.lon_min, b.lon_max, inBasin.lat, inBasin.lon].every((v) =>
      Number.isFinite(Number(v)),
    )
  ) {
    return [];
  }
  if (oLat < Number(b.lat_min) || oLat > Number(b.lat_max) || oLon < Number(b.lon_min) || oLon > Number(b.lon_max)) {
    return [];
  }

  let directDistM = null;
  let directBaseS = null;
  const anchors = Array.isArray(inBasin.anchors) ? inBasin.anchors : [];
  let bestAnchor = null;
  for (const a of anchors) {
    if (!a || ![a.lat, a.lon, a.dist_m, a.base_s].every((v) => Number.isFinite(Number(v)))) continue;
    const dKm = haversineKm(oLat, oLon, Number(a.lat), Number(a.lon));
    if (dKm <= IN_BASIN_ANCHOR_SNAP_KM && (!bestAnchor || dKm < bestAnchor.dKm)) {
      bestAnchor = { dKm, distM: Number(a.dist_m), baseS: Number(a.base_s) };
    }
  }
  if (bestAnchor && bestAnchor.distM > 0 && bestAnchor.baseS > 0) {
    directDistM = bestAnchor.distM;
    directBaseS = bestAnchor.baseS;
  } else {
    const hvM = haversineKm(oLat, oLon, Number(inBasin.lat), Number(inBasin.lon)) * 1000;
    directDistM = Math.round(hvM * IN_BASIN_ROAD_CIRCUITY);
    directBaseS = Math.max(IN_BASIN_MIN_BASE_S, Math.round(directDistM / IN_BASIN_ROAD_SPEED_MPS));
  }
  if (!Number.isFinite(directDistM) || directDistM < 0 || !Number.isFinite(directBaseS) || directBaseS <= 0) return [];

  const refDistM = Number(inBasin.ref_dist_m || 0);
  const refBaseS = Number(inBasin.ref_base_s || 0);
  const gwTotals = [];
  for (const [gwId, gwBlock] of Object.entries(dirRoutes || {})) {
    const fm = feederMap?.[gwId]?.feederM;
    const gd = Number(gwBlock?.dist_m) > 0 ? Number(gwBlock.dist_m) : Number(inBasin?.gw_dists?.[gwId] || 0);
    if (Number.isFinite(fm) && gd > 0) gwTotals.push(fm + gd);
  }
  const insideLeg = refDistM > 0 && refBaseS > 0 && (directDistM < refDistM || directBaseS < refBaseS);
  const insideRing = gwTotals.length > 0 && directDistM < IN_BASIN_DIRECT_DETOUR_RATIO * Math.min(...gwTotals);
  if (!insideLeg && !insideRing) return [];

  const goingUp = isToMountain(dir);
  const compass = resolveDirectCompass(originPt, inBasin, goingUp);
  const trunkCompass = goingUp
    ? (typeof inBasin.to_compass === 'string' ? inBasin.to_compass.trim().toLowerCase() : null)
    : (typeof inBasin.from_compass === 'string' ? inBasin.from_compass.trim().toLowerCase() : null);
  const keepSpur = Boolean(inBasin.is_spur && (!compass || !trunkCompass || compass === trunkCompass));
  const scale = refDistM > 0 ? Math.min(1.0, directDistM / refDistM) : 1.0;
  const routeLbl = String(inBasin.route || 'Local Direct');
  const distMi = Number((directDistM * METERS_TO_MILES).toFixed(1));

  const out = [];
  for (const lrow of localRows) {
    if (!lrow || !Number.isFinite(lrow.h)) continue;
    const useSpur = keepSpur && Number.isFinite(lrow.sp_d_s);
    const unitDelayS = useSpur ? Number(lrow.sp_d_s) : Number(lrow.d_s || 0);
    const unitLoDS = useSpur && Number.isFinite(lrow.sp_lo_d_s) ? Number(lrow.sp_lo_d_s) : Number(lrow.lo_d_s || 0);
    const unitHiDS = useSpur && Number.isFinite(lrow.sp_hi_d_s) ? Number(lrow.sp_hi_d_s) : Number(lrow.hi_d_s ?? unitDelayS);
    const closed = useSpur ? Boolean(lrow.sp_cl) : Boolean(lrow.cl);
    const localDelayS = unitDelayS * scale;
    const totalS = Math.round(directBaseS + localDelayS);
    const loR = Number.isFinite(lrow.lo_r) && Number(lrow.lo_r) < 1 ? Number(lrow.lo_r) : 1;
    const rawLoS = loR < 1 ? Math.round(directBaseS * loR) : Math.round(directBaseS + unitLoDS * scale);
    const rawHiS = !keepSpur && Boolean(lrow.cl) ? totalS : Math.round(directBaseS + unitHiDS * scale);
    const delayMin = Math.round(localDelayS / 60);
    const status = useSpur
      ? (lrow.sp_st || (closed ? 'CLOSED' : localDelayS >= 1800 ? 'CONGESTED' : localDelayS >= 300 ? 'SLOW' : 'OPEN'))
      : (localDelayS >= 300 ? 'SLOW' : 'OPEN');
    const reason = useSpur && typeof lrow.sp_r === 'string' ? lrow.sp_r : (typeof lrow.r === 'string' ? lrow.r : '');
    out.push({
      h: Math.round(lrow.h),
      cand: {
        gateway: 'in_basin_local',
        compass,
        route: routeLbl,
        routeShort: routeLbl,
        totalS,
        durationHuman: formatDurationHumanFn(totalS),
        loS: Math.min(totalS, rawLoS),
        hiS: Math.max(totalS, rawHiS),
        distMi,
        delayMin,
        status,
        closed,
        confidence: Number.isFinite(lrow.cf) ? Number(lrow.cf) : 75,
        rel: null,
        attr: null,
        snowMmH: lrow.sn ?? 0,
        tempC: Number.isFinite(lrow.tc) ? lrow.tc : null,
        reason,
        past: Boolean(lrow.past),
        actualS: null,
        actualState: null,
        actualCovPct: null,
        actualMeanMph: null,
        actualClosed: false,
        actualScope: null,
        actualSpurPct: null,
      },
    });
  }
  return out;
}

/**
 * Apply exported outer-catchment `resortMeta.origin_overrides` when origin snaps
 * within ORIGIN_OVERRIDE_SNAP_KM of a configured override hub (exact JS twin of
 * SkiLLM `apply_direct_origin_overrides`, e.g. Reno -> Mt. Rose, Boulder -> Eldora).
 */
export function applyOriginOverrides(feederMap, resortMeta, originPt) {
  const overrides = Array.isArray(resortMeta?.origin_overrides) ? resortMeta.origin_overrides : null;
  if (!overrides || overrides.length === 0 || !feederMap || !originPt) return feederMap;
  const oLat = Number(originPt.lat);
  const oLon = Number(originPt.lon);
  if (!Number.isFinite(oLat) || !Number.isFinite(oLon)) return feederMap;
  let best = null;
  for (const ov of overrides) {
    if (!ov || typeof ov.gw !== 'string' || !feederMap[ov.gw]) continue;
    const lat = Number(ov.lat);
    const lon = Number(ov.lon);
    const fS = Number(ov.f_s);
    const fM = Number(ov.f_m);
    if (![lat, lon, fS, fM].every(Number.isFinite) || fS < 0 || fM < 0) continue;
    const dKm = haversineKm(oLat, oLon, lat, lon);
    if (dKm <= ORIGIN_OVERRIDE_SNAP_KM && (!best || dKm < best.dKm)) {
      best = { dKm, gw: ov.gw, fS, fM };
    }
  }
  if (!best) return feederMap;
  return {
    ...feederMap,
    [best.gw]: {
      ...feederMap[best.gw],
      feederS: best.fS,
      feederM: best.fM,
    },
  };
}

/**
 * Populate hourly door-to-door candidate map across all gateways, replacing any
 * gateway that has >=1 surviving approach connector with its 2-stage composed
 * candidate(s) and falling back cleanly to Phase A otherwise.
 */
export function buildGatewayHourCandidates({
  dirRoutes,
  routeDay,
  dir,
  feederMap,
  approachConnectors,
  feedNowMin,
  shortRouteLabelFn,
  normalizeAttrFn,
  formatDurationHumanFn,
  resortMeta = null,
  originPt = null,
}) {
  const goingUp = isToMountain(dir);
  const connectors = Array.isArray(approachConnectors) ? approachConnectors : [];
  const dirApps = resolveDirKey(routeDay?.approaches, dir) || null;
  const availableIds =
    dirApps && typeof dirApps === 'object'
      ? new Set(Object.entries(dirApps).filter(([, rows]) => Array.isArray(rows) && rows.length > 0).map(([k]) => k))
      : null;

  const byHour = new Map();
  const pushCand = (h, cand) => {
    if (!byHour.has(h)) byHour.set(h, []);
    byHour.get(h).push(cand);
  };

  const effOrigin = originPt || feederMap?._origin || null;
  const effFeederMap = applyOriginOverrides(feederMap, resortMeta, effOrigin);
  if (effOrigin && resortMeta?.in_basin && routeDay?.local) {
    for (const item of buildInBasinLocalCandidates({
      dirRoutes, routeDay, dir, feederMap, resortMeta, originPt: effOrigin, formatDurationHumanFn,
    })) {
      pushCand(item.h, item.cand);
    }
  }

  const activeGwIds = filterGatewayIdsByCatchmentSide({
    gatewayIds: Object.keys(dirRoutes),
    feederMap,
    connectors,
    availableIds,
  });

  for (const gwId of activeGwIds) {
    const gwBlock = dirRoutes[gwId];
    const f = effFeederMap[gwId];
    if (!f || !Array.isArray(gwBlock?.hours)) continue;
    const gwCompass =
      typeof gwBlock.compass === 'string' && gwBlock.compass.trim() ? gwBlock.compass.trim().toLowerCase() : null;
    const evalRows =
      Array.isArray(gwBlock.tail_hours) && gwBlock.tail_hours.length > 0
        ? [...gwBlock.hours, ...gwBlock.tail_hours]
        : gwBlock.hours;

    const selected =
      connectors.length > 0 && availableIds && availableIds.size > 0
        ? selectApproachConnectors(gwId, connectors, effFeederMap, availableIds)
        : [];

    for (const departRow of gwBlock.hours) {
      const departPast = Boolean(departRow.past);
      if (selected.length > 0) {
        let addedComposed = false;
        for (const conn of selected) {
          const local = effFeederMap[conn.entry_id];
          const appRows = dirApps[conn.id];
          if (!local || !Array.isArray(appRows) || appRows.length === 0) continue;
          const composed = composeTwoStageCandidate({
            hr: departRow.h, departPast, goingUp, gwId, gwBlock, gwCompass, departRow,
            connector: conn, appRows, localS: local.feederS, localM: local.feederM,
            shortRouteLabelFn, normalizeAttrFn, formatDurationHumanFn, dir, evalRows, feedNowMin,
          });
          if (composed) {
            pushCand(departRow.h, composed);
            addedComposed = true;
          }
        }
        if (addedComposed) continue;
      }

      const row = goingUp
        ? sampleGatewayRowAtHour(gwBlock, departRow.h + f.feederS / SECONDS_PER_HOUR, departPast)
        : departRow;
      if (!row) continue;
      const totalS = Math.round(f.feederS + row.m_s);
      const obs = resolveObservedActual({
        dir, hour: departRow.h, feederS: f.feederS, row: departRow,
        obsBins: gwBlock.obs_bins || null, evalRows: goingUp ? evalRows : null, feedNowMin,
      });
      pushCand(departRow.h, {
        gateway: gwId,
        compass: gwCompass,
        route: gwBlock.route,
        routeShort: shortRouteLabelFn(gwBlock.route),
        totalS,
        durationHuman: formatDurationHumanFn(totalS),
        loS: Math.round(f.feederS + row.lo_s),
        hiS: Math.round(f.feederS + row.hi_s),
        distMi: Number(((f.feederM + (gwBlock.dist_m || 0)) * METERS_TO_MILES).toFixed(1)),
        delayMin: row.d_m ?? 0,
        status: row.st || 'OPEN',
        closed: Boolean(row.cl),
        confidence: row.cf ?? 50,
        rel: typeof row.rel === 'string' ? row.rel : null,
        attr: normalizeAttrFn(row.attr),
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
  return byHour;
}
