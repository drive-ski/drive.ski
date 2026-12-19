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
import { getRegionPrimaryCorridor } from '../core/region.js';
import {
  AXIS_LIMIT_MIN,
  HISTOGRAM_MIN_OBS,
  RANGE_META,
  TARGET_TOLERANCE_MIN,
  filterItemsByRange,
  formatShortIsoDay,
  normalizeReceiptItems,
  resolveTodayIso,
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

function dedupePendingCalls(pendingRaw, todayIso, maxRows = 4) {
  const out = [];
  const seen = new Set();
  for (const p of pendingRaw || []) {
    const title = shortTripTitle(p.label || p.slug, p.best_window, p.direction || p.dir || null);
    const key = `${p.target_date || ''}|${title}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (out.length >= maxRows) break;
    const dateLabel = p.target_date && p.target_date !== todayIso ? formatShortIsoDay(p.target_date) : '';
    out.push({
      title,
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

function renderDivergingCorridorTable(items) {
  if (items.length === 0) return '';
  const byGroup = new Map();
  for (const it of items) {
    const arr = byGroup.get(it.groupLabel) || [];
    arr.push(it);
    byGroup.set(it.groupLabel, arr);
  }
  const rows = [...byGroup.entries()]
    .map(([group, arr]) => {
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
    })
    .join('');
  return (
    `<div class="ds-rc-tbl" role="table" aria-label="Accuracy by corridor">` +
    `<div class="ds-rc-tbl__head" role="row">` +
    `<span role="columnheader">Corridor</span>` +
    `<span class="ds-rc-scale" role="columnheader"><span>-30m</span><strong>Exact</strong><span>+30m</span></span>` +
    `<span class="ds-rc-tbl__r" role="columnheader">Avg</span>` +
    `</div>` +
    rows +
    `</div>`
  );
}

function renderLockedGrid(pendingItems, dateLabel) {
  if (!pendingItems || pendingItems.length === 0) return '';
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

export function buildReceiptsViewModel(receipts, rangeKey = 'today') {
  const safeRange = RANGE_META[rangeKey] ? rangeKey : 'today';
  const todayIso = resolveTodayIso(receipts);
  const scope = summarizeReceiptsScope(receipts);
  const allItems = normalizeReceiptItems(receipts);
  const currentPool = allItems.filter((it) => it.isCurrentBuild);
  const archivePool = allItems.filter((it) => !it.isCurrentBuild);
  const showingArchive = currentPool.length === 0 && archivePool.length > 0;
  const currentItems = filterItemsByRange(currentPool, safeRange, todayIso);
  const filteredArchive = filterItemsByRange(archivePool, safeRange, todayIso);
  const archiveItems = filteredArchive.length > 0 ? filteredArchive : archivePool;
  const items = showingArchive ? filteredArchive : currentItems;
  const errors = items.map((x) => x.errorMin);
  const plot = buildReceiptsPlotSvg(errors, safeRange);
  const pendingItems = dedupePendingCalls(Array.isArray(receipts?.pending_calls) ? receipts.pending_calls : [], todayIso, 4);
  const supplements = buildReceiptsSupplements(receipts);

  const count = items.length;
  const within15Count = items.filter((x) => x.within15).length;
  const within15Pct = count > 0 ? Math.round((within15Count / count) * 100) : null;
  const maeMin = count > 0 ? Math.round(items.reduce((s, x) => s + Math.abs(x.errorMin), 0) / count) : null;

  return {
    rangeKey: safeRange,
    rangeLabel: RANGE_META[safeRange].label,
    todayIso,
    scope,
    showingArchive,
    items,
    currentItems,
    archiveItems,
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
  onSelectRange,
  onTogglePicker,
}) {
  if (!bodyEl) return;
  const vm = buildReceiptsViewModel(receipts, rangeKey);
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
    if (isAwaiting) {
      subEl.textContent = 'New model live · awaiting first graded trips';
    } else if (hasCurrentRows) {
      const tripWord = vm.count === 1 ? 'trip' : 'trips';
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
      (vm.rangeKey === 'today'
        ? renderDivergingTripTable(vm.currentItems, 6)
        : renderDivergingCorridorTable(vm.currentItems));

    if (!supplements.horizonsAreArchive) {
      horizonHtml = renderHorizonLine(supplements.horizons);
    }
    if (vm.rangeKey === 'today' && vm.currentItems.length < 4 && vm.pendingItems.length > 0) {
      lockedHtml = renderLockedGrid(vm.pendingItems, scope.pendingDateLabel);
    }
  } else {
    const lockedLabel = scope.pendingDateLabel ? `Locked for ${scope.pendingDateLabel}` : 'Locked ahead';
    kpisHtml = renderKpiStrip([
      { value: String(vm.pendingItems.length), label: lockedLabel, tone: '' },
      { value: '0', label: isAwaiting ? 'Graded on new model' : 'Graded in window', tone: '' },
    ]);
    lockedHtml =
      vm.pendingItems.length > 0
        ? renderLockedGrid(vm.pendingItems, scope.pendingDateLabel)
        : `<p class="ds-hint">Upcoming calls lock automatically before departure.</p>`;
  }

  let archiveHtml = '';
  if (scope.archiveCount > 0) {
    const summaryBits = [`Prior model (${scope.archiveCount})`];
    if (Number.isFinite(scope.archiveWithin15Pct)) summaryBits.push(`${scope.archiveWithin15Pct}% within 15m`);
    if (Number.isFinite(scope.archiveMaeMin)) summaryBits.push(`±${Math.round(scope.archiveMaeMin)}m`);
    if (scope.archiveFalseClosures > 0) {
      summaryBits.push(`${scope.archiveFalseClosures} false ${scope.archiveFalseClosures === 1 ? 'closure' : 'closures'}`);
    }
    const arcHorizon = supplements.horizonsAreArchive ? renderHorizonLine(supplements.horizons) : '';
    const arcTable =
      vm.rangeKey === 'today'
        ? renderDivergingTripTable(vm.archiveItems, 6)
        : renderDivergingCorridorTable(vm.archiveItems);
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
