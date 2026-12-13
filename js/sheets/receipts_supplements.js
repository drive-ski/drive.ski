/**
 * drive.ski - Receipts Supplements & Accuracy Target Plot SVG Builders
 *
 * Extracted from view_model.js and sheets/receipts.js to keep both modules lean
 * and prevent circular imports while preserving 100% public export parity.
 */

import {
  AXIS_LIMIT_MIN,
  HISTOGRAM_MIN_OBS,
  buildErrorHistogramBins,
  clusterDotObservations,
} from './receipts_data.js';

function escAttr(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatDurationFallback(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return '--';
  const totalMin = Math.max(1, Math.round(seconds / 60));
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}m`;
}

function cleanLine(text) {
  return String(text ?? '').replace(/\u2014/g, ' - ').replace(/\u2013/g, '-').trim();
}

function summarizeHorizon(rows, label, key) {
  const valid = rows.filter((r) => Number.isFinite(r?.error_min));
  if (valid.length === 0) return null;
  const hits = valid.filter((r) => Math.abs(Number(r.error_min)) <= 15).length;
  const maeMin = Math.round(valid.reduce((s, r) => s + Math.abs(Number(r.error_min)), 0) / valid.length);
  return { key, label, count: valid.length, within15Pct: Math.round((hits / valid.length) * 100), maeMin };
}

function readHorizon(obj, label, key) {
  const count = Number(obj?.count ?? obj?.n ?? obj?.graded_count ?? 0);
  if (!obj || !Number.isFinite(count) || count <= 0) return null;
  const w15 = obj.within_15m_pct ?? obj.hit_within_15m_pct;
  return {
    key,
    label,
    count,
    within15Pct: Number.isFinite(w15) ? Math.round(w15) : null,
    maeMin: Number.isFinite(obj.mae_min) ? Math.round(obj.mae_min) : null,
  };
}

function extractHorizons(obj) {
  if (!obj || typeof obj !== 'object') return [];
  return [
    readHorizon(obj.night_before || obj.d1_eve || obj.d1_1800, 'Night-before', 'night_before'),
    readHorizon(obj.morning_of || obj.d0_am || obj.d0_0500, 'Morning-of', 'morning_of'),
  ].filter(Boolean);
}

export function buildReceiptsSupplements(receipts) {
  if (!receipts || typeof receipts !== 'object') {
    return { horizons: [], horizonsAreArchive: false, closureNotice: null, dailySummaries: [], dailyAreArchive: false };
  }

  const summary = receipts.summary || {};
  const curBlock = receipts.current_build && typeof receipts.current_build === 'object' ? receipts.current_build : null;
  const arcBlock = receipts.pre_fix_archive && typeof receipts.pre_fix_archive === 'object' ? receipts.pre_fix_archive : null;
  const rawCur = curBlock?.count ?? summary.current_build_count;
  const isAwaitingCurrent =
    summary.metrics_scope === 'awaiting_current_build' ||
    (rawCur !== undefined && rawCur !== null && Number(rawCur) === 0);

  const graded = Array.isArray(receipts.graded_receipts) ? receipts.graded_receipts : [];
  let horizons = extractHorizons(receipts.horizon_summary);
  let horizonsAreArchive = false;
  if (horizons.length === 0) horizons = extractHorizons(curBlock?.by_horizon);
  if (horizons.length === 0) {
    const curGraded = graded.filter((g) => g?.is_current_build === true || g?.build_scope === 'current_build');
    if (curGraded.length > 0) {
      horizons = [
        summarizeHorizon(curGraded.filter((g) => /^(d1|night)/i.test(String(g?.freeze_tag || g?.horizon || ''))), 'Night-before', 'night_before'),
        summarizeHorizon(curGraded.filter((g) => /^(d0|morning)/i.test(String(g?.freeze_tag || g?.horizon || ''))), 'Morning-of', 'morning_of'),
      ].filter(Boolean);
    }
  }
  if (horizons.length === 0) {
    const arcHorizons = extractHorizons(arcBlock?.by_horizon);
    if (arcHorizons.length > 0) {
      horizons = arcHorizons;
      horizonsAreArchive = true;
    } else if (graded.length > 0) {
      horizons = [
        summarizeHorizon(graded.filter((g) => /^(d1|night)/i.test(String(g?.freeze_tag || g?.horizon || ''))), 'Night-before', 'night_before'),
        summarizeHorizon(graded.filter((g) => /^(d0|morning)/i.test(String(g?.freeze_tag || g?.horizon || ''))), 'Morning-of', 'morning_of'),
      ].filter(Boolean);
      horizonsAreArchive = isAwaitingCurrent || graded.every((g) => g?.is_current_build === false || g?.build_scope === 'pre_fix_archive');
    }
  }

  let closureNotice = null;
  const cs = curBlock?.closure_scorecard || receipts.closure_scorecard;
  const slots = Number(cs?.quarantined_closure_slots ?? cs?.closure_events ?? cs?.closure_slots ?? 0);
  const archiveFalse = Math.max(
    0,
    Math.round(
      Number(
        arcBlock?.false_closure_count ??
        arcBlock?.closure_scorecard?.false_closures ??
        summary.archive_false_closure_count ??
        (isAwaitingCurrent ? cs?.false_closures : 0) ??
        0,
      ) || 0,
    ),
  );
  const curFalse = isAwaitingCurrent
    ? 0
    : Math.max(0, Math.round(Number(curBlock?.false_closure_count ?? cs?.false_closures ?? 0) || 0));

  if (Number.isFinite(slots) && slots > 0) {
    const rawHits = cs.closure_hits ?? cs.hits;
    const unit = slots === 1 ? 'closure window' : 'closure windows';
    closureNotice = Number.isFinite(rawHits)
      ? `Closures graded separately: caught ${Math.round(rawHits)} of ${slots} highway ${unit}.`
      : `Closures graded separately: ${slots} highway ${unit} excluded from normal drive-time averages.`;
    if (curFalse > 0) closureNotice += ` ${curFalse} false closure ${curFalse === 1 ? 'call' : 'calls'} logged.`;
  } else if (curFalse > 0) {
    closureNotice = `Closure tracking: ${curFalse} false closure ${curFalse === 1 ? 'call' : 'calls'} logged on open highways.`;
  } else if (archiveFalse > 0) {
    closureNotice = `Pre-fix archive logged ${archiveFalse} false closure ${archiveFalse === 1 ? 'call' : 'calls'} on open highways (0 on the updated model so far).`;
  }

  const dailySummaries = [];
  for (const item of Array.isArray(receipts.daily_summaries) ? receipts.daily_summaries.slice(0, 4) : []) {
    if (typeof item === 'string' && item.trim()) {
      dailySummaries.push({ title: '', sentence: cleanLine(item), isArchive: isAwaitingCurrent });
    } else if (item && typeof item === 'object') {
      const title = cleanLine(item.label || item.day_label || item.date_label || item.date || item.target_date || '');
      const rawText = item.summary || item.sentence;
      let sentence = rawText ? cleanLine(rawText) : '';
      if (!sentence) {
        const called = item.predicted_human || item.called_human || formatDurationFallback(item.predicted_s);
        const drove = item.actual_human || item.drove_human || formatDurationFallback(item.actual_s);
        if (called !== '--' && drove !== '--') {
          const err = Number(item.error_min);
          const dTxt = Number.isFinite(err) ? (err === 0 ? ' (on target)' : ` (${err > 0 ? `+${Math.round(err)}m` : `-${Math.abs(Math.round(err))}m`})`) : '';
          sentence = `Called ${called}, drove ${drove}${dTxt}`;
        }
      }
      const isArchive =
        typeof item.is_current_build === 'boolean'
          ? !item.is_current_build
          : item.build_scope
            ? item.build_scope === 'pre_fix_archive'
            : isAwaitingCurrent;
      if (sentence) dailySummaries.push({ title, sentence, isArchive });
    }
  }
  const dailyAreArchive = dailySummaries.length > 0 && dailySummaries.every((d) => d.isArchive);
  return { horizons, horizonsAreArchive, closureNotice, dailySummaries, dailyAreArchive };
}

function wrapPlotSvg(height, label, bandH, axisY, innerSvg) {
  const lblY = height - 4;
  return (
    `<svg viewBox="0 0 320 ${height}" width="320" height="${height}" role="img" aria-label="${escAttr(label)}">` +
    `<rect x="88" y="6" width="144" height="${bandH}" rx="6" fill="#ecfdf5"/>` +
    `<line x1="160" y1="6" x2="160" y2="${6 + bandH}" stroke="#0f766e" stroke-width="1.3" stroke-dasharray="2.5 2.5" opacity="0.5"/>` +
    `<line x1="12" y1="${axisY}" x2="308" y2="${axisY}" stroke="#d6d3cb" stroke-width="1.3"/>` +
    innerSvg +
    `<text x="160" y="${lblY}" text-anchor="middle" fill="#0f766e" font-size="9.5" font-weight="700">Exact</text>` +
    `<text x="12" y="${lblY}" text-anchor="start" fill="#686e7a" font-size="9">30m faster</text>` +
    `<text x="308" y="${lblY}" text-anchor="end" fill="#686e7a" font-size="9">30m slower</text>` +
    `</svg>`
  );
}

export function buildReceiptsPlotSvg(errorsMin, rangeKey) {
  const valid = errorsMin.filter((v) => Number.isFinite(v));
  const useHistogram = rangeKey !== 'today' && valid.length >= HISTOGRAM_MIN_OBS;
  if (valid.length === 0) {
    return { mode: 'empty', svg: wrapPlotSvg(56, 'Awaiting graded trips', 32, 22, '') };
  }
  if (useHistogram) {
    const bins = buildErrorHistogramBins(valid);
    const maxCnt = Math.max(1, ...bins.map((b) => b.count));
    const barsMarkup = bins
      .map((b) => {
        if (b.count === 0) return '';
        const cx = 160 + (b.center / AXIS_LIMIT_MIN) * 144;
        const bw = 18.5;
        const bh = Math.max(4, (b.count / maxCnt) * 48);
        const by = 58 - bh;
        const fill = b.inTarget ? '#0f766e' : '#d97706';
        return `<rect x="${(cx - bw / 2).toFixed(1)}" y="${by.toFixed(1)}" width="${bw}" height="${bh.toFixed(1)}" rx="3.5" fill="${fill}" opacity="${b.inTarget ? '0.86' : '0.72'}"/>`;
      })
      .join('');
    return {
      mode: 'histogram',
      svg: wrapPlotSvg(74, 'Forecast accuracy histogram across 5-minute bins', 52, 58, barsMarkup),
    };
  }
  const bubbles = clusterDotObservations(valid);
  const dotsMarkup = bubbles
    .map((b) => {
      const fill = b.inTarget ? '#0f766e' : '#d97706';
      const countLbl =
        b.count >= 2
          ? `<text x="${b.x.toFixed(1)}" y="29.4" text-anchor="middle" fill="#ffffff" font-size="9.5" font-weight="700">${b.count}</text>`
          : '';
      return `<circle cx="${b.x.toFixed(1)}" cy="26" r="${b.r.toFixed(1)}" fill="${fill}" stroke="#ffffff" stroke-width="2"/>${countLbl}`;
    })
    .join('');
  return { mode: 'dots', svg: wrapPlotSvg(62, 'Forecast accuracy dot plot', 38, 26, dotsMarkup) };
}

function escHtml(str) {
  return String(str ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

export function renderReceiptsSupplementsHtml(receipts) {
  const { horizons, horizonsAreArchive, closureNotice, dailySummaries, dailyAreArchive } = buildReceiptsSupplements(receipts);

  const horizonPills = horizons
    .map((h) => {
      const parts = [];
      if (Number.isFinite(h.within15Pct)) parts.push(`${h.within15Pct}% within 15m`);
      if (Number.isFinite(h.maeMin)) parts.push(`±${h.maeMin}m`);
      return (
        `<div class="ds-rc-horizon-pill">` +
        `<span class="ds-rc-horizon-lbl">${escHtml(h.label)}</span>` +
        `<strong class="ds-rc-horizon-val">${escHtml(parts.join(' · ') || `${h.count} graded`)}</strong>` +
        `</div>`
      );
    })
    .join('');

  const horizonHtml =
    horizons.length > 0
      ? (horizonsAreArchive
          ? `<div><div class="ds-sec-lbl"><span>Pre-Fix Archive · By Horizon</span></div><div class="ds-rc-horizons">${horizonPills}</div></div>`
          : `<div class="ds-rc-horizons">${horizonPills}</div>`)
      : '';

  const closureHtml = closureNotice
    ? `<div class="ds-note-box ds-rc-closure">${escHtml(closureNotice)}</div>`
    : '';

  const dailyHeading = dailyAreArchive ? 'Pre-Fix Archive · Daily Summary' : 'Daily Summary';
  const dailyHtml =
    dailySummaries.length > 0
      ? `<div>` +
        `<div class="ds-sec-lbl"><span>${escHtml(dailyHeading)}</span></div>` +
        dailySummaries
          .map((d) =>
            `<div class="ds-rc-row ds-rc-daily-row">` +
            `<div class="ds-rc-left">${d.title ? `<strong>${escHtml(d.title)}</strong>` : ''}<span>${escHtml(d.sentence)}</span></div>` +
            `</div>`,
          )
          .join('') +
        `</div>`
      : '';

  return { horizonHtml, closureHtml, dailyHtml };
}
