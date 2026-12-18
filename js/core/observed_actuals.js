/**
 * drive.ski - Pure Zero-Dependency Origin-Aware Observed Actuals Resolver
 *
 * Matches each Front Range origin to its own WB I-70 Morrison gateway entry
 * wave-front (`obs_bins`) and enforces door-to-door arrival-clock causality on
 * both WB and EB trips so future arrivals never display as `settled` actuals.
 */

import { getRegionPrimaryCorridor, isToMountain } from './region.js';

const SCOPE_RANK = Object.freeze({ trunk: 3, i70_trunk: 3, cv_cam: 2, transit: 1, full: 0 });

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
  if (trunkLabel) return String(trunkLabel);
  if (scope === 'i70_trunk') return 'I-70';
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
      settledSuffix: `${trunk} + cam actual`,
      inflightSuffix: `${trunk} + cam en route`,
      note: `${trunk} + cam`,
      receiptTag: ` · ${trunk} + cam`,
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

/**
 * Resolve door-to-door observed actuals for one candidate gateway hour with
 * strict pre-gateway suppression (WB) and door-to-door arrival causality (WB & EB).
 */
export function resolveObservedActual({ dir, hour, feederS, row, obsBins = null, feedNowMin = null }) {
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

  // EB (origin-independent I-70 entry) or legacy WB feed without obs_bins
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
  const rawState = row.act_st === 'settled' || row.act_st === 'inflight' ? row.act_st : 'settled';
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
  const routeTag = !displayPt.actualMatchesWin && displayPt.actualRoute && !scopeTag.startsWith(displayPt.actualRoute)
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
