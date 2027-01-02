/**
 * drive.ski - Bare Edge-to-Edge Interactive Curve Renderer (Hybrid A)
 *
 * When earlier departures on Today carry CDOT Wavetronix radar actuals, renders
 * observed reality as the solid slate curve in the past with the pre-departure
 * forecast ghosted quietly behind it, while the vivid colored forecast continues
 * forward from Now.
 */

import { formatActualScopeSuffix } from './core/observed_actuals.js';
import { computeAsymmetricUncertaintyBands, formatWindowRangeLabel, resolvePeakWeatherCause } from './uncertainty.js';

const MIN_FREE_FLOW_S = 1800;
const Y_MIN_FREE_FLOW_RATIO = 0.72;
const Y_MIN_SPAN_S = 3600;
const Y_SPAN_FREE_FLOW_RATIO = 0.85;
const Y_TOP_PAD_S = 420;
const Y_BAND_HEADROOM_MIN_S = 2400;
const Y_BAND_HEADROOM_RATIO = 0.40;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function pointColor(pt) {
  const delayMin = Number.isFinite(pt.curveDelayMin) ? pt.curveDelayMin : (Number(pt.delayMin) || 0);
  if (pt.status === 'CLOSED' || delayMin >= 33) {
    return { stroke: '#dc2626', fill: '#dc2626', op: '0.18' };
  }
  if (delayMin >= 15 || pt.status === 'CONGESTED') {
    return { stroke: '#d97706', fill: '#d97706', op: '0.14' };
  }
  return { stroke: '#0f766e', fill: '#10b981', op: '0.22' };
}

function monotoneTangent(pts, i) {
  const n = pts.length;
  if (n < 2) return 0;
  const secant = (a, b) => {
    const dx = b.x - a.x;
    const h = Math.abs(dx);
    return { h, d: h > 1e-9 ? (b.y - a.y) / dx : 0 };
  };
  if (i === 0) {
    const s0 = secant(pts[0], pts[1]);
    if (n === 2 || s0.h <= 1e-9) return s0.d;
    const s1 = secant(pts[1], pts[2]);
    let m = ((2 * s0.h + s1.h) * s0.d - s0.h * s1.d) / (s0.h + s1.h);
    if (m * s0.d <= 0) m = 0;
    else if (Math.abs(m) > 3 * Math.abs(s0.d)) m = Math.sign(s0.d) * 3 * Math.abs(s0.d);
    return m;
  }
  if (i === n - 1) {
    const sLast = secant(pts[n - 2], pts[n - 1]);
    if (n === 2 || sLast.h <= 1e-9) return sLast.d;
    const sPrev = secant(pts[n - 3], pts[n - 2]);
    let m = ((2 * sLast.h + sPrev.h) * sLast.d - sLast.h * sPrev.d) / (sLast.h + sPrev.h);
    if (m * sLast.d <= 0) m = 0;
    else if (Math.abs(m) > 3 * Math.abs(sLast.d)) m = Math.sign(sLast.d) * 3 * Math.abs(sLast.d);
    return m;
  }
  const sPrev = secant(pts[i - 1], pts[i]);
  const sNext = secant(pts[i], pts[i + 1]);
  if (sPrev.h <= 1e-9 || sNext.h <= 1e-9 || sPrev.d * sNext.d <= 0) return 0;
  const w1 = 2 * sNext.h + sPrev.h;
  const w2 = sNext.h + 2 * sPrev.h;
  const m = (w1 + w2) / (w1 / sPrev.d + w2 / sNext.d);
  const maxSlope = 3 * Math.min(Math.abs(sPrev.d), Math.abs(sNext.d));
  return Math.max(-maxSlope, Math.min(maxSlope, m));
}

function segmentControlPoints(pts, idx, yTop, yBot) {
  const p1 = pts[idx];
  const p2 = pts[idx + 1];
  const dx = p2.x - p1.x;
  const m1 = monotoneTangent(pts, idx);
  const m2 = monotoneTangent(pts, idx + 1);
  const loY = Math.max(yTop - 2, Math.min(p1.y, p2.y));
  const hiY = Math.min(yBot + 2, Math.max(p1.y, p2.y));
  const clampSegY = (y) => Math.max(loY, Math.min(hiY, y));
  return {
    p1,
    p2,
    cp1x: p1.x + dx / 3,
    cp1y: clampSegY(p1.y + (m1 * dx) / 3),
    cp2x: p2.x - dx / 3,
    cp2y: clampSegY(p2.y - (m2 * dx) / 3),
  };
}

function evalSmoothCurveY(pts, idx, targetX, yTop, yBot) {
  const { p1, p2, cp1x, cp1y, cp2x, cp2y } = segmentControlPoints(pts, idx, yTop, yBot);
  const bez = (u, a, b, c, d) => {
    const m = 1 - u;
    return m * m * m * a + 3 * m * m * u * b + 3 * m * u * u * c + u * u * u * d;
  };
  let lo = 0;
  let hi = 1;
  for (let k = 0; k < 16; k += 1) {
    const mid = (lo + hi) / 2;
    if (bez(mid, p1.x, cp1x, cp2x, p2.x) < targetX) lo = mid;
    else hi = mid;
  }
  return bez((lo + hi) / 2, p1.y, cp1y, cp2y, p2.y);
}

function buildSmoothCurvePath(pts, yTop, yBot) {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i += 1) {
    const { p2, cp1x, cp1y, cp2x, cp2y } = segmentControlPoints(pts, i, yTop, yBot);
    d += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
  }
  return d;
}

function buildSegmentPath(pts, idx, yTop, yBot) {
  const { p1, p2, cp1x, cp1y, cp2x, cp2y } = segmentControlPoints(pts, idx, yTop, yBot);
  return `M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
}

function groupContiguousObserved(pts) {
  const runs = [];
  let cur = [];
  for (const p of pts) {
    if (p.past && p.actY !== null) {
      cur.push({
        x: p.x,
        y: p.actY,
        fcY: p.y,
        hour: p.hour,
        actualS: p.actualS,
        actualHuman: p.actualHuman,
        actualState: p.actualState,
      });
    } else if (cur.length > 0) {
      runs.push(cur);
      cur = [];
    }
  }
  if (cur.length > 0) runs.push(cur);
  return runs;
}

function buildBandPolygon(topPts, botPts, yTop, yBot) {
  const topD = buildSmoothCurvePath(topPts, yTop, yBot);
  const botRev = botPts.slice().reverse();
  const botD = buildSmoothCurvePath(botRev, yTop, yBot).replace(/^M\s+/, 'L ');
  return `${topD} ${botD} Z`;
}

function buildAsymmetricBandMarkup(pts, yTop, yBot) {
  const runs = [];
  let cur = [];
  for (const p of pts) {
    if (p.s2HiY !== null && p.s2LoY !== null && !p.closed) {
      cur.push(p);
    } else if (cur.length > 0) {
      runs.push(cur);
      cur = [];
    }
  }
  if (cur.length > 0) runs.push(cur);

  let out = '';
  for (const active of runs) {
    if (active.length < 2) continue;
    const top2 = active.map((p) => ({ x: p.x, y: p.s2HiY }));
    const bot2 = active.map((p) => ({ x: p.x, y: p.s2LoY }));
    const topMid = active.map((p) => ({ x: p.x, y: (p.s1HiY + p.s2HiY) / 2 }));
    const botMid = active.map((p) => ({ x: p.x, y: (p.s1LoY + p.s2LoY) / 2 }));
    const top1 = active.map((p) => ({ x: p.x, y: p.s1HiY }));
    const bot1 = active.map((p) => ({ x: p.x, y: p.s1LoY }));

    const outerD = buildBandPolygon(top2, bot2, yTop, yBot);
    const midD = buildBandPolygon(topMid, botMid, yTop, yBot);
    const innerD = buildBandPolygon(top1, bot1, yTop, yBot);
    const hi2Line = buildSmoothCurvePath(top2, yTop, yBot);
    const lo2Line = buildSmoothCurvePath(bot2, yTop, yBot);

    out +=
      `<path class="ds-uncertainty-ribbon" d="${outerD}" fill="url(#dsStroke)" opacity="0.09" filter="url(#dsBandBlur)"/>` +
      `<path d="${midD}" fill="url(#dsStroke)" opacity="0.10"/>` +
      `<path d="${innerD}" fill="url(#dsStroke)" opacity="0.17"/>` +
      `<path d="${hi2Line}" fill="none" stroke="url(#dsStroke)" stroke-width="0.75" opacity="0.28" stroke-dasharray="1.5 2.5"/>` +
      `<path d="${lo2Line}" fill="none" stroke="url(#dsStroke)" stroke-width="0.75" opacity="0.28" stroke-dasharray="1.5 2.5"/>`;
  }
  return out;
}

function formatRefHuman(seconds) {
  const mins = Math.max(1, Math.round(seconds / 60));
  if (mins < 60) return `${mins}m`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return `${h}h${String(m).padStart(2, '0')}m`;
}

function estimateTextBox(text, x, y, fontSize, anchor = 'middle', padX = 4, padY = 3) {
  const w = String(text || '').length * fontSize * 0.64;
  const left = anchor === 'start' ? x : anchor === 'end' ? x - w : x - w / 2;
  return {
    left: left - padX,
    right: left + w + padX,
    top: y - fontSize * 0.88 - padY,
    bottom: y + fontSize * 0.25 + padY,
  };
}

function boxesOverlap(a, b) {
  return Boolean(a && b && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top);
}

function formatQuarterHourAria(hr) {
  const whole = Math.floor(hr);
  const mins = Math.round((hr - whole) * 60);
  const h24 = ((whole % 24) + 24) % 24;
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${h12}:${String(mins).padStart(2, '0')} ${ampm}`;
}

function buildGoldenWindowsMarkup({ goldenWindows, pts, padX, W, goldTopY, yBase, avoidBoxes = [] }) {
  if (!Array.isArray(goldenWindows) || goldenWindows.length === 0 || pts.length < 2) {
    return { markup: '', defs: '', ariaSuffix: '' };
  }
  const firstHr = pts[0].hour;
  const lastHr = pts[pts.length - 1].hour;
  const hrSpan = Math.max(1, lastHr - firstHr);
  const toX = (hr) => padX + Math.max(0, Math.min(1, (hr - firstHr) / hrSpan)) * (W - padX * 2);
  const goldH = Math.max(0, yBase - goldTopY);
  if (goldH <= 0) return { markup: '', defs: '', ariaSuffix: '' };

  const defs =
    `<linearGradient id="dsGoldenBand" gradientUnits="userSpaceOnUse" x1="0" y1="${goldTopY}" x2="0" y2="${yBase}">` +
    `<stop offset="0%" stop-color="#c8963e" stop-opacity="0.18"/>` +
    `<stop offset="60%" stop-color="#c8963e" stop-opacity="0.10"/>` +
    `<stop offset="100%" stop-color="#c8963e" stop-opacity="0.02"/>` +
    `</linearGradient>`;

  let inner = '';
  const ariaParts = [];
  const placedLabels = [...avoidBoxes.filter(Boolean)];
  for (let i = 0; i < goldenWindows.length; i += 1) {
    const w = goldenWindows[i];
    let x0 = toX(w.startHr);
    let x1 = toX(w.endHr);
    if (x1 - x0 < 12) {
      const cx = (x0 + x1) / 2;
      x0 = Math.max(padX, cx - 6);
      x1 = Math.min(W - padX, x0 + 12);
      x0 = Math.max(padX, x1 - 12);
    }
    const bw = x1 - x0;
    if (bw < 6) continue;

    const ariaSpan = Math.abs(w.endHr - w.startHr) < 1e-6
      ? (w.status === 'closing' ? `closing by ${formatQuarterHourAria(w.endHr)}` : formatQuarterHourAria(w.startHr))
      : `${formatQuarterHourAria(w.startHr)} to ${formatQuarterHourAria(w.endHr)}`;
    ariaParts.push(`golden window ${ariaSpan}`);

    const flushLeft = x0 <= padX + 1;
    const flushRight = x1 >= W - padX - 1;
    const capX0 = x0 + (flushLeft ? 0 : 1);
    const capX1 = x1 - (flushRight ? 0 : 1);

    const lblText = w.windowLabel || formatWindowRangeLabel(w.startHr, w.endHr, { closing: w.status === 'closing' });
    let lblMarkup = '';
    if (lblText) {
      const lblY = goldTopY - 5.5;
      const measure = estimateTextBox(lblText, 0, 0, 9.5, 'middle', 4, 2);
      const halfW = (measure.right - measure.left) / 2;
      const lblX = Math.max(padX + halfW - 2, Math.min(W - padX - halfW + 2, (x0 + x1) / 2));
      const candBox = estimateTextBox(lblText, lblX, lblY, 9.5, 'middle', 4, 2);
      const collides = placedLabels.some((b) => boxesOverlap(candBox, b));
      if (!collides) {
        placedLabels.push(candBox);
        lblMarkup =
          `<text class="ds-golden-lbl" x="${lblX.toFixed(1)}" y="${lblY.toFixed(1)}" text-anchor="middle" ` +
          `fill="#8a621c" font-size="9.5" font-weight="600" letter-spacing="0.01em" ` +
          `paint-order="stroke" stroke="#faf9f6" stroke-width="3" stroke-linejoin="round">${esc(lblText)}</text>`;
      }
    }

    inner +=
      `<g class="ds-golden-window" data-kind="${esc(w.kind || 'golden')}">` +
      `<rect class="ds-golden-band" x="${x0.toFixed(1)}" y="${goldTopY}" width="${bw.toFixed(1)}" height="${goldH.toFixed(1)}" rx="2" fill="url(#dsGoldenBand)"/>` +
      `<line class="ds-golden-cap" x1="${capX0.toFixed(1)}" y1="${(goldTopY + 0.75).toFixed(1)}" x2="${capX1.toFixed(1)}" y2="${(goldTopY + 0.75).toFixed(1)}" stroke="#c8963e" stroke-width="1.5" stroke-linecap="round" opacity="0.65"/>` +
      lblMarkup +
      `</g>`;
  }

  if (!inner) return { markup: '', defs: '', ariaSuffix: '' };
  return {
    markup: `<g class="ds-golden-windows">${inner}</g>`,
    defs,
    ariaSuffix: `; highlighted ${ariaParts.join(' and ')}`,
  };
}

function resolveCurveSelection(pts, activePt, yTop = null, yBot = null) {
  if (!activePt || !Number.isFinite(activePt.hour) || pts.length === 0) return null;
  const exact = pts.find((p) => Math.abs(p.hour - activePt.hour) < 1e-6);
  if (exact) return exact;
  const loHr = Math.floor(activePt.hour);
  const loIdx = pts.findIndex((p) => p.hour === loHr);
  const a = loIdx >= 0 ? pts[loIdx] : null;
  const b = loIdx >= 0 && loIdx + 1 < pts.length && pts[loIdx + 1].hour === loHr + 1 ? pts[loIdx + 1] : null;
  if (a && b && !a.past && !b.past && !a.closed && !b.closed) {
    const f = activePt.hour - loHr;
    const lerp = (u, v) => (u !== null && v !== null ? u + (v - u) * f : null);
    const targetX = a.x + (b.x - a.x) * f;
    const curveY = Number.isFinite(yTop) && Number.isFinite(yBot)
      ? evalSmoothCurveY(pts, loIdx, targetX, yTop, yBot)
      : a.y + (b.y - a.y) * f;
    return {
      ...(f < 0.5 ? a : b),
      ...activePt,
      x: targetX,
      y: curveY,
      actY: null,
      s1LoY: lerp(a.s1LoY, b.s1LoY),
      s1HiY: lerp(a.s1HiY, b.s1HiY),
      s2LoY: lerp(a.s2LoY, b.s2LoY),
      s2HiY: lerp(a.s2HiY, b.s2HiY),
    };
  }
  return pts.reduce((best, cur) => (Math.abs(cur.hour - activePt.hour) < Math.abs(best.hour - activePt.hour) ? cur : best));
}

export function buildWaveCurveSvg({ vm, activePt, isScrubbed }) {
  const rawHourly = vm?.hourly || [];
  if (rawHourly.length === 0) {
    return { svg: '', pts: [], hasObserved: false };
  }
  const hourly = rawHourly.some((h) => Number.isFinite(h.s2HiS))
    ? rawHourly
    : computeAsymmetricUncertaintyBands(rawHourly, {
        confidencePct: vm?.confidencePct ?? 55,
        dataQuality: vm?.resort?.dataQuality || 'high',
        horizonDays: vm?.date?.horizonDays ?? 0,
      });

  const hasObserved = hourly.some((h) => h.past && Number.isFinite(h.actualS));
  const W = 412;
  const H = hasObserved ? 194 : 178;
  const padX = 26;
  const yTop = hasObserved ? 50 : 34;
  const yBot = hasObserved ? 158 : 148;
  const yBase = hasObserved ? 176 : 166;

  const coreDurs = hourly.map((h) => (Number.isFinite(h.curveForecastS) ? h.curveForecastS : h.durationS));
  const bandHiDurs = [];
  for (const h of hourly) {
    if (hasObserved && h.past && Number.isFinite(h.actualS)) coreDurs.push(h.actualS);
    if (!h.past && Number.isFinite(h.s2LoS) && Number.isFinite(h.s2HiS)) {
      coreDurs.push(h.s2LoS);
      bandHiDurs.push(h.s2HiS);
    }
  }
  const minDur = Math.min(...coreDurs);
  const coreMaxDur = Math.max(...coreDurs);
  const freeFlowS = Math.min(
    ...hourly.map((h) => {
      const refDurS = Number.isFinite(h.curveForecastS) ? h.curveForecastS : h.durationS;
      const refDelayMin = Number.isFinite(h.curveDelayMin) ? h.curveDelayMin : (Number(h.delayMin) || 0);
      return Math.max(MIN_FREE_FLOW_S, refDurS - Math.max(0, refDelayMin) * 60);
    }),
  );
  const maxBandHi = bandHiDurs.length > 0 ? Math.max(...bandHiDurs) : coreMaxDur;
  const maxDur = Math.min(
    maxBandHi,
    coreMaxDur + Math.max(Y_BAND_HEADROOM_MIN_S, freeFlowS * Y_BAND_HEADROOM_RATIO),
  );
  const yMin = Math.max(0, Math.min(minDur, freeFlowS) * Y_MIN_FREE_FLOW_RATIO);
  const minProportionalSpan = Math.max(Y_MIN_SPAN_S, freeFlowS * Y_SPAN_FREE_FLOW_RATIO);
  const yMax = Math.max(maxDur + Y_TOP_PAD_S, yMin + minProportionalSpan);
  const span = Math.max(Y_MIN_SPAN_S, yMax - yMin);
  const toY = (s) => yBot - ((s - yMin) / span) * (yBot - yTop);
  const toBandY = (s) => Math.max(yTop - 2, Math.min(yBot + 2, toY(s)));

  const pts = hourly.map((h, i) => {
    const frac = hourly.length > 1 ? i / (hourly.length - 1) : 0.5;
    const x = padX + frac * (W - padX * 2);
    const plotForecastS = Number.isFinite(h.curveForecastS) ? h.curveForecastS : h.durationS;
    const y = toY(plotForecastS);
    const actY = hasObserved && h.past && Number.isFinite(h.actualS) ? toY(h.actualS) : null;
    const hasBand = !h.past && !h.closed && Number.isFinite(h.s2HiS) && Number.isFinite(h.s2LoS);
    const s1LoY = hasBand ? toBandY(h.s1LoS) : null;
    const s1HiY = hasBand ? toBandY(h.s1HiS) : null;
    const s2LoY = hasBand ? toBandY(h.s2LoS) : null;
    const s2HiY = hasBand ? toBandY(h.s2HiS) : null;
    return { ...h, plotForecastS, x, y, actY, s1LoY, s1HiY, s2LoY, s2HiY, frac };
  });

  const ffY = toY(freeFlowS);
  const showRefLine = ffY >= yTop + 14 && ffY <= yBot + 4;
  const ffLabel = `Free flow ${formatRefHuman(freeFlowS)}`;
  const ffLblY = Math.min(yBase - 2, ffY + 12);
  const ffBox = showRefLine ? estimateTextBox(ffLabel, padX, ffLblY, 9.5, 'start', 4, 2) : null;
  const refLineMarkup = showRefLine
    ? `<g opacity="0.58">` +
      `<line x1="${padX}" y1="${ffY.toFixed(1)}" x2="${W - padX}" y2="${ffY.toFixed(1)}" ` +
      `stroke="#9ca3af" stroke-width="1" stroke-dasharray="2.5 3.5"/>` +
      `<text x="${padX}" y="${ffLblY.toFixed(1)}" text-anchor="start" fill="#6b7280" ` +
      `font-size="9.5" font-weight="500">${esc(ffLabel)}</text>` +
      `</g>`
    : '';

  const lineD = buildSmoothCurvePath(pts, yTop, yBot);
  const strokeStops = pts
    .map((p) => `<stop offset="${(p.frac * 100).toFixed(1)}%" stop-color="${pointColor(p).stroke}"/>`)
    .join('');

  const selPt = resolveCurveSelection(pts, activePt, yTop, yBot);
  const selIsPastObs = Boolean(hasObserved && selPt && selPt.past && selPt.actY !== null);
  const obsPts = pts.filter((p) => p.past && p.actY !== null);

  const firstFutureIdx = hasObserved ? pts.findIndex((p) => !p.past) : -1;
  const splitX = hasObserved ? (firstFutureIdx >= 0 ? pts[firstFutureIdx].x : W) : null;
  const showNowDivider = Boolean(hasObserved && firstFutureIdx >= 0 && (!selPt || Math.abs(selPt.x - splitX) > 24));
  const nowBox = showNowDivider ? estimateTextBox('Now', splitX, 28, 9.5, 'middle', 4, 2) : null;

  let peakMarkup = '';
  let peakBox = null;
  const forecastRange = Math.max(...pts.map((p) => p.plotForecastS)) - Math.min(...pts.map((p) => p.plotForecastS));
  if (forecastRange >= 300 || (hasObserved && maxDur - minDur >= 300)) {
    const futurePts = pts.filter((p) => !p.past);
    const minPeakY = hasObserved ? 35 : 15;
    const makePeakCandidate = (pt, xNudge = 0, yLift = 0) => {
      const baseLabel = pt.plotForecastS === pt.durationS ? pt.durationHuman : formatRefHuman(pt.plotForecastS);
      const causeTag = resolvePeakWeatherCause(pt);
      const label = causeTag ? `${baseLabel} · ${causeTag}` : baseLabel;
      const measure = estimateTextBox(label, 0, 0, 11.5, 'middle', 5, 3);
      const minPad = Math.max(44, Math.ceil((measure.right - measure.left) / 2) + 4);
      const px = Math.max(minPad, Math.min(W - minPad, pt.x + xNudge));
      const anchorY = pt.s1HiY !== null ? Math.max(pt.y - 24, Math.min(pt.y, pt.s1HiY)) : pt.y;
      const py = Math.max(minPeakY, anchorY - 8 - yLift);
      return { pt, px, py, label, box: estimateTextBox(label, px, py, 11.5, 'middle', 5, 3) };
    };
    const peakCollides = (cand) => {
      if (boxesOverlap(cand.box, nowBox) || boxesOverlap(cand.box, ffBox)) {
        return true;
      }
      if (!hasObserved) return false;
      return obsPts.some(
        (o) =>
          (o.x >= cand.box.left - 6 && o.x <= cand.box.right + 6 && o.actY >= cand.box.top - 6 && o.actY <= cand.box.bottom + 6) ||
          (Math.abs(o.x - cand.px) < 44 && o.actY < cand.pt.y + 10),
      );
    };

    const allPeakPt = pts.reduce((best, p) => (p.plotForecastS > best.plotForecastS ? p : best), pts[0]);
    let chosen = makePeakCandidate(allPeakPt);

    if (peakCollides(chosen)) {
      const fallbacks = [];
      if (hasObserved && futurePts.length > 0) {
        const futPeakPt = futurePts.reduce((best, p) => (p.plotForecastS > best.plotForecastS ? p : best), futurePts[0]);
        const futRange = Math.max(...futurePts.map((p) => p.plotForecastS)) - Math.min(...futurePts.map((p) => p.plotForecastS));
        const futPeakDelayMin = Number.isFinite(futPeakPt.curveDelayMin) ? futPeakPt.curveDelayMin : (Number(futPeakPt.delayMin) || 0);
        if (futRange >= 300 || futPeakDelayMin >= 10) {
          fallbacks.push(
            makePeakCandidate(futPeakPt, 18, 0),
            makePeakCandidate(futPeakPt, 0, 0),
            makePeakCandidate(futPeakPt, -18, 0),
            makePeakCandidate(futPeakPt, 0, 14),
          );
        }
      }
      fallbacks.push(makePeakCandidate(allPeakPt, 0, 14));
      chosen = fallbacks.find((c) => !peakCollides(c)) || null;
    }

    if (chosen) {
      peakBox = chosen.box;
      const peakDelayMin = Number.isFinite(chosen.pt.curveDelayMin) ? chosen.pt.curveDelayMin : (Number(chosen.pt.delayMin) || 0);
      const peakFill = peakDelayMin >= 30 ? '#b91c1c' : '#b45309';
      peakMarkup = `<text x="${chosen.px.toFixed(1)}" y="${chosen.py.toFixed(1)}" text-anchor="middle" fill="${peakFill}" font-size="11.5" font-weight="600" paint-order="stroke" stroke="#faf9f6" stroke-width="3" stroke-linejoin="round">${esc(chosen.label)}</text>`;
    }
  }
  const golden = buildGoldenWindowsMarkup({
    goldenWindows: vm?.goldenWindows,
    pts,
    padX,
    W,
    goldTopY: hasObserved ? 34 : 18,
    yBase,
    avoidBoxes: [nowBox, peakBox],
  });

  const bandMarkup = buildAsymmetricBandMarkup(pts, yTop, yBot);
  let defsExtra =
    `<filter id="dsBandBlur" filterUnits="userSpaceOnUse" x="0" y="0" width="${W}" height="${H}"><feGaussianBlur stdDeviation="4"/></filter>` +
    golden.defs;
  let bodyMarkup = '';

  if (!hasObserved) {
    bodyMarkup =
      bandMarkup +
      `<path d="${lineD}" fill="none" stroke="url(#dsStroke)" stroke-width="2.8" stroke-linecap="round"/>` +
      peakMarkup;
  } else {
    defsExtra +=
      `<clipPath id="dsClipPast"><rect x="0" y="0" width="${splitX.toFixed(1)}" height="${H}"/></clipPath>` +
      `<clipPath id="dsClipFuture"><rect x="${splitX.toFixed(1)}" y="0" width="${Math.max(0, W - splitX).toFixed(1)}" height="${H}"/></clipPath>`;

    // 1. Ghosted original forecast behind past hours
    let layers =
      `<g clip-path="url(#dsClipPast)">` +
      `<path d="${lineD}" fill="none" stroke="url(#dsStroke)" stroke-width="1.8" stroke-dasharray="4 3.5" stroke-linecap="round" opacity="0.44"/>` +
      `</g>`;

    // 2. Solid slate observed reality for contiguous measured past runs
    const runs = groupContiguousObserved(pts);
    for (const run of runs) {
      if (run.length >= 2) {
        const obsD = buildSmoothCurvePath(run, yTop, yBot);
        const obsAreaD = `${obsD} L ${run[run.length - 1].x.toFixed(1)} ${yBase} L ${run[0].x.toFixed(1)} ${yBase} Z`;
        layers += `<path d="${obsAreaD}" fill="#475569" opacity="0.08"/>`;
        for (let i = 0; i < run.length - 1; i += 1) {
          const segD = buildSegmentPath(run, i, yTop, yBot);
          const touchesInflight = run[i].actualState === 'inflight' || run[i + 1].actualState === 'inflight';
          if (touchesInflight) {
            layers += `<path d="${segD}" fill="none" stroke="#475569" stroke-width="2.4" stroke-dasharray="4 3" stroke-linecap="round" opacity="0.68"/>`;
          } else {
            layers += `<path d="${segD}" fill="none" stroke="#334155" stroke-width="3.0" stroke-linecap="round"/>`;
          }
        }
      }
      for (const o of run) {
        if (o.actualState === 'inflight') {
          layers += `<circle cx="${o.x.toFixed(1)}" cy="${o.y.toFixed(1)}" r="3.4" fill="#faf9f6" stroke="#475569" stroke-width="1.8"/>`;
        } else {
          layers += `<circle cx="${o.x.toFixed(1)}" cy="${o.y.toFixed(1)}" r="3.5" fill="#334155" stroke="#faf9f6" stroke-width="1.8"/>`;
        }
      }
    }

    // 3. Vivid colored forecast + asymmetric Tufte uncertainty bloom from Now forward
    if (firstFutureIdx >= 0) {
      layers +=
        `<g clip-path="url(#dsClipFuture)">` +
        bandMarkup +
        `<path d="${lineD}" fill="none" stroke="url(#dsStroke)" stroke-width="2.8" stroke-linecap="round"/>` +
        `</g>`;

      // Quiet "Now" divider only when active selector is not already sitting on splitX
      if (showNowDivider) {
        layers +=
          `<line x1="${splitX.toFixed(1)}" y1="35" x2="${splitX.toFixed(1)}" y2="${yBase}" ` +
          `stroke="#9ca3af" stroke-width="1" stroke-dasharray="2 3" opacity="0.45"/>` +
          `<text x="${splitX.toFixed(1)}" y="28" text-anchor="middle" fill="#6b7280" ` +
          `font-size="9.5" font-weight="600">Now</text>`;
      }
    }

    // 4. Borderless top-left micro-key tucked cleanly in the upper band (y=11)
    const hasObservedLine = runs.some((r) => r.length >= 2);
    const allObsInflight = obsPts.length > 0 && obsPts.every((o) => o.actualState === 'inflight');
    const obsKeySwatch = hasObservedLine
      ? `<line class="ds-key-obs" x1="26" y1="11" x2="38" y2="11" stroke="#334155" stroke-width="2.5" stroke-linecap="round"/>`
      : allObsInflight
        ? `<circle class="ds-key-obs" cx="32" cy="11" r="3.4" fill="#faf9f6" stroke="#475569" stroke-width="1.8"/>`
        : `<circle class="ds-key-obs" cx="32" cy="11" r="3.5" fill="#334155" stroke="#faf9f6" stroke-width="1.4"/>`;

    let forecastKeyMarkup = '';
    if (firstFutureIdx >= 0) {
      const futureColorPts = pts.slice(firstFutureIdx);
      const fcKeyColor = futureColorPts.some((p) => pointColor(p).stroke === '#0f766e') ? '#0f766e' : pointColor(futureColorPts[0]).stroke;
      defsExtra +=
        `<linearGradient id="dsKeySmear" x1="0" y1="0" x2="0" y2="1">` +
        `<stop offset="0%" stop-color="${fcKeyColor}" stop-opacity="0.02"/>` +
        `<stop offset="28%" stop-color="${fcKeyColor}" stop-opacity="0.22"/>` +
        `<stop offset="50%" stop-color="${fcKeyColor}" stop-opacity="0.30"/>` +
        `<stop offset="72%" stop-color="${fcKeyColor}" stop-opacity="0.22"/>` +
        `<stop offset="100%" stop-color="${fcKeyColor}" stop-opacity="0.02"/>` +
        `</linearGradient>`;
      forecastKeyMarkup =
        `<rect class="ds-key-forecast-smear" x="103" y="4.5" width="18" height="13" rx="3" fill="url(#dsKeySmear)"/>` +
        `<line class="ds-key-forecast-line" x1="104" y1="11" x2="120" y2="11" stroke="${fcKeyColor}" stroke-width="2.4" stroke-linecap="round"/>` +
        `<text x="126" y="14.5">Forecast</text>`;
    } else {
      const fcKeyColor = pts.some((p) => pointColor(p).stroke === '#0f766e') ? '#0f766e' : pointColor(pts[0]).stroke;
      forecastKeyMarkup =
        `<line class="ds-key-forecast-line" x1="103" y1="11" x2="117" y2="11" stroke="${fcKeyColor}" stroke-width="1.8" stroke-dasharray="3.5 3" stroke-linecap="round" opacity="0.58"/>` +
        `<text x="122" y="14.5">Forecast</text>`;
    }

    layers +=
      `<g class="ds-curve-key" font-size="10.5" font-weight="500" fill="#626773">` +
      obsKeySwatch +
      `<text x="43" y="14.5">Observed</text>` +
      forecastKeyMarkup +
      `</g>`;

    bodyMarkup = layers + peakMarkup;
  }

  let markerMarkup = '';
  const lineTopY = hasObserved ? 34 : 26;
  if (selPt) {
    if (selIsPastObs) {
      const obsDotMarkup =
        selPt.actualState === 'inflight'
          ? `<circle cx="${selPt.x.toFixed(1)}" cy="${selPt.actY.toFixed(1)}" r="6.8" fill="#faf9f6" stroke="#475569" stroke-width="2.6"/>`
          : `<circle cx="${selPt.x.toFixed(1)}" cy="${selPt.actY.toFixed(1)}" r="7.5" fill="#334155" stroke="#faf9f6" stroke-width="3"/>`;
      markerMarkup =
        `<line x1="${selPt.x.toFixed(1)}" y1="${lineTopY}" x2="${selPt.x.toFixed(1)}" y2="${yBase}" stroke="#475569" stroke-width="1.5" stroke-dasharray="3 3" opacity="0.55"/>` +
        `<circle cx="${selPt.x.toFixed(1)}" cy="${selPt.y.toFixed(1)}" r="5.5" fill="#faf9f6" stroke="${pointColor(selPt).stroke}" stroke-width="2" opacity="0.80"/>` +
        obsDotMarkup;
    } else {
      const markerColor = pointColor(selPt).stroke;
      let calliperMarkup = '';
      if (selPt.s2HiY !== null && selPt.s2LoY !== null && Math.abs(selPt.s2LoY - selPt.s2HiY) >= 4) {
        const cx = selPt.x;
        calliperMarkup =
          `<g class="ds-scrub-calliper">` +
          `<line x1="${cx.toFixed(1)}" y1="${selPt.s2HiY.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${selPt.s2LoY.toFixed(1)}" stroke="${markerColor}" stroke-width="1.35" opacity="0.58"/>` +
          `<line x1="${(cx - 4.2).toFixed(1)}" y1="${selPt.s2HiY.toFixed(1)}" x2="${(cx + 4.2).toFixed(1)}" y2="${selPt.s2HiY.toFixed(1)}" stroke="${markerColor}" stroke-width="1.35" opacity="0.7"/>` +
          `<line x1="${(cx - 4.2).toFixed(1)}" y1="${selPt.s2LoY.toFixed(1)}" x2="${(cx + 4.2).toFixed(1)}" y2="${selPt.s2LoY.toFixed(1)}" stroke="${markerColor}" stroke-width="1.35" opacity="0.7"/>` +
          `<line x1="${cx.toFixed(1)}" y1="${selPt.s1HiY.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${selPt.s1LoY.toFixed(1)}" stroke="${markerColor}" stroke-width="3.6" stroke-linecap="round" opacity="0.38"/>` +
          `</g>`;
      }
      markerMarkup =
        `<line x1="${selPt.x.toFixed(1)}" y1="${lineTopY}" x2="${selPt.x.toFixed(1)}" y2="${yBase}" stroke="${markerColor}" stroke-width="1.3" stroke-dasharray="2.5 3" opacity="0.52"/>` +
        calliperMarkup +
        `<circle cx="${selPt.x.toFixed(1)}" cy="${selPt.y.toFixed(1)}" r="6.8" fill="${markerColor}" stroke="#faf9f6" stroke-width="2.6"/>`;
    }
  }

  const ariaLabel =
    (hasObserved
      ? 'Hourly drive time curve with solid observed actuals for earlier departures and forecast uncertainty ahead'
      : 'Hourly drive time curve with asymmetric uncertainty band') + golden.ariaSuffix;

  const svg =
    `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${esc(ariaLabel)}">` +
    `<defs>` +
    `<linearGradient id="dsStroke" gradientUnits="userSpaceOnUse" x1="${padX}" y1="0" x2="${W - padX}" y2="0">${strokeStops}</linearGradient>` +
    defsExtra +
    `</defs>` +
    golden.markup +
    refLineMarkup +
    bodyMarkup +
    markerMarkup +
    `</svg>`;

  return { svg, pts, hasObserved };
}

export function renderWaveCurve({ host, axis, vm, activePt, isScrubbed, onSelectHour }) {
  const { svg, pts } = buildWaveCurveSvg({ vm, activePt, isScrubbed });
  if (pts.length === 0) {
    host.innerHTML = '';
    axis.innerHTML = '';
    return [];
  }

  host.innerHTML = svg;
  const selPt = resolveCurveSelection(pts, activePt);

  const goldenWins = Array.isArray(vm?.goldenWindows) ? vm.goldenWindows : [];
  if (axis.classList) axis.classList.toggle('ds-axis--dense', pts.length >= 9);

  axis.innerHTML = pts
    .map((p) => {
      const isOn = Boolean(selPt && Math.abs(p.hour - selPt.hour) < 1e-6);
      const hitGolden = !p.past && !p.closed
        ? goldenWins.find((w) => p.hour >= w.startHr - 0.15 && p.hour <= w.endHr + 0.15) || null
        : null;
      const cls = `ds-axis-btn${isOn ? ' ds-axis-btn--on' : ''}${p.past ? ' ds-axis-btn--past' : ''}`;
      let detail = p.durationHuman;
      if (p.past && p.actualHuman) {
        const tag = p.actualTag || formatActualScopeSuffix(p.actualScope, p.actualState);
        const fcHuman = p.actualForecastHuman || p.durationHuman;
        detail = `${p.actualHuman} ${tag}, forecast ${fcHuman}`;
      } else if (hitGolden) {
        const winLabel = hitGolden.subkind === 'afternoon_laps' && hitGolden.kind === 'golden'
          ? 'afternoon laps golden window'
          : (hitGolden.kind === 'early' ? 'early golden window' : hitGolden.kind === 'late' ? 'later golden window' : 'golden window');
        detail = `${detail}, ${winLabel}`;
      }
      return `<button type="button" class="${cls}" data-hour="${p.hour}" aria-pressed="${isOn ? 'true' : 'false'}" aria-label="Leave at ${esc(p.label)} (${esc(detail)})">${esc(p.shortAxis)}</button>`;
    })
    .join('');

  const axisBtns = [...axis.querySelectorAll('.ds-axis-btn')];
  axisBtns.forEach((btn, idx) => {
    btn.addEventListener('click', () => onSelectHour(Number(btn.dataset.hour)));
    btn.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight' && e.key !== 'Home' && e.key !== 'End') return;
      e.preventDefault();
      let nextIdx = idx;
      if (e.key === 'ArrowLeft') nextIdx = Math.max(0, idx - 1);
      else if (e.key === 'ArrowRight') nextIdx = Math.min(axisBtns.length - 1, idx + 1);
      else if (e.key === 'Home') nextIdx = 0;
      else if (e.key === 'End') nextIdx = axisBtns.length - 1;
      const target = axisBtns[nextIdx];
      if (!target) return;
      const nextHour = Number(target.dataset.hour);
      onSelectHour(nextHour);
      axis.querySelector(`.ds-axis-btn[data-hour="${nextHour}"]`)?.focus();
    });
  });

  return pts;
}

export function attachCurveScrub(host, getPoints, onSelectHour, getMinDepartHour = null) {
  if (!host) return;
  let dragging = false;

  const pickAtClientX = (clientX) => {
    const pts = getPoints();
    if (!pts.length) return;
    const rect = host.getBoundingClientRect();
    if (!rect.width) return;
    const svgX = ((clientX - rect.left) / rect.width) * 412;
    const first = pts[0];
    const last = pts[pts.length - 1];
    if (pts.length >= 2 && last.x > first.x) {
      const clampedX = Math.max(first.x, Math.min(last.x, svgX));
      const rawHr = first.hour + ((clampedX - first.x) / (last.x - first.x)) * (last.hour - first.hour);
      const loHr = Math.floor(rawHr);
      const a = pts.find((p) => p.hour === loHr);
      const b = pts.find((p) => p.hour === loHr + 1);
      if (a && b && !a.past && !b.past && !a.closed && !b.closed) {
        let qHr = Math.round(rawHr * 4) / 4;
        const minDep = typeof getMinDepartHour === 'function' ? getMinDepartHour() : null;
        if (Number.isFinite(minDep) && qHr < minDep - 1e-6) {
          qHr = Math.min(b.hour, minDep);
        }
        onSelectHour(qHr);
        return;
      }
    }
    let nearest = pts[0];
    let bestD = Infinity;
    for (const pt of pts) {
      const d = Math.abs(pt.x - svgX);
      if (d < bestD) {
        bestD = d;
        nearest = pt;
      }
    }
    onSelectHour(nearest.hour);
  };

  host.addEventListener('pointerdown', (e) => {
    dragging = true;
    try { host.setPointerCapture?.(e.pointerId); } catch { /* synthetic or unsupported */ }
    pickAtClientX(e.clientX);
  });
  host.addEventListener('pointermove', (e) => {
    if (dragging) pickAtClientX(e.clientX);
  });
  const stop = () => { dragging = false; };
  host.addEventListener('pointerup', stop);
  host.addEventListener('pointercancel', stop);
}
