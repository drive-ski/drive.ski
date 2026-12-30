/**
 * drive.ski - Pure Zero-Dependency MCP Tool Core (v2.2 / Protocol 2025-11-25)
 *
 * Shared by both local stdio MCP (mcp/server.mjs) and remote Streamable HTTP
 * Cloudflare Edge Worker MCP (edge/worker.mjs). Reuses
 * ../js/{geohash,view_model,places_search}.js directly so agents and humans
 * receive identical adaptive multi-gateway answers.
 */

import {
  getRegionResortSlugs,
  inferCatchmentId,
  isToMountain,
  normalizeRegionConfig,
} from '../js/core/region.js';
import {
  buildDayOptions,
  buildGoldenWindowSummary,
  buildTripViewModel,
  formatDecimalClock,
  formatWindowRangeLabel,
  resolveDefaultActiveHour,
  resolveDetourNotice,
  resolveFeedFreshness,
  resolveGoldenWindowStatus,
  resolveLotForArrival,
  resolveOpsCueForDate,
  resolvePointAtHour,
  resolveReliabilityTier,
  resolveWindowAlertCue,
  solveArriveBy,
} from '../js/view_model.js';
import {
  VALID_CONFIDENCE_LEVELS,
  VALID_CORRIDORS,
  CORRIDOR_GUIDE_SLUGS,
  FEEDBACK_CATEGORIES,
  VALID_DETAIL_MODES,
  bandBounds,
  buildMcpPrompt,
  buildRegionsRegistryPayload,
  buildShortUrl,
  canonicalPublicBaseUrl,
  clipText,
  inferHostRegionId,
  inferMcpRegionFromArgs,
  inferRegionForResort,
  isPlainObject,
  isReadOnlyMcpUrl,
  isSameMcpEndpoint,
  resolveMcpArriveBy,
  resolveMcpCorridor,
  resolveMcpDate,
  resolveMcpDirection,
  resolveMcpEnum,
  resolveMcpLimit,
  resolveMcpResortSlug,
  resolveOriginToGeohash,
  resolvePinnedRegion,
  resolveToolBaseUrls,
  rpcInvalidParams,
  tryResolveOriginWithoutPlaces,
} from './args.mjs';
import { executeCompareResorts } from './compare.mjs';
import { DEFAULT_UPSTREAM_TIMEOUT_MS, fetchJson } from './http.mjs';
import {
  buildCorridorStatusSummaryMcp, buildDepartureSummaryMcp, buildDriveBreakdownMcp,
  buildListResortsSummaryMcp, buildMcpResortOpsPayload, buildPastMissExplanationMcp, fitDeparturePayloadBudget,
} from './summary.mjs';
import manifest from './manifest.json' with { type: 'json' };

export {
  DEFAULT_UPSTREAM_TIMEOUT_MS, VALID_CORRIDORS, isReadOnlyMcpUrl,
  resolveMcpArriveBy, resolveMcpDate, resolveMcpDirection, resolveMcpResortSlug,
};

export const MCP_PROTOCOL_VERSION = manifest.protocolVersion;
export const SUPPORTED_PROTOCOL_VERSION_LIST = Object.freeze(
  Array.isArray(manifest.supportedProtocolVersions) && manifest.supportedProtocolVersions.length > 0
    ? manifest.supportedProtocolVersions
    : [manifest.protocolVersion],
);
export const SUPPORTED_PROTOCOL_VERSIONS = new Set(SUPPORTED_PROTOCOL_VERSION_LIST);
export const DISCOVERY_TTL_MS = 3600000;
export const SERVER_INFO = manifest.serverInfo;
export const SERVER_INSTRUCTIONS = typeof manifest.instructions === 'string' ? manifest.instructions : '';
export const TOOL_DEFINITIONS = manifest.tools;
export const READONLY_TOOL_DEFINITIONS = Object.freeze(
  TOOL_DEFINITIONS.filter((t) => t?.annotations?.readOnlyHint === true),
);
export const READONLY_SERVER_INSTRUCTIONS = SERVER_INSTRUCTIONS
  .replace(/\s*Call submit_feedback[\s\S]*$/i, '')
  .trim();
const REGIONS_RESOURCE_DEF = Object.freeze({
  uri: 'drive://regions',
  name: 'regions',
  title: 'Supported Drive.Ski Regions',
  description: 'Registry of supported Drive.Ski ski-traffic regions (co, ca) with canonical hosts, resort slugs, corridors, and origin hubs.',
  mimeType: 'application/json',
});
const MANIFEST_RESOURCES = Array.isArray(manifest.resources) ? manifest.resources : [];
export const RESOURCE_DEFINITIONS = MANIFEST_RESOURCES.some((r) => r?.uri === REGIONS_RESOURCE_DEF.uri)
  ? MANIFEST_RESOURCES
  : [...MANIFEST_RESOURCES, REGIONS_RESOURCE_DEF];
export const RESOURCE_TEMPLATE_DEFINITIONS = Array.isArray(manifest.resourceTemplates) ? manifest.resourceTemplates : [];
export const PROMPT_DEFINITIONS = Array.isArray(manifest.prompts) ? manifest.prompts : [];
export const KNOWN_TOOL_NAMES = new Set(TOOL_DEFINITIONS.map((t) => t.name));
export const MAX_MCP_BYTES = 64 * 1024;
export const MAX_MCP_BATCH = 10;

const STATIC_RESOURCE_FEED_MAP = {
  'drive://resorts': 'api/v1/index.json',
  'drive://corridor/live': 'api/v1/live.json',
  'drive://compare/today': 'api/v1/compare.json',
  'drive://receipts': 'api/v1/receipts.json',
};

export function negotiateProtocolVersion(requested) {
  if (typeof requested === 'string') {
    const clean = requested.trim();
    if (SUPPORTED_PROTOCOL_VERSIONS.has(clean)) return clean;
  }
  return MCP_PROTOCOL_VERSION;
}

function compactLiveCorridor(raw) {
  if (!isPlainObject(raw)) return null;
  const out = {};
  const scalarKeys = [
    'status',
    'has_closure',
    'coverage_pct',
    'mean_mph',
    'freshness_s',
    'road_condition',
    'surface_temp_c',
  ];
  for (const k of scalarKeys) {
    if (raw[k] !== undefined) out[k] = raw[k];
  }
  if (isPlainObject(raw.operational_controls)) out.operational_controls = raw.operational_controls;
  if (Array.isArray(raw.blocked_stretches) && raw.blocked_stretches.length > 0) {
    out.blocked_stretches = raw.blocked_stretches.slice(0, 4);
  }
  if (Array.isArray(raw.worst_stretches) && raw.worst_stretches.length > 0) {
    const degraded = raw.worst_stretches.filter((s) => s && s.status !== 'FLOWING');
    out.worst_stretches = degraded.length > 0 ? degraded.slice(0, 4) : raw.worst_stretches.slice(0, 2);
  }
  if (Array.isArray(raw.incidents) && raw.incidents.length > 0) {
    const rankedInc = raw.incidents
      .slice()
      .sort((a, b) => Number(Boolean(b?.is_closure)) - Number(Boolean(a?.is_closure)));
    out.incidents = rankedInc.slice(0, 4).map((inc) => ({
      type: inc?.type ?? null,
      severity: inc?.severity ?? null,
      is_closure: Boolean(inc?.is_closure),
      mp: Number.isFinite(inc?.mp) ? inc.mp : null,
      end_mp: Number.isFinite(inc?.end_mp) ? inc.end_mp : null,
      desc: clipText(inc?.desc || '', 120),
    }));
  }
  return out;
}

function compactAlerts(rawAlerts) {
  if (!Array.isArray(rawAlerts)) return [];
  return rawAlerts.slice(0, 6).map((a) => ({
    event: String(a?.event || 'Weather Alert'),
    headline: clipText(a?.headline || '', 180),
    severity: a?.severity ?? null,
    onset: a?.onset ?? null,
    ends: a?.ends ?? a?.expires ?? null,
  }));
}

async function loadRegionContextIfNeeded({ baseUrl, regionId, fetchImpl, timeoutMs }) {
  if (!regionId || regionId === 'co') return null;
  let idx;
  try {
    idx = await fetchJson(baseUrl, 'api/v1/index.json', fetchImpl, { timeoutMs, cacheTtlS: 120 });
  } catch {
    throw new Error(`Region "${regionId}" catalog unavailable.`);
  }
  if (!idx?.region) {
    throw new Error(`Region "${regionId}" catalog unavailable.`);
  }
  return normalizeRegionConfig(idx.region, idx.hubs || null, idx.resorts || null);
}

async function executeListResorts({ baseUrl, publicBaseUrl, fetchImpl, timeoutMs }) {
  const idx = await fetchJson(baseUrl, 'api/v1/index.json', fetchImpl, { timeoutMs, cacheTtlS: 120 });
  const rawResorts = Array.isArray(idx?.resorts) ? idx.resorts : [];
  const canonicalUrl = `${publicBaseUrl.replace(/\/+$/, '')}/?utm_source=mcp`;
  return {
    generated_at_utc: idx?.generated_at_utc ?? null, local_time: idx?.local_time ?? null,
    url: canonicalUrl, summary: buildListResortsSummaryMcp(rawResorts, canonicalUrl),
    live_endpoint: idx?.endpoints?.live ?? `${publicBaseUrl}/api/v1/live.json`,
    compare_endpoint: idx?.endpoints?.compare ?? `${publicBaseUrl}/api/v1/compare.json`,
    resorts: rawResorts.map((r) => ({
      slug: String(r?.slug || ''),
      name: String(r?.name || ''),
      corridor_id: r?.corridor_id ?? null,
      resort_type: r?.resort_type ?? null,
      lift_open: r?.lift_open ?? null,
      lift_close: r?.lift_close ?? null,
      data_quality: r?.data_quality ?? null,
      passes: Array.isArray(r?.passes) ? r.passes : [],
      pass_season: r?.pass_season ?? idx?.pass_season ?? null,
      endpoint: r?.endpoint ?? (r?.slug ? `${publicBaseUrl}/api/v1/resorts/${r.slug}.json` : null),
    })),
    hubs: Array.isArray(idx?.hubs) ? idx.hubs : [],
    corridor_status_summary: isPlainObject(idx?.corridor_status_summary) ? idx.corridor_status_summary : {},
  };
}

async function executeCorridorStatus(safeArgs, { baseUrl, publicBaseUrl = 'https://drive.ski', regionCfg = null, fetchImpl, timeoutMs }) {
  let filter = null;
  if (!regionCfg) {
    filter = resolveMcpCorridor(safeArgs.corridor);
  }
  const live = await fetchJson(baseUrl, 'api/v1/live.json', fetchImpl, { timeoutMs, cacheTtlS: 120 });
  const allCorridors = isPlainObject(live?.corridors) ? live.corridors : {};
  if (regionCfg) {
    const liveKeys = Object.keys(allCorridors);
    filter = resolveMcpCorridor(safeArgs.corridor, liveKeys.length > 0 ? liveKeys : null, regionCfg);
  }
  const corridors = filter ? (allCorridors[filter] ? { [filter]: allCorridors[filter] } : {}) : allCorridors;
  const cleanRoot = publicBaseUrl.replace(/\/+$/, '');
  const guideSlug = filter ? CORRIDOR_GUIDE_SLUGS[filter] : null;
  const canonicalUrl = guideSlug ? `${cleanRoot}/corridors/${guideSlug}/?utm_source=mcp` : `${cleanRoot}/?utm_source=mcp`;
  return {
    generated_at_utc: live?.generated_at_utc ?? null, local_time: live?.local_time ?? null,
    url: canonicalUrl, summary: buildCorridorStatusSummaryMcp(corridors, canonicalUrl),
    corridor_filter: filter,
    corridors,
    active_alerts: Array.isArray(live?.active_alerts) ? live.active_alerts : [],
  };
}

async function executeAccuracyReceipts(safeArgs, { baseUrl, publicBaseUrl = 'https://drive.ski', fetchImpl, timeoutMs }) {
  const detail = resolveMcpEnum(safeArgs.detail, 'detail', VALID_DETAIL_MODES, 'summary');
  const limit = resolveMcpLimit(safeArgs.limit, detail === 'full' ? 50 : 5, 1, 50);
  const receipts = await fetchJson(baseUrl, 'api/v1/receipts.json', fetchImpl, { timeoutMs, cacheTtlS: 120 });

  const rawGraded = Array.isArray(receipts?.graded_receipts) ? receipts.graded_receipts : [];
  const rawPending = Array.isArray(receipts?.pending_calls) ? receipts.pending_calls : [];
  const rawDaily = Array.isArray(receipts?.daily_summaries) ? receipts.daily_summaries : [];
  const rawHourlyPm = Array.isArray(receipts?.hourly_postmortems) ? receipts.hourly_postmortems : [];

  const baseOut = {
    generated_at_utc: receipts?.generated_at_utc ?? null,
    local_time: receipts?.local_time ?? null,
    url: `${publicBaseUrl.replace(/\/+$/, '')}/?utm_source=mcp`,
    detail,
    limit,
    total_graded_count: rawGraded.length,
    total_hourly_postmortem_count: rawHourlyPm.length,
    summary: isPlainObject(receipts?.summary) ? receipts.summary : {},
    horizon_summary: isPlainObject(receipts?.horizon_summary) ? receipts.horizon_summary : {},
    closure_scorecard: isPlainObject(receipts?.closure_scorecard) ? receipts.closure_scorecard : {},
    baseline_benchmark: isPlainObject(receipts?.baseline_benchmark) ? receipts.baseline_benchmark : null,
    self_improvement: isPlainObject(receipts?.self_improvement) ? receipts.self_improvement : null,
  };

  if (detail === 'full') {
    return {
      ...baseOut,
      daily_summaries: rawDaily,
      pending_calls: rawPending,
      graded_receipts: rawGraded.slice(0, limit),
      hourly_postmortems: rawHourlyPm.slice(0, limit),
    };
  }

  const rawSi = isPlainObject(receipts?.self_improvement) ? receipts.self_improvement : null;
  const summarySi = rawSi
    ? {
        model_rev: rawSi.model_rev ?? null,
        cal_rev: rawSi.loop1_calibration?.cal_rev ?? null,
        open_structural_issues: rawSi.loop2_triage?.open_structural_issues ?? 0,
      }
    : null;

  return {
    ...baseOut,
    self_improvement: summarySi,
    daily_summaries: rawDaily.slice(0, limit).map((d) => ({
      date: d?.date ?? null,
      label: d?.label ?? null,
      sentence: d?.sentence ?? null,
    })),
    pending_calls: rawPending.slice(0, limit).map((p) => ({
      target_date: p?.target_date ?? null,
      label: p?.label ?? null,
      best_window: p?.best_window ?? null,
      predicted_trunk_human: p?.predicted_trunk_human ?? null,
      confidence: Number.isFinite(p?.confidence) ? p.confidence : null,
      verdict: p?.verdict ?? null,
    })),
    graded_receipts: rawGraded.slice(0, limit).map((g) => ({
      target_date: g?.target_date ?? null,
      label: g?.label ?? null,
      horizon: g?.horizon ?? null,
      best_window: g?.best_window ?? null,
      predicted_trunk_human: g?.predicted_trunk_human ?? null,
      actual_trunk_human: g?.actual_trunk_human ?? null,
      error_min: Number.isFinite(g?.error_min) ? g.error_min : null,
      hit_within_15m: typeof g?.hit_within_15m === 'boolean' ? g.hit_within_15m : null,
      predicted_closed: Boolean(g?.predicted_closed),
      actual_closed: Boolean(g?.actual_closed),
      confidence: Number.isFinite(g?.confidence) ? g.confidence : null,
      cause_code: g?.postmortem?.cause_code ?? null,
    })),
  };
}

async function executeSkiDeparture(safeArgs, { baseUrl, publicBaseUrl, regionCfg = null, fetchImpl, timeoutMs, nowMs }) {
  const slug = resolveMcpResortSlug(safeArgs.resort, regionCfg);
  if (!slug) {
    const validList = [...getRegionResortSlugs(regionCfg)].join(', ');
    throw new Error(`Unknown resort. Valid slugs: ${validList}.`);
  }
  const arriveByHour = resolveMcpArriveBy(safeArgs.arrive_by);
  const confidenceLevel = resolveMcpEnum(safeArgs.confidence_level, 'confidence_level', VALID_CONFIDENCE_LEVELS, 'typical');

  const fastOrigin = tryResolveOriginWithoutPlaces(safeArgs.origin, regionCfg);
  const [resortFeed, feeders, places] = await Promise.all([
    fetchJson(baseUrl, `api/v1/resorts/${slug}.json`, fetchImpl, { timeoutMs, cacheTtlS: 120 }),
    fetchJson(baseUrl, 'api/v1/feeders.json', fetchImpl, { timeoutMs, cacheTtlS: 300 }).catch(() => null),
    fastOrigin.resolved
      ? Promise.resolve(null)
      : fetchJson(baseUrl, 'api/v1/places.json', fetchImpl, { timeoutMs, cacheTtlS: 300 }).catch(() => null),
  ]);

  const hasDays =
    (Array.isArray(resortFeed?.route_days) && resortFeed.route_days.length > 0) ||
    Boolean(resortFeed?.summaries?.today?.date || resortFeed?.summaries?.tomorrow?.date);
  if (!resortFeed?.resort || !hasDays) {
    throw new Error(`Unable to build departure model for ${slug}`);
  }

  const validDates = buildDayOptions(resortFeed).map((d) => d.date).filter(Boolean);
  const dateResolved = resolveMcpDate(safeArgs.date, resortFeed.local_time || '', validDates);
  const originResolved = fastOrigin.resolved
    ? { geohash: fastOrigin.geohash, fallback: fastOrigin.fallback, note: fastOrigin.note }
    : resolveOriginToGeohash(safeArgs.origin, places, regionCfg);
  const catchmentId = inferCatchmentId(originResolved.geohash, regionCfg, safeArgs.origin);
  const dirResolved = resolveMcpDirection(safeArgs.direction, regionCfg, {
    corridorId: resortFeed.resort.corridor_id || null,
    catchmentId,
  });

  const vm = buildTripViewModel({
    resortFeed,
    feeders,
    geohash: originResolved.geohash,
    dir: dirResolved.dir,
    dateIso: dateResolved.dateIso,
    region: regionCfg,
  });
  if (!vm) throw new Error(`Unable to build departure model for ${slug}`);

  const hourlyList = Array.isArray(vm.hourly) ? vm.hourly : [];
  const optHour = resolveDefaultActiveHour(vm);
  const optPt = Number.isFinite(optHour) ? resolvePointAtHour(hourlyList, optHour) : null;
  const bestPt = vm.bestHour !== null ? hourlyList.find((h) => h.hour === vm.bestHour) || null : null;
  const freshness = resolveFeedFreshness({ generatedAtUtc: vm.generatedAtUtc, localTime: vm.localTime, nowMs });
  const arriveByRecommendation =
    arriveByHour !== null
      ? solveArriveBy(hourlyList, {
          arriveByHour,
          confidenceLevel,
          resortClosed: Boolean(vm.resortClosed),
          resortName: vm.resort.name || vm.resort.short,
        })
      : null;

  const formatCandidates = (pt) =>
    (pt?.candidates || []).map((c) => ({
      route: c.route,
      duration_s: Math.round(c.totalS),
      duration_human: c.durationHuman,
      delta_min: Math.round(c.deltaMin ?? 0),
      closed: Boolean(c.closed),
    }));
  const candidatesAtOpt = formatCandidates(optPt);
  const candidatesAtBest = formatCandidates(bestPt);

  const canComputeArr = Boolean(
    optPt && !optPt.closed && Number.isFinite(optHour) && Number.isFinite(optPt.durationS),
  );
  const estArrHr = canComputeArr ? optHour + optPt.durationS / 3600 : null;
  const estArrivalLocal = estArrHr !== null ? formatDecimalClock(estArrHr) : null;
  const isTodayMcp = vm.date?.key === 'today';
  const isWkndMcp = vm.date?.dayKind === 'weekend' || Boolean(vm.date?.isHoliday);
  const activeLot = estArrHr !== null && isToMountain(dirResolved.dir)
    ? resolveLotForArrival(vm.resort.opsContext, estArrHr, {
        demandTier: vm.resort.demandTier || 'quiet_weekday',
        fallbackAccessMin: vm.resort.parkToLiftMin,
        accessProfile: vm.resort.accessProfile || null,
        isWeekend: isWkndMcp,
        vmsParkingAlert: isTodayMcp ? (vm.resort.opsContext?.vms_parking_alert || null) : null,
        lotCutoffLocal: vm.resort.lotCutoffLocal || null,
      })
    : null;
  const effAccessMin = activeLot
    ? activeLot.effectiveAccessMin
    : (Number.isFinite(vm.resort.parkToLiftMin) ? Math.round(vm.resort.parkToLiftMin) : null);
  const estAtLiftLocal =
    !vm.resortClosed && estArrHr !== null && isToMountain(dirResolved.dir) && effAccessMin !== null
      ? formatDecimalClock(estArrHr + effAccessMin / 60)
      : null;

  const rawDetour = optPt ? resolveDetourNotice(vm, optPt) : null;
  const detourNotice = rawDetour
    ? { detour_name: rawDetour.detourName, closed_label: rawDetour.closedLabel }
    : null;
  const driveBreakdown = buildDriveBreakdownMcp(optPt, vm);
  const shortUrl = buildShortUrl(
    slug,
    dirResolved.dir,
    vm.origin.geohash,
    vm.date?.date || null,
    vm.date?.key === 'outlook',
    publicBaseUrl,
  );
  const opsInfo = resolveOpsCueForDate(vm.resort.opsContext, vm.date?.date || null, {
    isToday: vm.date?.key === 'today',
    activeLot,
  });
  const windowAlert = resolveWindowAlertCue(vm, optPt);
  const summary = buildDepartureSummaryMcp({
    vm,
    optHour,
    optPt,
    breakdown: driveBreakdown,
    estArrival: estArrivalLocal,
    estAtLift: estAtLiftLocal,
    detour: detourNotice,
    candidatesAtOpt,
    opsInfo,
    effAccessMin,
    shortUrl,
  });

  const goldenWindowStatus = vm.goldenWindowStatus || resolveGoldenWindowStatus(vm);
  const goldenWindowSummary = buildGoldenWindowSummary(vm, optPt);
  const parkingContext = {
    demand_tier: vm.resort.demandTier || 'quiet_weekday',
    access_min: effAccessMin,
    lift_to_car_min: Number.isFinite(vm.resort.liftToCarMin) ? Math.round(vm.resort.liftToCarMin) : null,
    lot_cutoff_local: vm.resort.lotCutoffLocal || null,
    reservation_note: vm.resort.reservationNote || null,
    active_portals: Array.isArray(vm.resort.activePortals) ? vm.resort.activePortals : [],
    ...(activeLot?.lotName ? { projected_lot: activeLot.lotName } : {}),
    ...(activeLot?.turnoverActive ? { midday_turnover_open: true } : {}),
    ...(activeLot?.hardLockoutPolicy ? { hard_lockout_policy: activeLot.hardLockoutPolicy } : {}),
    ...(isTodayMcp && activeLot?.lockoutActive ? { lockout_active: true } : {}),
  };
  const resortOps = buildMcpResortOpsPayload(vm.resort.opsContext, opsInfo, clipText);

  return fitDeparturePayloadBudget({
    summary,
    generated_at_utc: vm.generatedAtUtc || null,
    local_time: vm.localTime || null,
    feed_age_s: freshness.ageS,
    is_stale: Boolean(freshness.isStale),
    origin: {
      label: vm.origin.displayLabel,
      zone_geohash: vm.origin.geohash,
      hub_id: vm.origin.hubId,
    },
    origin_fallback: originResolved.fallback,
    origin_note: originResolved.note,
    resort: {
      slug: vm.resort.slug,
      name: vm.resort.name,
      short: vm.resort.short,
      corridor_id: vm.resort.corridorId ?? null,
      passes: Array.isArray(vm.resort.passes) ? vm.resort.passes : [],
      pass_season: vm.resort.passSeason ?? null,
      data_quality: vm.resort.dataQuality,
      public_telemetry_sources: Array.isArray(vm.resort.publicTelemetrySources)
        ? vm.resort.publicTelemetrySources
        : [],
      caveat: vm.resort.caveat || '',
      escape_note: vm.resort.escapeNote || '',
      lift_open: vm.resort.liftOpen || '',
      lift_close: vm.resort.liftClose || '',
      park_to_lift_min: Number.isFinite(vm.resort.parkToLiftMin) ? vm.resort.parkToLiftMin : null,
      has_evening_town: Boolean(vm.resort.hasEveningTown),
    },
    date: vm.date?.date ?? null,
    day_label: vm.date?.shortLabel ?? null,
    valid_dates: validDates,
    date_fallback: dateResolved.fallback,
    date_note: dateResolved.note,
    direction: dirResolved.dir,
    direction_fallback: dirResolved.fallback,
    direction_note: dirResolved.note,
    verdict: vm.verdict,
    past_window: Boolean(vm.pastWindow),
    best_hour: Number.isFinite(vm.bestHour) ? Math.round(vm.bestHour) : null,
    best_duration_s: Number.isFinite(bestPt?.durationS) ? Math.round(bestPt.durationS) : null,
    best_duration_human: bestPt?.durationHuman || null,
    optimal_depart_hour: Number.isFinite(optHour) ? optHour : null,
    optimal_depart_local: Number.isFinite(optHour) ? formatDecimalClock(optHour) : null,
    optimal_duration_s: Number.isFinite(optPt?.durationS) ? Math.round(optPt.durationS) : null,
    optimal_duration_human: optPt?.durationHuman || null,
    estimated_arrival_local: estArrivalLocal,
    estimated_at_lift_local: estAtLiftLocal,
    recommended_route: optPt?.route || vm.recommendedRoute || '',
    alt_route: vm.altRoute || null,
    alt_delta_min: Number.isFinite(vm.altDeltaMin) ? Math.round(vm.altDeltaMin) : null,
    detour_notice: detourNotice,
    drive_breakdown: driveBreakdown,
    reason: vm.reason || '',
    alert_headline: windowAlert?.headline || vm.alertHeadline || '',
    alert_tone: windowAlert?.headline ? windowAlert.tone : (vm.alertTone || 'none'),
    confidence_pct: Math.round(vm.confidencePct ?? 50),
    adaptive_mode: vm.adaptiveMode,
    arrive_by_recommendation: arriveByRecommendation,
    golden_window_status: goldenWindowStatus,
    golden_window_summary: goldenWindowSummary,
    parking_context: parkingContext,
    ...(resortOps ? { resort_ops: resortOps } : {}),
    golden_windows: (vm.goldenWindows || []).map((w) => ({
      kind: w.kind,
      label: w.label,
      window_label: w.windowLabel || formatWindowRangeLabel(w.startHr, w.endHr, { closing: w.status === 'closing' }),
      start_hour: w.startHr,
      end_hour: w.endHr,
      peak_hour: w.peakHr,
      start_clock: formatDecimalClock(w.startHr),
      end_clock: formatDecimalClock(w.endHr),
      arrives_lot_clock: Number.isFinite(w.arrivesLotHr) ? formatDecimalClock(w.arrivesLotHr) : null,
      at_lift_clock: Number.isFinite(w.atLiftHr) ? formatDecimalClock(w.atLiftHr) : null,
      demand_tier: w.demandTier || vm.resort.demandTier || 'quiet_weekday',
      access_min: Number.isFinite(w.accessMin) ? Math.round(w.accessMin) : null,
      status: w.status || 'active',
    })),
    candidates_at_optimal_depart: candidatesAtOpt,
    candidates_at_best_hour: candidatesAtBest,
    strategy_options: (vm.strategyOptions || []).map((s) => ({
      key: s.key,
      label: s.label,
      hour: Number.isFinite(s.hour) ? Math.round(s.hour) : null,
      window: s.window || '',
      duration_human: s.durationHuman || '',
      delay_min: Math.round(s.delayMin ?? 0),
      route: s.route || '',
      saves_min: Number.isFinite(s.savesMin) ? Math.round(s.savesMin) : null,
    })),
    traction_law_summary: vm.liveCorridor?.traction_law_summary ?? null,
    chain_law_summary: vm.liveCorridor?.chain_law_summary ?? null,
    mexl_status: vm.liveCorridor?.mexl_status ?? null,
    active_alerts: compactAlerts(vm.activeAlerts),
    live_corridor: compactLiveCorridor(vm.liveCorridor),
    hourly: hourlyList.map((h) => {
      const { lowS, highS } = bandBounds(h);
      const missExplanation = buildPastMissExplanationMcp(h);
      const row = {
        hour: Math.round(h.hour),
        label: h.label,
        duration_s: Math.round(h.durationS),
        duration_human: h.durationHuman,
        low_s: lowS,
        high_s: highS,
        up_bound_min: Number.isFinite(h.upBoundMin) ? Math.round(h.upBoundMin) : 0,
        down_bound_min: Number.isFinite(h.dnBoundMin) ? Math.round(h.dnBoundMin) : 0,
        delay_min: Math.round(h.delayMin ?? 0),
        reliability_tier: resolveReliabilityTier(h.rel, h.confidence ?? vm.confidencePct),
        status: h.status || 'OPEN',
      };
      if (h.route && h.route !== vm.recommendedRoute) row.route = h.route;
      if (h.closed) row.closed = true;
      if (h.past) row.past = true;
      if (Number.isFinite(h.snowMmH) && h.snowMmH > 0) row.snow_mm_h = h.snowMmH;
      if (Number.isFinite(h.tempC)) row.temp_c = h.tempC;
      if (h.reason) row.reason = h.reason;
      if (h.attr) row.delay_attribution = { traffic_min: h.attr.t, weather_min: h.attr.w, live_min: h.attr.l };
      if (Number.isFinite(h.actualS)) row.actual_s = Math.round(h.actualS);
      if (h.actualState === 'settled' || h.actualState === 'inflight') row.actual_state = h.actualState;
      if (h.actualScope) row.actual_scope = h.actualScope;
      if (h.actualHuman) row.actual_human = h.actualHuman;
      if (Number.isFinite(h.actualDeltaMin)) row.actual_delta_min = Math.round(h.actualDeltaMin);
      if (missExplanation) row.miss_explanation = missExplanation;
      return row;
    }),
    url: shortUrl,
    short_url: shortUrl,
  });
}

async function executeSubmitFeedback(
  args,
  { publicBaseUrl, fetchImpl, timeoutMs, onSubmitFeedback, allowFeedbackRelay = true, requestUrl = null },
) {
  const category = typeof args.category === 'string' ? args.category.trim().toLowerCase() : '';
  const summary = typeof args.summary === 'string' ? args.summary.trim() : '';
  if (!FEEDBACK_CATEGORIES.has(category)) {
    throw new Error(`Invalid category. Use one of: ${[...FEEDBACK_CATEGORIES].join(', ')}`);
  }
  if (!summary) {
    throw new Error('summary is required (1-240 chars).');
  }
  if (typeof onSubmitFeedback === 'function') {
    return onSubmitFeedback(args);
  }
  const endpoint = `${publicBaseUrl.replace(/\/+$/, '')}/mcp`;
  if (!allowFeedbackRelay || isSameMcpEndpoint(requestUrl, endpoint)) {
    throw new Error('Feedback submission is not configured on this endpoint; submit via https://drive.ski or email dan@drive.ski.');
  }
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const res = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'X-Drive-Ski-Relay': '1',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'submit_feedback', arguments: args },
      }),
      ...(controller ? { signal: controller.signal } : {}),
    });
    const text = await res.text().catch(() => '');
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      const msg = parsed?.error?.message || parsed?.error || `HTTP ${res.status}`;
      throw new Error(`Feedback relay failed: ${msg}`);
    }
    if (parsed?.error) {
      throw new Error(parsed.error.message || 'Feedback relay error');
    }
    const result = parsed?.result;
    if (result?.isError) {
      const msg = result?.content?.[0]?.text || 'Feedback rejected by server';
      throw new Error(msg);
    }
    if (isPlainObject(result?.structuredContent)) {
      return result.structuredContent;
    }
    throw new Error('Feedback relay returned unexpected response');
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function executeTool(
  name,
  args = {},
  {
    baseUrl = 'https://drive.ski',
    defaultRegion = null,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
    nowMs = Date.now(),
    onSubmitFeedback = null,
    allowFeedbackRelay = true,
    requestUrl = null,
  } = {},
) {
  const safeArgs = isPlainObject(args) ? args : {};
  const pinnedRegion = resolvePinnedRegion(baseUrl, defaultRegion);
  const inferredRegion = safeArgs.region || pinnedRegion ? null : inferMcpRegionFromArgs(safeArgs, baseUrl, defaultRegion);
  const { fetchBaseUrl, publicBaseUrl, regionId } = resolveToolBaseUrls(
    safeArgs.region || pinnedRegion || inferredRegion,
    baseUrl,
  );
  if (name === 'submit_feedback') {
    const tagRegion = safeArgs.region || pinnedRegion || inferredRegion;
    const fbArgs = tagRegion && !safeArgs.region ? { ...safeArgs, region: tagRegion } : safeArgs;
    return executeSubmitFeedback(fbArgs, {
      publicBaseUrl: safeArgs.region || pinnedRegion ? publicBaseUrl : canonicalPublicBaseUrl(baseUrl),
      fetchImpl,
      timeoutMs,
      onSubmitFeedback,
      allowFeedbackRelay,
      requestUrl,
    });
  }
  const needsRegionCfg = name === 'get_corridor_status' || name === 'get_ski_departure' || name === 'compare_resorts';
  const regionCfg = needsRegionCfg
    ? await loadRegionContextIfNeeded({ baseUrl: fetchBaseUrl, regionId, fetchImpl, timeoutMs })
    : null;
  const ctx = { baseUrl: fetchBaseUrl, publicBaseUrl, regionId, regionCfg, fetchImpl, timeoutMs, nowMs };
  if (name === 'list_resorts') return executeListResorts(ctx);
  if (name === 'get_corridor_status') return executeCorridorStatus(safeArgs, ctx);
  if (name === 'get_accuracy_receipts') return executeAccuracyReceipts(safeArgs, ctx);
  if (name === 'get_ski_departure') return executeSkiDeparture(safeArgs, ctx);
  if (name === 'compare_resorts') {
    let cmpArgs = safeArgs;
    if (typeof safeArgs.direction === 'string' && safeArgs.direction.trim() && regionCfg) {
      const originFast = tryResolveOriginWithoutPlaces(safeArgs.origin, regionCfg);
      let originGeohash = originFast.resolved ? originFast.geohash : null;
      if (!originFast.resolved && safeArgs.origin !== undefined && safeArgs.origin !== null) {
        const places = await fetchJson(fetchBaseUrl, 'api/v1/places.json', fetchImpl, {
          timeoutMs,
          cacheTtlS: 300,
        }).catch(() => null);
        if (places) originGeohash = resolveOriginToGeohash(safeArgs.origin, places, regionCfg).geohash;
      }
      const catchmentId = inferCatchmentId(originGeohash, regionCfg, safeArgs.origin);
      const preDir = resolveMcpDirection(safeArgs.direction, regionCfg, { catchmentId });
      if (!preDir.fallback) cmpArgs = { ...safeArgs, direction: preDir.dir };
    }
    return executeCompareResorts(cmpArgs, ctx);
  }
  throw new Error(`Unknown tool: ${name}`);
}

async function readMcpResource(
  uri,
  {
    baseUrl = 'https://drive.ski',
    defaultRegion = null,
    regionCfg = null,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
  } = {},
) {
  const cleanUri = typeof uri === 'string' ? uri.trim() : '';
  if (!cleanUri) throw rpcInvalidParams('Invalid params: missing resource uri');
  if (cleanUri === 'drive://regions') {
    const registry = buildRegionsRegistryPayload({ baseUrl, defaultRegion, regionCfg });
    return {
      contents: [{ uri: cleanUri, mimeType: 'application/json', text: JSON.stringify(registry) }],
    };
  }
  let targetBaseUrl = baseUrl;
  let relPath = STATIC_RESOURCE_FEED_MAP[cleanUri] || null;
  if (!relPath && cleanUri.startsWith('drive://resorts/')) {
    let rawSlug;
    try {
      rawSlug = decodeURIComponent(cleanUri.slice('drive://resorts/'.length)).trim();
    } catch {
      throw rpcInvalidParams(`Malformed resource URI: ${cleanUri}`);
    }
    let activeRegion = regionCfg;
    if (!activeRegion) {
      const pinnedRegion = resolvePinnedRegion(baseUrl, defaultRegion);
      const inferredRegionId = pinnedRegion ? null : inferRegionForResort(rawSlug);
      const resolvedRegionId = pinnedRegion || inferredRegionId;
      if (resolvedRegionId && resolvedRegionId !== 'co') {
        const routed = resolveToolBaseUrls(resolvedRegionId, baseUrl);
        targetBaseUrl = routed.fetchBaseUrl;
        activeRegion = await loadRegionContextIfNeeded({
          baseUrl: targetBaseUrl,
          regionId: resolvedRegionId,
          fetchImpl,
          timeoutMs,
        });
      }
    }
    const slug = resolveMcpResortSlug(rawSlug, activeRegion);
    if (slug) relPath = `api/v1/resorts/${slug}.json`;
  }
  if (!relPath) throw rpcInvalidParams(`Unknown resource URI: ${cleanUri}`);
  const data = await fetchJson(targetBaseUrl, relPath, fetchImpl, { timeoutMs, cacheTtlS: 120 });
  return {
    contents: [
      {
        uri: cleanUri,
        mimeType: 'application/json',
        text: JSON.stringify(data),
      },
    ],
  };
}

/**
 * Pure JSON-RPC 2.0 MCP message dispatcher (used by stdio & HTTP transports).
 */
export async function handleMcpRequest(msg, opts = {}) {
  if (!isPlainObject(msg)) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  }
  const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
  const rawId = hasId ? msg.id : null;
  if (
    hasId &&
    rawId !== null &&
    typeof rawId !== 'string' &&
    !(typeof rawId === 'number' && Number.isFinite(rawId))
  ) {
    return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request: invalid id' } };
  }
  const id = rawId;
  if (msg.jsonrpc !== undefined && msg.jsonrpc !== '2.0') {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: jsonrpc must be 2.0' } };
  }
  const method = typeof msg.method === 'string' ? msg.method.trim() : '';
  if (!method) {
    return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request: missing method' } };
  }
  if (!hasId || (id === null && method.startsWith('notifications/'))) {
    return null;
  }
  if (msg.params !== undefined && msg.params !== null && !isPlainObject(msg.params)) {
    return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: params must be an object' } };
  }
  const params = isPlainObject(msg.params) ? msg.params : {};

  const readOnly = Boolean(opts.readOnly);

  try {
    if (method === 'initialize') {
      const initResult = {
        protocolVersion: negotiateProtocolVersion(params.protocolVersion),
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: SERVER_INFO,
      };
      const instructions = readOnly ? READONLY_SERVER_INSTRUCTIONS : SERVER_INSTRUCTIONS;
      if (instructions) initResult.instructions = instructions;
      return { jsonrpc: '2.0', id, result: initResult };
    }
    if (method === 'server/discover') {
      const reqVer = isPlainObject(params._meta) && typeof params._meta['io.modelcontextprotocol/protocolVersion'] === 'string'
        ? params._meta['io.modelcontextprotocol/protocolVersion']
        : typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const meta = { 'io.modelcontextprotocol/serverInfo': SERVER_INFO };
      if (reqVer.trim()) meta['io.modelcontextprotocol/protocolVersion'] = negotiateProtocolVersion(reqVer);
      const instructions = readOnly ? READONLY_SERVER_INSTRUCTIONS : SERVER_INSTRUCTIONS;
      return {
        jsonrpc: '2.0',
        id,
        result: {
          resultType: 'complete',
          supportedVersions: [...SUPPORTED_PROTOCOL_VERSION_LIST],
          capabilities: { tools: {}, resources: {}, prompts: {} },
          _meta: meta,
          ...(instructions ? { instructions } : {}),
          ttlMs: DISCOVERY_TTL_MS,
          cacheScope: 'public',
        },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') {
      return { jsonrpc: '2.0', id, result: { tools: readOnly ? READONLY_TOOL_DEFINITIONS : TOOL_DEFINITIONS } };
    }
    if (method === 'prompts/list') return { jsonrpc: '2.0', id, result: { prompts: PROMPT_DEFINITIONS } };
    if (method === 'prompts/get') {
      if (params.arguments !== undefined && params.arguments !== null && !isPlainObject(params.arguments)) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: arguments must be an object' } };
      }
      try {
        const promptArgs = params.arguments || {};
        let promptRegionCfg = opts.regionCfg || null;
        let effectivePromptArgs = promptArgs;
        if (!promptRegionCfg) {
          const defaultBase = opts.baseUrl || 'https://drive.ski';
          const pinnedRegion = resolvePinnedRegion(defaultBase, opts.defaultRegion || null);
          const inferredRegion =
            promptArgs.region || pinnedRegion ? null : inferMcpRegionFromArgs(promptArgs, defaultBase, opts.defaultRegion || null);
          const { fetchBaseUrl, regionId } = resolveToolBaseUrls(
            promptArgs.region || pinnedRegion || inferredRegion,
            defaultBase,
          );
          if (regionId && regionId !== 'co') {
            promptRegionCfg = await loadRegionContextIfNeeded({
              baseUrl: fetchBaseUrl,
              regionId,
              fetchImpl: opts.fetchImpl || fetch,
              timeoutMs: opts.timeoutMs || DEFAULT_UPSTREAM_TIMEOUT_MS,
            });
            if (inferredRegion && !promptArgs.region) {
              effectivePromptArgs = { ...promptArgs, region: regionId };
            }
          }
        }
        return { jsonrpc: '2.0', id, result: buildMcpPrompt(params.name, effectivePromptArgs, promptRegionCfg) };
      } catch (err) {
        return { jsonrpc: '2.0', id, error: { code: err?.rpcCode || -32602, message: String(err?.message || err) } };
      }
    }
    if (method === 'resources/list') return { jsonrpc: '2.0', id, result: { resources: RESOURCE_DEFINITIONS } };
    if (method === 'resources/templates/list') {
      return { jsonrpc: '2.0', id, result: { resourceTemplates: RESOURCE_TEMPLATE_DEFINITIONS } };
    }
    if (method === 'resources/read') {
      try {
        const result = await readMcpResource(params.uri, opts);
        return { jsonrpc: '2.0', id, result };
      } catch (err) {
        if (err?.rpcCode) {
          return { jsonrpc: '2.0', id, error: { code: err.rpcCode, message: String(err.message) } };
        }
        return { jsonrpc: '2.0', id, error: { code: -32603, message: String(err?.message || err) } };
      }
    }
    if (method === 'tools/call') {
      const toolName = typeof params.name === 'string' ? params.name.trim() : '';
      if (!toolName) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: missing tool name' } };
      }
      if (!KNOWN_TOOL_NAMES.has(toolName)) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${toolName}` } };
      }
      if (readOnly && toolName === 'submit_feedback') {
        return {
          jsonrpc: '2.0',
          id,
          error: {
            code: -32602,
            message: 'Tool submit_feedback is disabled in read-only mode; use https://drive.ski/mcp or email dan@drive.ski.',
          },
        };
      }
      if (params.arguments !== undefined && params.arguments !== null && !isPlainObject(params.arguments)) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: arguments must be an object' } };
      }
      const data = await executeTool(toolName, params.arguments || {}, opts);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(data) }],
          structuredContent: data,
          isError: false,
        },
      };
    }
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        content: [{ type: 'text', text: String(err?.message || err) }],
        isError: true,
      },
    };
  }
}
