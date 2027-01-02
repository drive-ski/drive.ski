/**
 * drive.ski - Zero-Prose Diverging Target Receipts Sheet Renderer
 *
 * Designed for 1-second glanceability with zero callout banners or pill spam:
 *   - Bare 2- or 3-metric tabular KPI strip (only metrics that actually matter)
 *   - Unified diverging target table: every trip/corridor plots directly onto
 *     a shared +/-15m green corridor with exact AM/PM clock labels
 *   - Compact 2-column locked-ahead grid when pending calls exist
 *   - Native <details> disclosure for the pre-fix archive (honest, never hidden)
 */

import { getActualScopeMeta } from '../core/observed_actuals.js';
import { getRegionConfig, getRegionPrimaryCorridor } from '../core/region.js';
import {
  AXIS_LIMIT_MIN,
  HISTOGRAM_MIN_OBS,
  RANGE_META,
  TARGET_TOLERANCE_MIN,
  filterItemsByRange,
  formatClockLabel,
  formatShortIsoDay,
  normalizeReceiptItems,
  resolveReceiptDirKind,
  resolveReceiptSlug,
  resolveTodayIso,
  scopeReceiptItems,
  shortTripTitle,
  summarizeReceiptsScope,
} from './receipts_data.js';
import { buildReceiptsPlotSvg, buildReceiptsSupplements } from './receipts_supplements.js';

export { buildReceiptsPlotSvg };

const TRACK_W = 140;
const TRACK_H = 24;
const TRACK_MID = TRACK_W / 2;
const TRACK_HALF_SPAN = 62;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function errorToTrackX(errMin) {
  const clamped = Math.max(-AXIS_LIMIT_MIN, Math.min(AXIS_LIMIT_MIN, Number(errMin) || 0));
  return TRACK_MID + (clamped / AXIS_LIMIT_MIN) * TRACK_HALF_SPAN;
}

function missTone(absErr) {
  if (absErr <= TARGET_TOLERANCE_MIN) return 'ok';
  if (absErr >= AXIS_LIMIT_MIN) return 'bad';
  return 'warn';
}

function toneColor(tone) {
  if (tone === 'ok') return '#0f766e';
  if (tone === 'bad') return '#b91c1c';
  return '#d97706';
}

function formatSignedMin(errMin) {
  const rounded = Math.round(Number(errMin) || 0);
  if (rounded === 0) return '0m';
  return rounded > 0 ? `+${rounded}m` : `${rounded}m`;
}

function buildRowLollipopSvg(errMin) {
  const absErr = Math.abs(Number(errMin) || 0);
  const tone = missTone(absErr);
  const color = toneColor(tone);
  const x = errorToTrackX(errMin);
  const cy = TRACK_H / 2;
  return (
    `<svg class="ds-rc-lollipop" viewBox="0 0 ${TRACK_W} ${TRACK_H}" width="${TRACK_W}" height="${TRACK_H}" aria-hidden="true">` +
    `<line x1="${TRACK_MID}" y1="${cy}" x2="${x.toFixed(1)}" y2="${cy}" stroke="${color}" stroke-width="2.4" stroke-linecap="round"/>` +
    `<circle cx="${x.toFixed(1)}" cy="${cy}" r="4.5" fill="${color}"/>` +
    `</svg>`
  );
}

function buildCorridorSpreadSvg(errorsMin, pctWithin15) {
  const valid = errorsMin.filter((v) => Number.isFinite(v));
  const mean = valid.length > 0 ? valid.reduce((s, v) => s + v, 0) / valid.length : 0;
  const minErr = valid.length > 0 ? Math.min(...valid) : 0;
  const maxErr = valid.length > 0 ? Math.max(...valid) : 0;
  const tone = pctWithin15 >= 70 ? 'ok' : Math.abs(mean) >= AXIS_LIMIT_MIN ? 'bad' : 'warn';
  const color = toneColor(tone);
  const xMean = errorToTrackX(mean);
  const xMin = errorToTrackX(minErr);
  const xMax = errorToTrackX(maxErr);
  const cy = TRACK_H / 2;
  const whisker =
    valid.length > 1
      ? `<line x1="${xMin.toFixed(1)}" y1="${cy}" x2="${xMax.toFixed(1)}" y2="${cy}" stroke="${color}" stroke-width="2" opacity="0.34" stroke-linecap="round"/>`
      : '';
  return (
    `<svg class="ds-rc-lollipop" viewBox="0 0 ${TRACK_W} ${TRACK_H}" width="${TRACK_W}" height="${TRACK_H}" aria-hidden="true">` +
    whisker +
    `<circle cx="${xMean.toFixed(1)}" cy="${cy}" r="4.8" fill="${color}"/>` +
    `</svg>`
  );
}

const CO_RESORT_DISPLAY_MAP = {
  keystone: 'Keystone',
  breck: 'Breck',
  copper: 'Copper',
  vail: 'Vail',
  bc: 'Beaver Creek',
  abasin: 'A-Basin',
  loveland: 'Loveland',
  wp: 'Winter Park',
  eldora: 'Eldora',
};

function resolveActiveResortName(resortSlug, resortName = '') {
  const clean = String(resortName || '').trim();
  if (clean) return clean;
  const norm = String(resortSlug || '').trim().toLowerCase();
  if (!norm) return '';
  const cfgResorts = getRegionConfig()?.resorts;
  if (Array.isArray(cfgResorts)) {
    const hit = cfgResorts.find((r) => String(r?.slug || '').trim().toLowerCase() === norm);
    if (hit) {
      const label = String(hit.short || hit.name || '').trim();
      if (label) return label;
    }
  }
  return CO_RESORT_DISPLAY_MAP[norm] || norm.charAt(0).toUpperCase() + norm.slice(1);
}

function dedupePendingCalls(pendingRaw, todayIso, maxRows = 4) {
  const out = [];
  const seen = new Set();
  for (const p of pendingRaw || []) {
    const dirRaw = p.direction || p.dir || null;
    const title = shortTripTitle(p.label || p.slug, p.best_window, dirRaw);
    const key = `${p.target_date || ''}|${title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (out.length >= maxRows) break;
    const dateLabel = p.target_date && p.target_date !== todayIso ? formatShortIsoDay(p.target_date) : '';
    out.push({
      title,
      slug: resolveReceiptSlug(p),
      dirKind: resolveReceiptDirKind(p.label || p.slug, dirRaw),
      clock: formatClockLabel(p.best_window),
      predictedHuman: p.predicted_trunk_human || '--',
      dateLabel,
      targetDate: String(p.target_date || ''),
      isCurrentBuild: p.is_current_build === true,
    });
  }
  return out;
}

function renderDivergingTripTable(items, maxRows = 6) {
  const slice = items.slice(0, maxRows);
  if (slice.length === 0) return '';
  const rows = slice
    .map((it) => {
      const tone = missTone(Math.abs(it.errorMin));
      const deltaTxt = formatSignedMin(it.errorMin);
      const scopeTag = getActualScopeMeta(it.actScope)?.receiptTag || '';
      return (
        `<div class="ds-rc-tbl__row" role="row">` +
        `<div class="ds-rc-trip" role="cell"><strong>${esc(it.title)}</strong><span>${esc(it.predictedHuman)} → ${esc(it.actualHuman)}${esc(scopeTag)}</span></div>` +
        `<div class="ds-rc-track" role="cell">${buildRowLollipopSvg(it.errorMin)}</div>` +
        `<div class="ds-rc-miss ds-rc-miss--${tone}" role="cell">${esc(deltaTxt)}</div>` +
        `</div>`
      );
    })
    .join('');
  return (
    `<div class="ds-rc-tbl" role="table" aria-label="Forecast vs actual drive times">` +
    `<div class="ds-rc-tbl__head" role="row">` +
    `<span role="columnheader">Trip · Called → Actual</span>` +
    `<span class="ds-rc-scale" role="columnheader"><span>-30m</span><strong>Exact</strong><span>+30m</span></span>` +
    `<span class="ds-rc-tbl__r" role="columnheader">Miss</span>` +
    `</div>` +
    rows +
    `</div>`
  );
}

function buildCorridorGroupRow(group, arr) {
  const hits = arr.filter((x) => x.within15).length;
  const pct = Math.round((hits / arr.length) * 100);
  const mae = Math.round(arr.reduce((s, x) => s + Math.abs(x.errorMin), 0) / arr.length);
  const tone = pct >= 70 ? 'ok' : mae >= AXIS_LIMIT_MIN ? 'bad' : 'warn';
  const tripWord = arr.length === 1 ? 'trip' : 'trips';
  return (
    `<div class="ds-rc-tbl__row" role="row">` +
    `<div class="ds-rc-trip" role="cell"><strong>${esc(group)}</strong><span>${pct}% on target · ${arr.length} ${tripWord}</span></div>` +
    `<div class="ds-rc-track" role="cell">${buildCorridorSpreadSvg(arr.map((x) => x.errorMin), pct)}</div>` +
    `<div class="ds-rc-miss ds-rc-miss--${tone}" role="cell">±${mae}m</div>` +
    `</div>`
  );
}

function renderDivergingCorridorTable(items, { viewScope = 'global', resortName = '', blendItems = null } = {}) {
  if (items.length === 0) return '';
  let headerLabel = 'Corridor';
  let groups = [];
  if (viewScope === 'resort') {
    headerLabel = 'Scope';
    const up = items.filter((it) => it.dirKind !== 'from_mountain');
    const home = items.filter((it) => it.dirKind === 'from_mountain');
    if (up.length > 0) groups.push([`To ${resortName}`, up]);
    if (home.length > 0) groups.push([`${resortName} → Home`, home]);
    if (Array.isArray(blendItems) && blendItems.length > items.length) {
      groups.push(['All resorts', blendItems]);
    }
  } else if (viewScope === 'all_resorts') {
    headerLabel = 'All resorts';
    const up = items.filter((it) => it.dirKind !== 'from_mountain');
    const home = items.filter((it) => it.dirKind === 'from_mountain');
    if (up.length > 0) groups.push(['Going Up', up]);
    if (home.length > 0) groups.push(['Going Home', home]);
  } else {
    const byGroup = new Map();
    for (const it of items) {
      const arr = byGroup.get(it.groupLabel) || [];
      arr.push(it);
      byGroup.set(it.groupLabel, arr);
    }
    groups = [...byGroup.entries()];
  }
  const rows = groups.map(([group, arr]) => buildCorridorGroupRow(group, arr)).join('');
  return (
    `<div class="ds-rc-tbl" role="table" aria-label="Accuracy by corridor">` +
    `<div class="ds-rc-tbl__head" role="row">` +
    `<span role="columnheader">${esc(headerLabel)}</span>` +
    `<span class="ds-rc-scale" role="columnheader"><span>-30m</span><strong>Exact</strong><span>+30m</span></span>` +
    `<span class="ds-rc-tbl__r" role="columnheader">Avg</span>` +
    `</div>` +
    rows +
    `</div>`
  );
}

function renderLockedGrid(pendingItems, dateLabel, { pendingScope = 'global', resortName = '' } = {}) {
  if (!pendingItems || pendingItems.length === 0) return '';
  if (pendingScope === 'all_resorts') {
    const grouped = new Map();
    for (const p of pendingItems) {
      const key = `${p.dirKind || 'to_mountain'}|${p.clock || ''}`;
      const cur = grouped.get(key) || { dirKind: p.dirKind || 'to_mountain', clock: p.clock || '', count: 0 };
      cur.count += 1;
      grouped.set(key, cur);
    }
    const cells = [...grouped.values()]
      .map((g) => {
        const dirLabel = g.dirKind === 'from_mountain' ? 'Going Home' : 'Going Up';
        const title = g.clock ? `All resorts · ${dirLabel} · ${g.clock}` : `All resorts · ${dirLabel}`;
        const val = `${g.count} ${g.count === 1 ? 'route' : 'routes'}`;
        return `<div class="ds-rc-locked-item"><span>${esc(title)}</span><strong>${esc(val)}</strong></div>`;
      })
      .join('');
    const hint = resortName
      ? `<p class="ds-hint">${esc(resortName)} grades hourly as departures settle.</p>`
      : '';
    return (
      `<div class="ds-rc-locked">` +
      `<div class="ds-rc-micro-head"><span>Locked before departure</span>${dateLabel ? `<span class="ds-rc-micro-meta">${esc(dateLabel)}</span>` : ''}</div>` +
      `<div class="ds-rc-locked-grid">${cells}</div>` +
      hint +
      `</div>`
    );
  }
  const cells = pendingItems
    .map(
      (p) =>
        `<div class="ds-rc-locked-item">` +
        `<span>${esc(p.title)}</span>` +
        `<strong>${esc(p.predictedHuman)}</strong>` +
        `</div>`,
    )
    .join('');
  return (
    `<div class="ds-rc-locked">` +
    `<div class="ds-rc-micro-head"><span>Locked before departure</span>${dateLabel ? `<span class="ds-rc-micro-meta">${esc(dateLabel)}</span>` : ''}</div>` +
    `<div class="ds-rc-locked-grid">${cells}</div>` +
    `</div>`
  );
}

function renderKpiStrip(kpis) {
  if (!kpis || kpis.length === 0) return '';
  const cls = kpis.length === 2 ? 'ds-rc-kpis ds-rc-kpis--2' : 'ds-rc-kpis';
  return (
    `<div class="${cls}">` +
    kpis
      .map(
        (k) =>
          `<div class="ds-rc-kpi">` +
          `<strong${k.tone ? ` class="ds-rc-kpi--${k.tone}"` : ''}>${esc(k.value)}</strong>` +
          `<span>${esc(k.label)}</span>` +
          `</div>`,
      )
      .join('') +
    `</div>`
  );
}

function renderHorizonLine(horizons) {
  if (!horizons || horizons.length < 2) return '';
  const parts = horizons
    .map((h) => {
      const bits = [];
      if (Number.isFinite(h.within15Pct)) bits.push(`${h.within15Pct}%`);
      if (Number.isFinite(h.maeMin)) bits.push(`±${h.maeMin}m`);
      return bits.length > 0 ? `${h.label} ${bits.join(' ')}` : '';
    })
    .filter(Boolean);
  if (parts.length < 2) return '';
  return `<div class="ds-rc-horizon-line">${esc(parts.join(' · '))}</div>`;
}

export function buildReceiptsViewModel(receipts, rangeKey = 'today', { resortSlug = null, resortName = '' } = {}) {
  const safeRange = RANGE_META[rangeKey] ? rangeKey : 'today';
  const activeResortSlug = resortSlug ? String(resortSlug).trim().toLowerCase() : null;
  const activeResortName = activeResortSlug ? resolveActiveResortName(activeResortSlug, resortName) : '';
  const todayIso = resolveTodayIso(receipts);
  const scope = summarizeReceiptsScope(receipts);
  const allItems = normalizeReceiptItems(receipts);
  const currentPool = allItems.filter((it) => it.isCurrentBuild);
  const archivePool = allItems.filter((it) => !it.isCurrentBuild);
  const showingArchive = currentPool.length === 0 && archivePool.length > 0;
  const allCurrentItems = filterItemsByRange(currentPool, safeRange, todayIso);
  const filteredArchive = filterItemsByRange(archivePool, safeRange, todayIso);
  const globalArchiveItems = filteredArchive.length > 0 ? filteredArchive : archivePool;
  const rawPending = Array.isArray(receipts?.pending_calls) ? receipts.pending_calls : [];

  let currentScope = 'global';
  let currentItems = allCurrentItems;
  let archiveScope = 'global';
  let archiveItems = globalArchiveItems;
  let allArchiveItems = globalArchiveItems;
  let resortArchiveSummary = null;
  let pendingScope = 'global';
  let pendingItems = dedupePendingCalls(rawPending, todayIso, 4);
  let items = showingArchive ? filteredArchive : allCurrentItems;

  if (activeResortSlug) {
    const curScoped = scopeReceiptItems(allCurrentItems, activeResortSlug);
    currentScope = curScoped.scope;
    currentItems = curScoped.items;

    const resortArchivePool = archivePool.filter((it) => it.slug === activeResortSlug);
    let scopedArchiveRange = filteredArchive;
    if (resortArchivePool.length > 0) {
      const resortArchRange = filterItemsByRange(resortArchivePool, safeRange, todayIso);
      archiveItems = resortArchRange.length > 0 ? resortArchRange : resortArchivePool;
      scopedArchiveRange = resortArchRange;
      archiveScope = 'resort';
      const arcHits = resortArchivePool.filter((x) => x.within15).length;
      resortArchiveSummary = {
        count: resortArchivePool.length,
        within15Pct: Math.round((arcHits / resortArchivePool.length) * 100),
        maeMin: Math.round(resortArchivePool.reduce((s, x) => s + Math.abs(x.errorMin), 0) / resortArchivePool.length),
      };
    } else {
      archiveScope = 'all_resorts';
      archiveItems = globalArchiveItems;
      resortArchiveSummary = null;
    }
    allArchiveItems = globalArchiveItems;

    const resortPendingRaw = rawPending.filter((p) => resolveReceiptSlug(p) === activeResortSlug);
    if (resortPendingRaw.length > 0) {
      pendingScope = 'resort';
      pendingItems = dedupePendingCalls(resortPendingRaw, todayIso, 4);
    } else {
      pendingScope = 'all_resorts';
      pendingItems = dedupePendingCalls(rawPending, todayIso, 4);
    }

    items = showingArchive ? scopedArchiveRange : currentItems;
  }

  const errors = items.map((x) => x.errorMin);
  const plot = buildReceiptsPlotSvg(errors, safeRange);
  const supplements = buildReceiptsSupplements(receipts);

  const count = items.length;
  const within15Count = items.filter((x) => x.within15).length;
  const within15Pct = count > 0 ? Math.round((within15Count / count) * 100) : null;
  const maeMin = count > 0 ? Math.round(items.reduce((s, x) => s + Math.abs(x.errorMin), 0) / count) : null;

  return {
    rangeKey: safeRange,
    rangeLabel: RANGE_META[safeRange].label,
    activeResortSlug,
    activeResortName,
    currentScope,
    archiveScope,
    pendingScope,
    todayIso,
    scope,
    showingArchive,
    items,
    currentItems,
    allCurrentItems,
    archiveItems,
    allArchiveItems,
    resortArchiveSummary,
    pendingItems,
    supplements,
    count,
    within15Count,
    within15Pct,
    maeMin,
    plotMode: plot.mode,
    plotSvg: plot.svg,
  };
}

export function renderReceiptsSheetContent({
  rangeBtn,
  subEl,
  bodyEl,
  receipts,
  rangeKey = 'today',
  showPicker = false,
  resortSlug = null,
  resortName = '',
  onSelectRange,
  onTogglePicker,
}) {
  if (!bodyEl) return;
  const vm = buildReceiptsViewModel(receipts, rangeKey, { resortSlug, resortName });
  const { scope, supplements } = vm;
  const isAwaiting = scope.mode === 'awaiting_current_build';
  const hasCurrentRows = !isAwaiting && vm.currentItems.length > 0;

  if (rangeBtn) {
    rangeBtn.textContent = vm.rangeLabel;
    rangeBtn.setAttribute('aria-expanded', String(Boolean(showPicker)));
    rangeBtn.onclick = () => {
      if (typeof onTogglePicker === 'function') onTogglePicker();
    };
  }
  const trunk = getRegionPrimaryCorridor() || 'I-70';
  if (subEl) {
    const tripWord = vm.count === 1 ? 'trip' : 'trips';
    if (vm.activeResortSlug) {
      if (isAwaiting) {
        subEl.textContent = `${vm.activeResortName} · new model live · awaiting graded trips`;
      } else if (hasCurrentRows && vm.currentScope === 'resort') {
        subEl.textContent =
          vm.rangeKey === 'today'
            ? `${vm.activeResortName} · locked calls vs. ${trunk} radar & cameras`
            : `${vm.activeResortName} · ${vm.count} graded ${tripWord} · ${trunk} radar & cameras`;
      } else if (hasCurrentRows && vm.currentScope === 'all_resorts') {
        subEl.textContent = `All resorts · ${vm.count} graded ${tripWord} · ${trunk} radar & cameras`;
      } else {
        subEl.textContent = `${vm.activeResortName} · locked calls vs. ${trunk} radar & cameras`;
      }
    } else if (isAwaiting) {
      subEl.textContent = 'New model live · awaiting first graded trips';
    } else if (hasCurrentRows) {
      subEl.textContent =
        vm.rangeKey === 'today'
          ? `Locked calls vs. ${trunk} radar & cameras`
          : `${vm.count} graded ${tripWord} · ${trunk} radar & cameras`;
    } else {
      subEl.textContent = `Locked calls vs. ${trunk} radar & cameras`;
    }
  }

  const pickerHtml = showPicker
    ? `<div class="ds-grid-pills ds-rc-picker" role="group" aria-label="Accuracy time range">` +
      Object.entries(RANGE_META)
        .map(
          ([k, meta]) =>
            `<button type="button" class="ds-choice" data-rc-range="${k}" aria-pressed="${k === vm.rangeKey}">${esc(meta.label)}</button>`,
        )
        .join('') +
      `</div>`
    : '';

  let kpisHtml = '';
  let mainVisualHtml = '';
  let lockedHtml = '';
  let horizonHtml = '';

  if (hasCurrentRows) {
    const hitValue = vm.count <= 4 ? `${vm.within15Count} of ${vm.count}` : `${vm.within15Pct}%`;
    const hitTone = vm.within15Pct >= 75 ? 'ok' : vm.within15Pct < 50 ? 'warn' : '';
    const hasClosureEvents = scope.closureEvents > 0 && Number.isFinite(scope.closureHits);
    const closureValue = hasClosureEvents
      ? `${scope.closureHits} of ${scope.closureEvents}`
      : String(scope.currentFalseClosures);
    const closureLabel = hasClosureEvents ? 'Closures caught' : 'False closures';
    const closureTone = hasClosureEvents
      ? scope.closureHits >= scope.closureEvents && scope.currentFalseClosures === 0
        ? 'ok'
        : 'warn'
      : scope.currentFalseClosures === 0
        ? 'ok'
        : 'warn';

    kpisHtml = renderKpiStrip([
      { value: hitValue, label: 'Within 15 min', tone: hitTone },
      { value: `±${vm.maeMin}m`, label: 'Typical miss', tone: '' },
      { value: closureValue, label: closureLabel, tone: closureTone },
    ]);

    const histHtml =
      vm.rangeKey !== 'today' && vm.currentItems.length >= HISTOGRAM_MIN_OBS
        ? `<div class="ds-rc-hist">${vm.plotSvg}</div>`
        : '';
    mainVisualHtml =
      histHtml +
      (vm.rangeKey === 'today' && vm.currentScope !== 'all_resorts'
        ? renderDivergingTripTable(vm.currentItems, 6)
        : renderDivergingCorridorTable(vm.currentItems, {
            viewScope: vm.currentScope,
            resortName: vm.activeResortName,
            blendItems: vm.currentScope === 'resort' ? vm.allCurrentItems : null,
          }));

    if (!supplements.horizonsAreArchive) {
      horizonHtml = renderHorizonLine(supplements.horizons);
    }
    if (vm.rangeKey === 'today' && vm.currentItems.length < 4 && vm.pendingItems.length > 0) {
      lockedHtml = renderLockedGrid(vm.pendingItems, scope.pendingDateLabel, {
        pendingScope: vm.pendingScope,
        resortName: vm.activeResortName,
      });
    }
  } else {
    const lockedLabel =
      vm.pendingScope === 'all_resorts'
        ? scope.pendingDateLabel
          ? `All resorts · ${scope.pendingDateLabel}`
          : 'Locked across corridor'
        : scope.pendingDateLabel
          ? `Locked for ${scope.pendingDateLabel}`
          : 'Locked ahead';
    kpisHtml = renderKpiStrip([
      { value: String(vm.pendingItems.length), label: lockedLabel, tone: '' },
      { value: '0', label: isAwaiting ? 'Graded on new model' : 'Graded in window', tone: '' },
    ]);
    lockedHtml =
      vm.pendingItems.length > 0
        ? renderLockedGrid(vm.pendingItems, scope.pendingDateLabel, {
            pendingScope: vm.pendingScope,
            resortName: vm.activeResortName,
          })
        : `<p class="ds-hint">Upcoming calls lock automatically before departure.</p>`;
  }

  let archiveHtml = '';
  if (scope.archiveCount > 0) {
    let summaryBits;
    let arcHorizon = '';
    let arcTable = '';
    if (vm.archiveScope === 'resort' && vm.resortArchiveSummary) {
      summaryBits = [
        `Prior model · ${vm.activeResortName} (${vm.resortArchiveSummary.count})`,
        `${vm.resortArchiveSummary.within15Pct}% within 15m`,
        `±${vm.resortArchiveSummary.maeMin}m`,
      ];
      arcTable =
        vm.rangeKey === 'today'
          ? renderDivergingTripTable(vm.archiveItems, 6)
          : renderDivergingCorridorTable(vm.archiveItems, {
              viewScope: 'resort',
              resortName: vm.activeResortName,
              blendItems: vm.allArchiveItems,
            });
    } else if (vm.archiveScope === 'all_resorts') {
      summaryBits = [`Prior model · All resorts (${scope.archiveCount})`];
      if (Number.isFinite(scope.archiveWithin15Pct)) summaryBits.push(`${scope.archiveWithin15Pct}% within 15m`);
      if (Number.isFinite(scope.archiveMaeMin)) summaryBits.push(`±${Math.round(scope.archiveMaeMin)}m`);
      if (scope.archiveFalseClosures > 0) {
        summaryBits.push(`${scope.archiveFalseClosures} false ${scope.archiveFalseClosures === 1 ? 'closure' : 'closures'}`);
      }
      arcHorizon = supplements.horizonsAreArchive ? renderHorizonLine(supplements.horizons) : '';
      arcTable = renderDivergingCorridorTable(vm.archiveItems, { viewScope: 'all_resorts' });
    } else {
      summaryBits = [`Prior model (${scope.archiveCount})`];
      if (Number.isFinite(scope.archiveWithin15Pct)) summaryBits.push(`${scope.archiveWithin15Pct}% within 15m`);
      if (Number.isFinite(scope.archiveMaeMin)) summaryBits.push(`±${Math.round(scope.archiveMaeMin)}m`);
      if (scope.archiveFalseClosures > 0) {
        summaryBits.push(`${scope.archiveFalseClosures} false ${scope.archiveFalseClosures === 1 ? 'closure' : 'closures'}`);
      }
      arcHorizon = supplements.horizonsAreArchive ? renderHorizonLine(supplements.horizons) : '';
      arcTable =
        vm.rangeKey === 'today'
          ? renderDivergingTripTable(vm.archiveItems, 6)
          : renderDivergingCorridorTable(vm.archiveItems);
    }
    const openAttr = isAwaiting && vm.rangeKey !== 'today' ? ' open' : '';
    archiveHtml =
      `<details class="ds-rc-archive"${openAttr}>` +
      `<summary class="ds-rc-archive__sum">${esc(summaryBits.join(' · '))}</summary>` +
      `<div class="ds-rc-archive__body">${arcHorizon}${arcTable}</div>` +
      `</details>`;
  }

  bodyEl.innerHTML =
    pickerHtml +
    kpisHtml +
    mainVisualHtml +
    horizonHtml +
    lockedHtml +
    archiveHtml +
    `<div class="ds-why-foot">` +
    `<span class="ds-rc-foot-note">${esc(trunk)} radar &amp; cameras · locked before departure</span>` +
    `<div class="ds-links-row"><a href="api/v1/receipts.json" target="_blank" rel="noopener">receipts.json</a></div>` +
    `</div>`;

  bodyEl.querySelectorAll('[data-rc-range]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (typeof onSelectRange === 'function') onSelectRange(btn.dataset.rcRange);
    });
  });
}
