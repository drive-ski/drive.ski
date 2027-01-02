/**
 * drive.ski - Pure data normalization, range filtering, 10m dot globbing,
 * and 5m histogram binning for the simplified "How We Did" accuracy sheet.
 */

import { normalizeActualScope } from '../core/observed_actuals.js';
import { getRegionConfig, getRegionCorridorMeta, resolveDirectionSemantics } from '../core/region.js';

export const RANGE_META = {
  today: { label: 'Today', days: 1 },
  week: { label: 'Last week', days: 7 },
  month: { label: 'Last month', days: 30 },
};

export const TARGET_TOLERANCE_MIN = 15;
export const CLUSTER_WINDOW_MIN = 10;
export const HISTOGRAM_MIN_OBS = 16;
export const AXIS_LIMIT_MIN = 30;
export const HIST_BIN_WIDTH_MIN = 5;

function parseIsoDayMs(isoDate) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

export function resolveTodayIso(receipts) {
  const m = String(receipts?.local_time || receipts?.generated_at_utc || '').match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : null;
}

/**
 * Format a window or hour string like "7:00 AM - 8:00 AM" into crisp,
 * unambiguous clock text ("7 AM", "6:30 AM", "4 PM").
 */
export function formatClockLabel(windowOrHour) {
  const m = String(windowOrHour || '').match(/^(\d{1,2}):(\d{2})\s*([AP]M)/i);
  if (!m) return '';
  const hr = Number(m[1]);
  const min = m[2];
  const meridiem = m[3].toUpperCase();
  return min === '00' ? `${hr} ${meridiem}` : `${hr}:${min} ${meridiem}`;
}

const HIGHWAY_PREFIX_RE = /^(?:I|US|CO|CA|SR|NV|UT|WA|OR|WY|MT|HWY)-\d+\s+(?:WB|EB|NB|SB)\s*->\s*/i;
const HIGHWAY_RETURN_RE = /\s*->\s*(?:I|US|CO|CA|SR|NV|UT|WA|OR|WY|MT|HWY)-\d+\s+(?:WB|EB|NB|SB)$/i;
const CORRIDOR_ID_RE = /\b((?:I|US|CO|CA|SR|NV|UT|WA|OR|WY|MT|HWY)-\d+)\b/i;

function isGoingHomeReceipt(label, direction = null) {
  const dirClean = String(direction || '').trim().toLowerCase();
  if (dirClean === 'from_mountain' || dirClean === 'home') return true;
  if (dirClean === 'to_mountain' || dirClean === 'up') return false;
  const sem = resolveDirectionSemantics();
  if (dirClean && sem.legacyKeys?.from_mountain && dirClean === sem.legacyKeys.from_mountain) return true;
  if (dirClean && sem.legacyKeys?.to_mountain && dirClean === sem.legacyKeys.to_mountain) return false;

  const s = String(label || '');
  const corrMatch = s.match(CORRIDOR_ID_RE);
  const meta = getRegionCorridorMeta(corrMatch ? corrMatch[1].toUpperCase() : null);
  if (meta.to_mountain === 'EB') {
    if (/\bWB\b/i.test(s) && !HIGHWAY_PREFIX_RE.test(s)) return true;
    if (/->\s*(?:I|US|CO|CA|SR|NV|UT|WA|OR|WY|MT|HWY)-\d+\s+WB\b/i.test(s)) return true;
    return false;
  }
  return /->\s*I-70\s+EB/i.test(s) || /\bEB\b/i.test(s);
}

export function shortTripTitle(label, windowOrHour, direction = null) {
  let clean = String(label || 'Corridor')
    .replace(HIGHWAY_PREFIX_RE, '')
    .replace(HIGHWAY_RETURN_RE, ' → Home')
    .replace(/Breckenridge/gi, 'Breck')
    .replace(/Copper Mountain/gi, 'Copper')
    .replace(/Arapahoe Basin/gi, 'A-Basin')
    .replace(/->/g, '→')
    .trim();
  if (isGoingHomeReceipt(label, direction) && !clean.includes('→ Home') && !HIGHWAY_RETURN_RE.test(String(label || ''))) {
    clean = clean.replace(/\s+(?:EB|WB|NB|SB)$/i, ' → Home');
  }
  const clock = formatClockLabel(windowOrHour);
  return clock ? `${clean} · ${clock}` : clean;
}

export function shortCorridorGroup(label, direction = null) {
  const s = String(label || 'Corridor');
  if (isGoingHomeReceipt(s, direction)) return 'Going Home';
  return s
    .replace(/^((?:I|US|CO|CA|SR|NV|UT|WA|OR|WY|MT|HWY)-\d+)\s+(?:WB|EB|NB|SB)\s*->\s*/i, '$1 → ')
    .replace(/Breckenridge/gi, 'Breck')
    .replace(/Copper Mountain/gi, 'Copper')
    .replace(/Arapahoe Basin/gi, 'A-Basin')
    .replace(/->/g, '→')
    .trim();
}

export function formatShortIsoDay(isoDate) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return '';
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const mo = months[Number(m[2]) - 1];
  return mo ? `${mo} ${Number(m[3])}` : '';
}

function cleanPlainLine(text) {
  return String(text ?? '').replace(/\u2014/g, ' - ').replace(/\u2013/g, '-').trim();
}

/**
 * Inspect receipts.json metadata to separate updated-model performance from the
 * pre-fix archive honestly (supports both v2.0 top-level blocks and legacy summary fields).
 */
export function summarizeReceiptsScope(receipts) {
  const summary = receipts?.summary || {};
  const curBlock = receipts?.current_build && typeof receipts.current_build === 'object' ? receipts.current_build : null;
  const arcBlock = receipts?.pre_fix_archive && typeof receipts.pre_fix_archive === 'object' ? receipts.pre_fix_archive : null;
  const pendingRaw = Array.isArray(receipts?.pending_calls) ? receipts.pending_calls : [];

  const rawCur = curBlock?.count ?? summary.current_build_count ?? summary.current_build_graded_count;
  const hasCurField = rawCur !== undefined && rawCur !== null && Number.isFinite(Number(rawCur));
  const currentBuildCount = hasCurField ? Math.max(0, Math.round(Number(rawCur))) : null;

  const rawArc = arcBlock?.count ?? summary.archive_count;
  const archiveCount = rawArc !== undefined && rawArc !== null && Number.isFinite(Number(rawArc))
    ? Math.max(0, Math.round(Number(rawArc)))
    : 0;

  const pendingCount = pendingRaw.length > 0
    ? pendingRaw.length
    : (Number.isFinite(Number(summary.pending_count)) ? Math.max(0, Math.round(Number(summary.pending_count))) : 0);

  const metricsScope = String(summary.metrics_scope || '');
  const isAwaitingCurrent =
    metricsScope === 'awaiting_current_build' ||
    (currentBuildCount === 0 && (archiveCount > 0 || pendingCount > 0));

  const archiveFalseClosures = Math.max(
    0,
    Math.round(
      Number(
        arcBlock?.false_closure_count ??
        arcBlock?.closure_scorecard?.false_closures ??
        summary.archive_false_closure_count ??
        (isAwaitingCurrent ? receipts?.closure_scorecard?.false_closures : 0) ??
        0,
      ) || 0,
    ),
  );

  const currentFalseClosures = isAwaitingCurrent
    ? 0
    : Math.max(
        0,
        Math.round(
          Number(
            curBlock?.false_closure_count ??
            curBlock?.closure_scorecard?.false_closures ??
            receipts?.closure_scorecard?.false_closures ??
            summary.false_closure_count ??
            0,
          ) || 0,
        ),
      );

  const archiveMaeMin = Number.isFinite(Number(arcBlock?.mae_min ?? summary.archive_mae_min))
    ? Number(arcBlock?.mae_min ?? summary.archive_mae_min)
    : null;
  const archiveWithin15Pct = Number.isFinite(Number(arcBlock?.within_15m_pct ?? summary.archive_within_15m_pct))
    ? Math.round(Number(arcBlock?.within_15m_pct ?? summary.archive_within_15m_pct))
    : null;

  let mode = 'current';
  if (isAwaitingCurrent) {
    mode = 'awaiting_current_build';
  } else if (currentBuildCount !== null && currentBuildCount > 0 && archiveCount > currentBuildCount) {
    mode = 'archive_dominant';
  }

  let statusNote = summary.status_note ? cleanPlainLine(summary.status_note) : '';
  if (!statusNote && mode === 'awaiting_current_build') {
    const pendingPart = pendingCount > 0
      ? `${pendingCount} upcoming ${pendingCount === 1 ? 'call' : 'calls'} locked below`
      : 'upcoming calls lock automatically before departure';
    const arcFalsePart = archiveFalseClosures > 0
      ? ` (including ${archiveFalseClosures} false closure ${archiveFalseClosures === 1 ? 'call' : 'calls'})`
      : '';
    statusNote = archiveCount > 0
      ? `Collecting first settled trips on the updated timing model (${pendingPart}). ${archiveCount} pre-fix archive ${archiveCount === 1 ? 'check' : 'checks'}${arcFalsePart} remain visible below.`
      : `Collecting first settled trips on the updated timing model (${pendingPart}).`;
  } else if (!statusNote && mode === 'archive_dominant') {
    const arcFalsePart = archiveFalseClosures > 0
      ? `, including ${archiveFalseClosures} false closure ${archiveFalseClosures === 1 ? 'call' : 'calls'}`
      : '';
    statusNote = `${currentBuildCount} settled ${currentBuildCount === 1 ? 'check' : 'checks'} on the updated timing model so far. ${archiveCount} pre-fix archive ${archiveCount === 1 ? 'check' : 'checks'}${arcFalsePart} are kept separately in receipts.json.`;
  }

  const currentClosureSc = curBlock?.closure_scorecard || (!isAwaitingCurrent ? receipts?.closure_scorecard : null);
  const rawClosureEvents = currentClosureSc?.quarantined_closure_slots ?? currentClosureSc?.closure_events ?? currentClosureSc?.closure_slots ?? 0;
  const closureEvents = isAwaitingCurrent ? 0 : Math.max(0, Math.round(Number(rawClosureEvents) || 0));
  const rawClosureHits = currentClosureSc?.closure_hits ?? currentClosureSc?.hits;
  const closureHits =
    !isAwaitingCurrent && rawClosureHits !== undefined && rawClosureHits !== null && Number.isFinite(Number(rawClosureHits))
      ? Math.max(0, Math.round(Number(rawClosureHits)))
      : null;

  const pendingDates = [...new Set(pendingRaw.map((p) => String(p?.target_date || '')).filter(Boolean))];
  const pendingDateLabel = pendingDates.length === 1 ? formatShortIsoDay(pendingDates[0]) : '';
  const pendingHasCurrentBuild = pendingRaw.some((p) => p?.is_current_build === true);

  return {
    mode,
    currentBuildCount,
    archiveCount,
    archiveFalseClosures,
    currentFalseClosures,
    closureEvents,
    closureHits,
    pendingCount,
    pendingDateLabel,
    pendingHasCurrentBuild,
    archiveMaeMin,
    archiveWithin15Pct,
    statusNote,
    modelRev: String(curBlock?.model_rev || summary.model_rev || ''),
  };
}

const CO_RECEIPT_SLUG_ALIASES = [
  ['breck', /(?<![a-z0-9])(?:breckenridge|breck)(?![a-z0-9])/i],
  ['vail', /(?<![a-z0-9])vail(?![a-z0-9])/i],
  ['keystone', /(?<![a-z0-9])keystone(?![a-z0-9])/i],
  ['copper', /(?<![a-z0-9])copper(?:\s+mountain)?(?![a-z0-9])/i],
  ['bc', /(?<![a-z0-9])beaver\s+creek(?![a-z0-9])/i],
  ['abasin', /(?<![a-z0-9])(?:arapahoe\s+basin|a-basin)(?![a-z0-9])/i],
  ['loveland', /(?<![a-z0-9])loveland(?![a-z0-9])/i],
  ['wp', /(?<![a-z0-9])winter\s+park(?![a-z0-9])/i],
  ['eldora', /(?<![a-z0-9])eldora(?![a-z0-9])/i],
];

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function resolveReceiptSlug(row) {
  const direct = String(row?.slug || '').trim().toLowerCase();
  if (direct) return direct;
  const label = String(row?.label || '').trim();
  if (!label) return null;
  const cfgResorts = getRegionConfig()?.resorts;
  if (Array.isArray(cfgResorts)) {
    for (const r of cfgResorts) {
      const slug = String(r?.slug || '').trim().toLowerCase();
      if (!slug) continue;
      for (const cand of [r.name, r.short, slug]) {
        const clean = String(cand || '').trim();
        if (!clean) continue;
        const re = new RegExp(`(?<![a-z0-9])${escapeRegex(clean)}(?![a-z0-9])`, 'i');
        if (re.test(label)) return slug;
      }
    }
  }
  for (const [slug, re] of CO_RECEIPT_SLUG_ALIASES) {
    if (re.test(label)) return slug;
  }
  return null;
}

export function resolveReceiptDirKind(label, direction = null) {
  return isGoingHomeReceipt(label, direction) ? 'from_mountain' : 'to_mountain';
}

export function scopeReceiptItems(items, resortSlug) {
  const normSlug = String(resortSlug || '').trim().toLowerCase();
  if (!normSlug) return { scope: 'global', items, allItems: items };
  const matched = items.filter((it) => it.slug === normSlug);
  if (matched.length > 0) return { scope: 'resort', items: matched, allItems: items };
  return { scope: 'all_resorts', items, allItems: items };
}

/**
 * Extract clean, deduplicated user-facing observations from receipts.json.
 * Tags each row with `isCurrentBuild` so the UI never blends pre-fix archive
 * checks into updated-model accuracy totals.
 */
export function normalizeReceiptItems(receipts) {
  const scope = summarizeReceiptsScope(receipts);
  const currentRev = scope.modelRev;
  const gradedRaw = Array.isArray(receipts?.graded_receipts) ? receipts.graded_receipts : [];
  const hourlyRaw = Array.isArray(receipts?.hourly_postmortems) ? receipts.hourly_postmortems : [];

  const dedupGraded = new Map();
  for (const g of gradedRaw) {
    if (!Number.isFinite(g?.error_min)) continue;
    const isCurrentBuild =
      typeof g.is_current_build === 'boolean'
        ? g.is_current_build
        : g.build_scope
          ? g.build_scope === 'current_build'
          : scope.mode !== 'awaiting_current_build';
    const key = `${isCurrentBuild ? 'cur' : 'arc'}|${g.target_date || ''}|${g.label || ''}|${g.best_window || ''}`;
    const prev = dedupGraded.get(key);
    if (!prev || (g.freeze_tag === 'd0_am' && prev.freeze_tag !== 'd0_am')) {
      const gDir = g.direction || g.dir || null;
      dedupGraded.set(key, {
        targetDate: String(g.target_date || ''),
        slug: resolveReceiptSlug(g),
        dirKind: resolveReceiptDirKind(g.label, gDir),
        label: String(g.label || ''),
        groupLabel: shortCorridorGroup(g.label, gDir),
        title: shortTripTitle(g.label, g.best_window, gDir),
        predictedHuman: g.predicted_trunk_human || g.predicted_duration_human || '--',
        actualHuman: g.actual_trunk_human || '--',
        errorMin: Number(g.error_min),
        within15: Math.abs(Number(g.error_min)) <= TARGET_TOLERANCE_MIN,
        modelRev: String(g.model_rev || ''),
        isCurrentBuild,
        buildScope: isCurrentBuild ? 'current_build' : 'pre_fix_archive',
        actScope: normalizeActualScope(g.act_scope),
        freezeTag: String(g.freeze_tag || ''),
        kind: 'window',
      });
    }
  }

  const items = [...dedupGraded.values()];
  const seenKeys = new Set(items.map((x) => `${x.isCurrentBuild ? 'cur' : 'arc'}|${x.targetDate}|${x.title}`));

  for (const h of hourlyRaw) {
    if (!Number.isFinite(h?.error_min)) continue;
    const hasExplicitScope = typeof h.is_current_build === 'boolean' || Boolean(h.build_scope);
    const isCurrentBuild =
      typeof h.is_current_build === 'boolean'
        ? h.is_current_build
        : h.build_scope
          ? h.build_scope === 'current_build'
          : Boolean(currentRev && h.model_rev === currentRev);
    const isExplicitArchive = h.build_scope === 'pre_fix_archive' || h.is_current_build === false;
    if (!isCurrentBuild && !(hasExplicitScope && isExplicitArchive)) continue;
    const hDir = h.direction || h.dir || null;
    const title = shortTripTitle(h.label || h.slug, h.hour_label || '', hDir);
    const scopePrefix = isCurrentBuild ? 'cur' : 'arc';
    const key = `${scopePrefix}|${h.target_date || ''}|${title}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    items.push({
      targetDate: String(h.target_date || ''),
      slug: resolveReceiptSlug(h),
      dirKind: resolveReceiptDirKind(h.label || h.slug, hDir),
      label: String(h.label || h.slug || ''),
      groupLabel: shortCorridorGroup(h.label || h.slug, hDir),
      title,
      predictedHuman: h.predicted_human || '--',
      actualHuman: h.actual_human || '--',
      errorMin: Number(h.error_min),
      within15: Math.abs(Number(h.error_min)) <= TARGET_TOLERANCE_MIN,
      modelRev: String(h.model_rev || ''),
      isCurrentBuild,
      buildScope: isCurrentBuild ? 'current_build' : 'pre_fix_archive',
      actScope: normalizeActualScope(h.act_scope),
      freezeTag: '',
      kind: 'hourly',
    });
  }

  return items;
}

export function filterItemsByRange(items, rangeKey, todayIso) {
  const meta = RANGE_META[rangeKey] || RANGE_META.today;
  const todayMs = parseIsoDayMs(todayIso);
  if (todayMs === null) return items.slice();
  const maxAgeMs = (meta.days - 1) * 86400000;
  return items.filter((item) => {
    const ms = parseIsoDayMs(item.targetDate);
    if (ms === null) return false;
    const age = todayMs - ms;
    return age >= 0 && age <= maxAgeMs;
  });
}

/**
 * Greedily cluster error observations within CLUSTER_WINDOW_MIN (10m) into
 * non-overlapping bubbles with sqrt-scaled radii.
 */
export function clusterDotObservations(errorsMin) {
  const clamped = errorsMin
    .filter((v) => Number.isFinite(v))
    .map((v) => Math.max(-AXIS_LIMIT_MIN, Math.min(AXIS_LIMIT_MIN, v)))
    .sort((a, b) => a - b);

  const clusters = [];
  for (const val of clamped) {
    const last = clusters[clusters.length - 1];
    if (last && val - last.minVal <= CLUSTER_WINDOW_MIN) {
      last.values.push(val);
      last.maxVal = val;
      last.mean = last.values.reduce((s, x) => s + x, 0) / last.values.length;
    } else {
      clusters.push({ values: [val], minVal: val, maxVal: val, mean: val });
    }
  }

  const mapped = clusters.map((c) => {
    const count = c.values.length;
    const r = count === 1 ? 5.5 : Math.min(15.5, 8.2 + Math.sqrt(count) * 2.1);
    const x = 160 + (c.mean / AXIS_LIMIT_MIN) * 144;
    const inTarget = Math.abs(c.mean) <= TARGET_TOLERANCE_MIN;
    return { count, mean: c.mean, r, x, inTarget };
  });

  for (let i = 1; i < mapped.length; i += 1) {
    const prev = mapped[i - 1];
    const cur = mapped[i];
    const minDist = prev.r + cur.r + 3;
    if (cur.x - prev.x < minDist) {
      cur.x = Math.min(308 - cur.r, prev.x + minDist);
    }
  }
  return mapped;
}

/**
 * Build 12 fixed 5-minute histogram bins across [-30, +30] minutes (Scale B).
 */
export function buildErrorHistogramBins(errorsMin) {
  const bins = [];
  for (let lo = -AXIS_LIMIT_MIN; lo < AXIS_LIMIT_MIN; lo += HIST_BIN_WIDTH_MIN) {
    const hi = lo + HIST_BIN_WIDTH_MIN;
    const center = (lo + hi) / 2;
    bins.push({
      lo,
      hi,
      center,
      count: 0,
      inTarget: Math.abs(center) <= TARGET_TOLERANCE_MIN,
    });
  }
  for (const raw of errorsMin) {
    if (!Number.isFinite(raw)) continue;
    const clamped = Math.max(-AXIS_LIMIT_MIN, Math.min(AXIS_LIMIT_MIN - 0.001, raw));
    const idx = Math.max(0, Math.min(bins.length - 1, Math.floor((clamped + AXIS_LIMIT_MIN) / HIST_BIN_WIDTH_MIN)));
    bins[idx].count += 1;
  }
  return bins;
}
