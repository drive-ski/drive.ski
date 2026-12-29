/**
 * drive.ski - Pure Zero-Dependency Origin-Aware Observed Actuals Resolver
 *
 * Matches each Front Range origin to its own WB I-70 Morrison gateway entry
 * wave-front (`obs_bins`) and enforces door-to-door arrival-clock causality on
 * both WB and EB trips so future arrivals never display as `settled` actuals.
 */

import { getRegionPrimaryCorridor, isToMountain } from './region.js';

const SCOPE_RANK = Object.freeze({ trunk: 3, i70_trunk: 3, cv_cam: 2, transit: 1, full: 0 });
const REL_TIER_RANK = Object.freeze({ low: 0, moderate: 1, high: 2 });
const REL_TIER_ALIASES = Object.freeze({
  low: 'low', moderate: 'moderate', mod: 'moderate', mid: 'moderate', medium: 'moderate', high: 'high',
});
const GATEWAY_SHIFT_NEAREST_MIDPOINT = 0.5;
const GATEWAY_SHIFT_REL_INTERIOR_LO = 0.15;
const GATEWAY_SHIFT_REL_INTERIOR_HI = 0.85;

function normalizeRelTierRaw(raw) {
  if (typeof raw !== 'string') return null;
  return REL_TIER_ALIASES[raw.trim().toLowerCase()] || null;
}

function copySampledRow(row, resolvedPast) {
  const out = { ...row, past: resolvedPast };
  if (row.attr && typeof row.attr === 'object') out.attr = { ...row.attr };
  return out;
}

function blendAttr(lo, hi, frac) {
  const la = lo.attr && typeof lo.attr === 'object' ? lo.attr : null;
  const ha = hi.attr && typeof hi.attr === 'object' ? hi.attr : null;
  if (!la && !ha) return null;
  const pick = (obj, k1, k2) => (obj && Number.isFinite(Number(obj[k1] ?? obj[k2])) ? Number(obj[k1] ?? obj[k2]) : 0);
  const lerpR = (a, b) => Math.round(a + frac * (b - a));
  return {
    t: lerpR(pick(la, 't', 'traffic'), pick(ha, 't', 'traffic')),
    w: lerpR(pick(la, 'w', 'weather'), pick(ha, 'w', 'weather')),
    l: lerpR(pick(la, 'l', 'live'), pick(ha, 'l', 'live')),
  };
}

/**
 * Sample a gateway's hourly + tail_hours mountain-leg series at fractional
 * gateway-arrival clock `targetHour` (`h + feederS / 3600`), matching Python
 * `_sample_gateway_row_at_hour` with strict closure-boundary non-interpolation
 * and departure-clock `past` preservation.
 */
export function sampleGatewayRowAtHour(gwBlock, targetHour, departPast) {
  if (!gwBlock || !Number.isFinite(targetHour)) return null;
  const rawList = [
    ...(Array.isArray(gwBlock.hours) ? gwBlock.hours : []),
    ...(Array.isArray(gwBlock.tail_hours) ? gwBlock.tail_hours : []),
  ];
  const byH = new Map();
  for (const r of rawList) {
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
  const resolvedPast = departPast === undefined ? Boolean(nearest.past) : Boolean(departPast);
  if (span <= 0 || frac <= 1e-9 || frac >= 1 - 1e-9) {
    return copySampledRow(nearest, resolvedPast);
  }
  if (Boolean(lo.cl) !== Boolean(hi.cl)) {
    return copySampledRow(nearest, resolvedPast);
  }
  const lerpR = (a, b) => Math.round(a + frac * (b - a));
  const loMs = Number(lo.m_s);
  const hiMs = Number(hi.m_s);
  const loLo = Number.isFinite(lo.lo_s) ? lo.lo_s : loMs;
  const hiLo = Number.isFinite(hi.lo_s) ? hi.lo_s : hiMs;
  const loHi = Number.isFinite(lo.hi_s) ? lo.hi_s : loMs;
  const hiHi = Number.isFinite(hi.hi_s) ? hi.hi_s : hiMs;
  const loSn = Number.isFinite(lo.sn) ? lo.sn : 0;
  const hiSn = Number.isFinite(hi.sn) ? hi.sn : 0;
  const tc =
    Number.isFinite(lo.tc) && Number.isFinite(hi.tc)
      ? Number((lo.tc + frac * (hi.tc - lo.tc)).toFixed(1))
      : (Number.isFinite(nearest.tc) ? nearest.tc : (Number.isFinite(lo.tc) ? lo.tc : (Number.isFinite(hi.tc) ? hi.tc : null)));

  const out = {
    h: nearest.h,
    m_s: lerpR(loMs, hiMs),
    lo_s: lerpR(loLo, hiLo),
    hi_s: lerpR(loHi, hiHi),
    d_m: lerpR(Number.isFinite(lo.d_m) ? lo.d_m : 0, Number.isFinite(hi.d_m) ? hi.d_m : 0),
    st: nearest.st || 'OPEN',
    cl: Boolean(nearest.cl),
    cf: lerpR(Number.isFinite(lo.cf) ? lo.cf : 50, Number.isFinite(hi.cf) ? hi.cf : 50),
    sn: Number((loSn + frac * (hiSn - loSn)).toFixed(2)),
    tc,
    r: nearest.r || '',
    past: resolvedPast,
  };
  const blendedAttr = blendAttr(lo, hi, frac);
  if (blendedAttr) out.attr = blendedAttr;
  let relVal = nearest.rel;
  if (frac > GATEWAY_SHIFT_REL_INTERIOR_LO && frac < GATEWAY_SHIFT_REL_INTERIOR_HI) {
    const loRel = normalizeRelTierRaw(lo.rel);
    const hiRel = normalizeRelTierRaw(hi.rel);
    if (loRel && hiRel) {
      relVal = REL_TIER_RANK[loRel] <= REL_TIER_RANK[hiRel] ? loRel : hiRel;
    }
  }
  if (relVal !== undefined) out.rel = relVal;
  if ('alt_only' in nearest) out.alt_only = nearest.alt_only;
  if ('x_s' in nearest) out.x_s = nearest.x_s;
  if ('x_label' in nearest) out.x_label = nearest.x_label;
  return out;
}

const EMPTY_OBSERVED = Object.freeze({
  actualS: null,
  actualState: null,
  actualCovPct: null,
  actualMeanMph: null,
  actualClosed: false,
  actualScope: null,
  actualSpurPct: null,
});

export function normalizeActualScope(raw) {
  return typeof raw === 'string' && Object.prototype.hasOwnProperty.call(SCOPE_RANK, raw) ? raw : null;
}

function mergeScopes(a, b) {
  if (!a) return b || null;
  if (!b) return a;
  return (SCOPE_RANK[a] ?? -1) >= (SCOPE_RANK[b] ?? -1) ? a : b;
}

function resolveTrunkLabel(scope, trunkLabel = null) {
  if (scope === 'i70_trunk') return 'I-70';
  if (trunkLabel) return String(trunkLabel);
  return getRegionPrimaryCorridor() || 'I-70';
}

export function getActualScopeMeta(scope, trunkLabel = null) {
  if (!scope) return null;
  if (scope === 'transit') {
    return {
      settledSuffix: 'transit actual',
      inflightSuffix: 'transit en route',
      note: 'transit GPS',
      receiptTag: ' · transit',
      whyDetail: 'transit GPS',
    };
  }
  if (scope === 'i70_trunk' || scope === 'trunk') {
    const trunk = resolveTrunkLabel(scope, trunkLabel);
    return {
      settledSuffix: `${trunk} actual`,
      inflightSuffix: `${trunk} en route`,
      note: `${trunk} + spur est.`,
      receiptTag: ` · ${trunk} radar`,
      whyDetail: `${trunk} radar; local spur estimated`,
    };
  }
  if (scope === 'cv_cam') {
    const trunk = resolveTrunkLabel(scope, trunkLabel);
    return {
      settledSuffix: 'actual',
      inflightSuffix: 'en route',
      note: `${trunk} radar + cameras`,
      receiptTag: ` · ${trunk} radar + cameras`,
      whyDetail: `${trunk} radar + cameras`,
    };
  }
  return null;
}

/**
 * Format an honest, compact suffix for hero & curve observed actuals labels.
 * Preserves exact legacy wording ('actual' / 'en route') when scope is 'full' or absent.
 */
export function formatActualScopeSuffix(scope, state = 'settled', trunkLabel = null) {
  const isInflight = state === 'inflight';
  const meta = getActualScopeMeta(scope, trunkLabel);
  if (meta) return isInflight ? meta.inflightSuffix : meta.settledSuffix;
  return isInflight ? 'en route' : 'actual';
}

/**
 * Format a compact plain-English provenance qualifier for non-full actual scopes.
 * Returns empty string for 'full' or absent scope (backward-compatible with pre-v34 feeds).
 */
export function formatActualScopeNote(scope, spurPct = null, trunkLabel = null) {
  const meta = getActualScopeMeta(scope, trunkLabel);
  if (!meta) return '';
  if ((scope === 'i70_trunk' || scope === 'trunk') && Number.isFinite(spurPct) && spurPct >= 1) {
    const trunk = resolveTrunkLabel(scope, trunkLabel);
    return `${trunk} + ${Math.round(spurPct)}% spur est.`;
  }
  return meta.note;
}

function finiteRound(val) {
  return Number.isFinite(val) ? Math.round(val) : null;
}

/**
 * Parse feed local clock (`YYYY-MM-DD HH:MM TZ`) into minutes since midnight
 * when its calendar date matches `dateIso` (or when `dateIso` is omitted).
 */
export function parseFeedNowMin(localTime, dateIso = null) {
  const m = String(localTime || '').match(/^(\d{4}-\d{2}-\d{2})\s+(\d{1,2}):(\d{2})/);
  if (!m) return null;
  if (dateIso && m[1] !== dateIso) return null;
  const h = Number(m[2]);
  const min = Number(m[3]);
  if (!Number.isInteger(h) || !Number.isInteger(min) || h < 0 || h > 23 || min < 0 || min > 59) {
    return null;
  }
  return h * 60 + min;
}

function normalizeSingleBin(bin) {
  if (!bin || typeof bin !== 'object') return null;
  const covPct = finiteRound(bin.cov);
  const scope = normalizeActualScope(bin.sc);
  const spurPct = Number.isFinite(bin.sp) ? Number(bin.sp) : null;
  if (bin.cl) {
    return { closed: true, mountainS: null, binSettled: false, covPct, meanMph: null, scope, spurPct };
  }
  if (!Number.isFinite(bin.s) || bin.s <= 0) return null;
  return {
    closed: false,
    mountainS: Number(bin.s),
    binSettled: bin.st === 'settled',
    covPct,
    meanMph: Number.isFinite(bin.mph) ? Number(bin.mph) : null,
    scope,
    spurPct,
  };
}

/**
 * Resolve a WB mountain-leg radar observation from 10-min gateway-entry bins
 * at exact `enterMin` (local minutes since midnight), strictly ignoring future
 * bins (`binMin > feedNowMin`). Linearly interpolates adjacent open brackets.
 */
export function lookupObservedBin(obsBins, enterMin, feedNowMin = null) {
  const step = Number(obsBins?.step_m);
  const entries = obsBins?.entries;
  if (!Number.isFinite(step) || step <= 0 || !entries || typeof entries !== 'object') {
    return null;
  }
  if (!Number.isFinite(enterMin)) return null;

  const loKey = Math.floor(enterMin / step) * step;
  const hiKey = loKey + step;
  const getCausalBin = (k) => {
    if (feedNowMin !== null && k > feedNowMin) return null;
    const raw = entries[String(k)];
    return raw && typeof raw === 'object' ? raw : null;
  };

  const loRaw = getCausalBin(loKey);
  const hiRaw = Math.abs(enterMin - loKey) < 1e-6 ? null : getCausalBin(hiKey);
  if (!loRaw && !hiRaw) return null;

  const lo = normalizeSingleBin(loRaw);
  const hi = normalizeSingleBin(hiRaw);
  if (lo && !hi) return lo;
  if (!lo && hi) return hi;
  if (!lo && !hi) return null;

  // Never interpolate a closure against an open duration; pick the closer entry bracket.
  if (lo.closed || hi.closed) {
    return enterMin - loKey <= hiKey - enterMin ? lo : hi;
  }

  const frac = Math.max(0, Math.min(1, (enterMin - loKey) / step));
  const mountainS = Math.round(lo.mountainS + frac * (hi.mountainS - lo.mountainS));
  const covPct =
    lo.covPct !== null && hi.covPct !== null
      ? Math.min(lo.covPct, hi.covPct)
      : (lo.covPct ?? hi.covPct ?? null);
  const meanMph =
    lo.meanMph !== null && hi.meanMph !== null
      ? Number((lo.meanMph + frac * (hi.meanMph - lo.meanMph)).toFixed(1))
      : (lo.meanMph ?? hi.meanMph ?? null);

  const scope = mergeScopes(lo.scope, hi.scope);
  const spurPct =
    lo.spurPct !== null && hi.spurPct !== null
      ? Math.max(lo.spurPct, hi.spurPct)
      : (lo.spurPct ?? hi.spurPct ?? null);

  return {
    closed: false,
    mountainS,
    binSettled: lo.binSettled && hi.binSettled,
    covPct,
    meanMph,
    scope,
    spurPct,
  };
}

function normalizeActState(raw) {
  return raw === 'inflight' || raw === 'in_flight' ? 'inflight' : 'settled';
}

function isValidPastActualRow(r) {
  if (!r || !r.past) return false;
  return (Number.isFinite(r.act_s) && r.act_s > 0) || Boolean(r.act_cl);
}

function isClosedOnlyActualRow(r) {
  return Boolean(r?.act_cl) && !(Number.isFinite(r?.act_s) && r.act_s > 0);
}

function formatSingleRowActual(r, { depMin, safeFeederS, feedNowMin, forceInflight = false }) {
  const rowScope = normalizeActualScope(r.act_scope);
  const rowSpurPct = Number.isFinite(r.act_spur_pct) ? Number(r.act_spur_pct) : null;
  if (isClosedOnlyActualRow(r)) {
    return {
      actualS: null,
      actualState: null,
      actualCovPct: finiteRound(r.act_cov),
      actualMeanMph: null,
      actualClosed: true,
      actualScope: rowScope,
      actualSpurPct: rowSpurPct,
    };
  }
  const actualS = Math.round(safeFeederS + r.act_s);
  const arriveMin = depMin + actualS / 60;
  const rawState = normalizeActState(r.act_st);
  const actualState = forceInflight || (feedNowMin !== null && arriveMin > feedNowMin) ? 'inflight' : rawState;
  return {
    actualS,
    actualState,
    actualCovPct: finiteRound(r.act_cov),
    actualMeanMph: finiteRound(r.act_mph),
    actualClosed: Boolean(r.act_cl),
    actualScope: rowScope,
    actualSpurPct: rowSpurPct,
  };
}

function resolveHourlyShiftedActual({ evalRows, depMin, safeFeederS, enterMin, feedNowMin }) {
  const byHour = new Map();
  for (const r of evalRows) {
    if (r && Number.isFinite(r.h)) byHour.set(Math.round(r.h), r);
  }
  if (byHour.size === 0) return { ...EMPTY_OBSERVED };
  const enterHr = enterMin / 60;
  const loH = Math.floor(enterHr);
  const hiH = Math.ceil(enterHr);
  const frac = hiH > loH ? enterHr - loH : 0;

  if (loH === hiH || frac < 1e-6) {
    const exactRow = byHour.get(loH);
    return isValidPastActualRow(exactRow)
      ? formatSingleRowActual(exactRow, { depMin, safeFeederS, feedNowMin })
      : { ...EMPTY_OBSERVED };
  }

  const loRow = byHour.get(loH);
  const hiRow = byHour.get(hiH);
  const loOk = isValidPastActualRow(loRow);
  const hiOk = isValidPastActualRow(hiRow);

  if (loOk && hiOk) {
    if (Boolean(loRow.act_cl) !== Boolean(hiRow.act_cl) || isClosedOnlyActualRow(loRow) || isClosedOnlyActualRow(hiRow)) {
      return formatSingleRowActual(frac <= GATEWAY_SHIFT_NEAREST_MIDPOINT ? loRow : hiRow, { depMin, safeFeederS, feedNowMin });
    }
    const mountainS = Math.round(loRow.act_s + frac * (hiRow.act_s - loRow.act_s));
    const actualS = Math.round(safeFeederS + mountainS);
    const arriveMin = depMin + actualS / 60;
    const bothSettled = normalizeActState(loRow.act_st) === 'settled' && normalizeActState(hiRow.act_st) === 'settled';
    const actualState =
      feedNowMin !== null && arriveMin > feedNowMin
        ? 'inflight'
        : bothSettled
          ? 'settled'
          : 'inflight';
    const loCov = finiteRound(loRow.act_cov);
    const hiCov = finiteRound(hiRow.act_cov);
    const covPct = loCov !== null && hiCov !== null ? Math.min(loCov, hiCov) : (loCov ?? hiCov ?? null);
    const loMph = Number.isFinite(loRow.act_mph) ? Number(loRow.act_mph) : null;
    const hiMph = Number.isFinite(hiRow.act_mph) ? Number(hiRow.act_mph) : null;
    const meanMph =
      loMph !== null && hiMph !== null
        ? finiteRound(loMph + frac * (hiMph - loMph))
        : finiteRound(loMph ?? hiMph);
    const loSpur = Number.isFinite(loRow.act_spur_pct) ? Number(loRow.act_spur_pct) : null;
    const hiSpur = Number.isFinite(hiRow.act_spur_pct) ? Number(hiRow.act_spur_pct) : null;
    return {
      actualS,
      actualState,
      actualCovPct: covPct,
      actualMeanMph: meanMph,
      actualClosed: false,
      actualScope: mergeScopes(normalizeActualScope(loRow.act_scope), normalizeActualScope(hiRow.act_scope)),
      actualSpurPct: loSpur !== null && hiSpur !== null ? Math.max(loSpur, hiSpur) : (loSpur ?? hiSpur ?? null),
    };
  }

  if (loOk) {
    const hiUnsettled = Boolean((hiRow && !hiRow.past) || (feedNowMin !== null && (hiH + 1) * 60 > feedNowMin));
    return formatSingleRowActual(loRow, { depMin, safeFeederS, feedNowMin, forceInflight: hiUnsettled });
  }
  if (hiOk) {
    return formatSingleRowActual(hiRow, { depMin, safeFeederS, feedNowMin });
  }
  return { ...EMPTY_OBSERVED };
}

/**
 * Resolve door-to-door observed actuals for one candidate gateway hour with
 * strict pre-gateway suppression (WB) and door-to-door arrival causality (WB & EB).
 */
export function resolveObservedActual({ dir, hour, feederS, row, obsBins = null, evalRows = null, feedNowMin = null }) {
  if (!row?.past || !Number.isFinite(hour) || !Number.isFinite(feederS)) {
    return { ...EMPTY_OBSERVED };
  }

  const depMin = Number(hour) * 60;
  const safeFeederS = Math.max(0, Number(feederS));
  const enterMin = depMin + safeFeederS / 60;

  const goingUp = isToMountain(dir);
  // Causality Gate #1 (to_mountain / wb): origin has not reached the corridor gateway yet.
  if (goingUp && feedNowMin !== null && enterMin >= feedNowMin) {
    return { ...EMPTY_OBSERVED };
  }

  const hasBins = Boolean(
    goingUp &&
      obsBins &&
      Number(obsBins.step_m) > 0 &&
      obsBins.entries &&
      typeof obsBins.entries === 'object' &&
      Object.keys(obsBins.entries).length > 0,
  );

  const rowScope = normalizeActualScope(row.act_scope);
  const rowSpurPct = Number.isFinite(row.act_spur_pct) ? Number(row.act_spur_pct) : null;

  if (hasBins) {
    const matched = lookupObservedBin(obsBins, enterMin, feedNowMin);
    if (!matched) return { ...EMPTY_OBSERVED };
    const resolvedScope = matched.scope ?? rowScope;
    const resolvedSpurPct = matched.spurPct ?? rowSpurPct;
    if (matched.closed) {
      return {
        actualS: null,
        actualState: null,
        actualCovPct: matched.covPct,
        actualMeanMph: null,
        actualClosed: true,
        actualScope: resolvedScope,
        actualSpurPct: resolvedSpurPct,
      };
    }
    const actualS = Math.round(safeFeederS + matched.mountainS);
    const arriveMin = depMin + actualS / 60;
    // Causality Gate #2: never mark settled before the user's own arrival clock.
    const actualState =
      feedNowMin !== null && arriveMin > feedNowMin
        ? 'inflight'
        : matched.binSettled
          ? 'settled'
          : 'inflight';
    return {
      actualS,
      actualState,
      actualCovPct: matched.covPct,
      actualMeanMph: finiteRound(matched.meanMph),
      actualClosed: false,
      actualScope: resolvedScope,
      actualSpurPct: resolvedSpurPct,
    };
  }

  // Outbound hourly actuals without obs_bins (e.g., CA PeMS hourly actuals): causally interpolate evalRows at enterMin
  if (goingUp && Array.isArray(evalRows) && evalRows.length > 0) {
    return resolveHourlyShiftedActual({ evalRows, depMin, safeFeederS, enterMin, feedNowMin });
  }

  // EB (origin-independent entry) or legacy single-row WB feed without obs_bins / evalRows
  const hasActS = Number.isFinite(row.act_s) && row.act_s > 0;
  if (Boolean(row.act_cl) && !hasActS) {
    return {
      actualS: null,
      actualState: null,
      actualCovPct: finiteRound(row.act_cov),
      actualMeanMph: null,
      actualClosed: true,
      actualScope: rowScope,
      actualSpurPct: rowSpurPct,
    };
  }
  if (!hasActS) return { ...EMPTY_OBSERVED };

  const actualS = Math.round(safeFeederS + row.act_s);
  const arriveMin = depMin + actualS / 60;
  const rawState = normalizeActState(row.act_st);
  const actualState = feedNowMin !== null && arriveMin > feedNowMin ? 'inflight' : rawState;

  return {
    actualS,
    actualState,
    actualCovPct: finiteRound(row.act_cov),
    actualMeanMph: finiteRound(row.act_mph),
    actualClosed: Boolean(row.act_cl),
    actualScope: rowScope,
    actualSpurPct: rowSpurPct,
  };
}

/**
 * Format structured hero stat labels for a past hour with an observed actual duration.
 */
export function buildObservedActualStatParts(displayPt) {
  const isInflight = displayPt.actualState === 'inflight';
  const scopeTag = displayPt.actualTag || (isInflight ? 'en route' : 'actual');
  const scopeHasRoute = /^(I-|US-|CO-|SR-|CA-|NV-|UT-|WY-|MT-|ID-|OR-|WA-)/i.test(scopeTag);
  const routeTag = !displayPt.actualMatchesWin && displayPt.actualRoute && !scopeTag.startsWith(displayPt.actualRoute) && !scopeHasRoute
    ? ` ${displayPt.actualRoute}`
    : '';
  const actualTxt = `${isInflight ? '~' : ''}${displayPt.actualHuman}${routeTag} ${scopeTag}`;
  const estHuman = displayPt.actualForecastHuman || displayPt.durationHuman;
  const estPrefix = !displayPt.actualMatchesWin && displayPt.actualForecastRoute
    ? `${displayPt.actualForecastRoute} est.`
    : 'est.';
  const delta = displayPt.actualDeltaMin;
  let deltaClass = '';
  let deltaText = '';
  if (Number.isFinite(delta)) {
    if (delta < 0) {
      deltaClass = 'ds-delta ds-delta--fast';
      deltaText = `(−${Math.abs(delta)}m)`;
    } else if (delta > 0) {
      deltaClass = 'ds-delta ds-delta--slow';
      deltaText = `(+${delta}m)`;
    } else {
      deltaClass = 'ds-delta ds-delta--flat';
      deltaText = '(on est.)';
    }
  }
  return { actualTxt, estPrefix, estHuman, deltaClass, deltaText };
}
