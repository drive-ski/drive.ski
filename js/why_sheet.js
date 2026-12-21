/**
 * drive.ski - Plain-English "Why This Call" Sheet Renderer
 *
 * Keeps the sheet as calm and readable as the main page:
 *   1. Live corridor ribbon with outlined traction-control stretches (Today only)
 *   2. Active alerts / closures / road surface pills (only when active)
 *   3. Subtle stacked horizontal divider bar (clear road + traffic + weather + live)
 *   4. Clean typographic route comparison + worthwhile schedule Jump button
 */

import { getActualScopeMeta } from './core/observed_actuals.js';
import { formatAdvisoryRowDetail } from './core/parking_ops.js';
import { isFromMountain, isToMountain } from './core/region.js';
import {
  formatDurationHuman,
  formatHourParts,
  formatSnowLabel,
  formatSpeed,
  formatTemp,
  hasPrimaryClosureAtHour,
  isAlertActiveAtHour,
  resolveDefaultActiveHour,
  resolveDetourNotice,
  resolveLotForArrival,
  resolveOpsCueForDate,
  resolvePointAtHour,
} from './view_model.js';
import {
  I70_US6_JUNCTION_MP,
  buildCorridorSegments,
  clipInterval,
  corridorClipBounds,
  formatRoadCondition,
  resolveExplicitRouteKey,
  resolveRouteDisplayMeta,
  resolveRouteRoadCondition,
  segToneClass,
} from './sheets/corridor_ribbon.js';

export { buildCorridorSegments, formatRoadCondition };

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatEndClock(isoStr) {
  if (!isoStr) return '';
  const m = String(isoStr).match(/T(\d{2}):(\d{2})/);
  if (!m) return '';
  const h24 = Number(m[1]);
  const ampm = h24 >= 12 ? 'PM' : 'AM';
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `til ${h12}${m[2] === '00' ? '' : `:${m[2]}`} ${ampm}`;
}

function alertSeverityRank(alert) {
  const ev = String(alert?.event || '');
  if (/blizzard|emergency|closure/i.test(ev)) return 4;
  if (/warning/i.test(ev)) return 3;
  if (/watch/i.test(ev)) return 2;
  return 1;
}

function resolveTrafficRowLabel(dateMeta) {
  if (dateMeta?.isHoliday || dateMeta?.dayKind === 'holiday') return 'Holiday traffic';
  if (dateMeta?.dayKind === 'weekend') return 'Weekend traffic';
  if (dateMeta?.dayKind === 'friday') return 'Friday traffic';
  if (dateMeta?.date) {
    const dt = new Date(`${dateMeta.date}T12:00:00Z`);
    const dow = dt.getUTCDay();
    if (dow === 0 || dow === 6) return 'Weekend traffic';
    if (dow === 5) return 'Friday traffic';
  }
  return 'Typical traffic';
}

function apportionMinutes(entries, targetTotal) {
  const positive = entries.filter((e) => e.raw > 0);
  if (positive.length === 0 || targetTotal <= 0) return [];
  const rawSum = positive.reduce((s, e) => s + e.raw, 0);
  const scaled = positive.map((e) => {
    const exact = (e.raw / rawSum) * targetTotal;
    const floored = Math.max(1, Math.floor(exact));
    return { ...e, exact, minutes: floored, rem: exact - Math.floor(exact) };
  });
  let sum = scaled.reduce((s, e) => s + e.minutes, 0);
  while (sum < targetTotal) {
    const pick = scaled.slice().sort((a, b) => b.rem - a.rem || b.raw - a.raw)[0];
    pick.minutes += 1;
    pick.rem = -1;
    sum += 1;
  }
  while (sum > targetTotal) {
    const pick = scaled
      .filter((e) => e.minutes > 1)
      .sort((a, b) => a.rem - b.rem || a.raw - b.raw)[0];
    if (!pick) break;
    pick.minutes -= 1;
    sum -= 1;
  }
  return scaled.map(({ raw, exact, rem, ...rest }) => rest);
}

const _WEATHER_REASON_WHITELIST = [
  [/\bblizzard\b/i, 'Blizzard'],
  [/\bwinter storm\b/i, 'Storm warning'],
  [/\bhigh winds?\b/i, 'High winds'],
  [/\bgusty pass\b|\bwindy pass\b/i, 'Gusty pass'],
  [/\bR-?3\b/i, 'R-3 chains required'],
  [/\bR-?2\b/i, 'R-2 chain control'],
  [/\bR-?1\b/i, 'R-1 chain control'],
  [/\bchain law\b/i, 'Chain law'],
  [/\btraction law\b/i, 'Traction law'],
  [/\bicy roads?\b/i, 'Icy roads'],
  [/\bsnow\s*-?\s*packed roads?\b/i, 'Snowpacked'],
  [/\bwinter weather advisory\b/i, 'Weather advisory'],
];

function formatShortTransitMode(mode) {
  const m = String(mode || '').trim().toLowerCase();
  if (!m || m === 'walk') return '';
  if (m === 'shuttle_and_gondola') return 'shuttle/gondola';
  if (m === 'walk_or_shuttle') return 'walk/shuttle';
  return m.replace(/_/g, '/');
}

function buildResortOpsWhySection(vm, activePt) {
  const ops = vm?.resort?.opsContext;
  if (!ops || typeof ops !== 'object') return '';
  const isToday = vm?.date?.key === 'today';
  const goingUp = isToMountain(vm?.dir);
  const lotHr = goingUp && activePt && !activePt.past && Number.isFinite(activePt.durationS)
    ? activePt.hour + activePt.durationS / 3600
    : null;
  const activeLot = lotHr !== null
    ? resolveLotForArrival(ops, lotHr, {
        demandTier: vm.resort?.demandTier || 'quiet_weekday',
        fallbackAccessMin: vm.resort?.parkToLiftMin,
        accessProfile: vm.resort?.accessProfile || null,
        isWeekend: vm.date?.dayKind === 'weekend' || Boolean(vm.date?.isHoliday),
        vmsParkingAlert: isToday ? (ops?.vms_parking_alert || null) : null,
        lotCutoffLocal: vm.resort?.lotCutoffLocal || null,
      })
    : null;
  const info = resolveOpsCueForDate(ops, vm?.date?.date || null, { isToday, activeLot });
  const rows = [];

  const advRow = formatAdvisoryRowDetail(info.advisories);
  if (advRow) {
    const cls = advRow.warn ? 'ds-ops-row__v ds-ops-row__v--warn' : 'ds-ops-row__v';
    rows.push(
      `<div class="ds-ops-row"><span class="ds-ops-row__k">${esc(advRow.label)}</span><span class="${cls}">${esc(advRow.text)}</span></div>`,
    );
  }

  for (const ev of info.events.slice(0, 2)) {
    const detail = ev.note ? `${ev.title} · ${ev.note}` : ev.title;
    rows.push(
      `<div class="ds-ops-row"><span class="ds-ops-row__k">Event</span><span class="ds-ops-row__v">${esc(detail)}</span></div>`,
    );
  }
  if (info.vmsAlert) {
    const lockoutSuffix =
      activeLot?.lockoutActive && activeLot.hardLockoutPolicy === 'shelf_road_turnaround'
        ? ' · Shelf Rd turn-around at 100% full'
        : activeLot?.lockoutActive && activeLot.hardLockoutPolicy === 'full_lot_turnaround'
          ? ' · Turn-around at 100% full'
          : '';
    rows.push(
      `<div class="ds-ops-row"><span class="ds-ops-row__k">Highway sign</span><span class="ds-ops-row__v ds-ops-row__v--warn">${esc(`${info.vmsAlert}${lockoutSuffix}`)}</span></div>`,
    );
  }
  if (info.windRisk === 'HIGH' || info.windRisk === 'ELEVATED') {
    const wLabel = info.windRisk === 'HIGH' ? 'High risk' : 'Elevated risk';
    const gTxt = info.maxGustMph ? ` (${formatSpeed(info.maxGustMph)} gusts)` : '';
    rows.push(
      `<div class="ds-ops-row"><span class="ds-ops-row__k">Wind holds</span><span class="ds-ops-row__v ds-ops-row__v--warn">${esc(`${wLabel}${gTxt}`)}</span></div>`,
    );
  }
  if (info.snowCheck && info.snowCheck.status !== 'UNCONFIRMED' && info.snowCheck.status !== 'QUIET') {
    let sTxt = '';
    let sCls = 'ds-ops-row__v';
    if (info.snowCheck.status === 'CONFIRMED_POWDER' && info.snowCheck.confirmedIn !== null) {
      sTxt = `Confirmed ${info.snowCheck.confirmedIn}" overnight`;
      sCls = 'ds-ops-row__v ds-ops-row__v--ok';
    } else if (info.snowCheck.status === 'UNDERPERFORMED' && info.snowCheck.confirmedIn !== null) {
      sTxt = `${info.snowCheck.confirmedIn}" fell vs ${info.snowCheck.forecastIn ?? 0}" forecast`;
      sCls = 'ds-ops-row__v ds-ops-row__v--warn';
    } else if (info.snowCheck.status === 'CONFIRMED_TRACE' && info.snowCheck.confirmedIn !== null) {
      sTxt = `${info.snowCheck.confirmedIn}" measured`;
    }
    if (sTxt) {
      rows.push(
        `<div class="ds-ops-row"><span class="ds-ops-row__k">Snow check</span><span class="${sCls}">${esc(sTxt)}</span></div>`,
      );
    }
  }

  if (rows.length === 0) return '';
  return (
    `<div>` +
    `<div class="ds-sec-lbl"><span>Mountain &amp; Parking</span></div>` +
    `<div class="ds-ops-card">${rows.join('')}</div>` +
    `</div>`
  );
}

function resolveLiveSurfaceCond(vm, activePt) {
  if (!vm || (vm.date && vm.date.key !== 'today')) return null;
  const explicitKey = resolveExplicitRouteKey(activePt);
  const isStandaloneAlt = Boolean(resolveRouteDisplayMeta(explicitKey, vm.liveRoutes, vm.resort));
  return formatRoadCondition(resolveRouteRoadCondition(vm, explicitKey, isStandaloneAlt));
}

function resolveLiveOperationalControls(vm, activePt) {
  if (!vm || (vm.date && vm.date.key !== 'today') || activePt?.past) return null;
  const explicitKey = resolveExplicitRouteKey(activePt);
  const routeMeta = resolveRouteDisplayMeta(explicitKey, vm.liveRoutes, vm.resort);
  if (routeMeta) {
    const direct = vm.liveRoutes?.[explicitKey]?.operational_controls;
    if (direct) return direct;
    if (vm.resort?.corridorId === routeMeta.corridorId) {
      return vm.liveCorridor?.operational_controls || null;
    }
    return null;
  }
  return vm.liveCorridor?.operational_controls || null;
}

function buildWeatherRowLabel(activePt, vm, snowTxt, tempTxt) {
  if (snowTxt) return [snowTxt, tempTxt].filter(Boolean).join(' · ');
  const cues = [];
  const pushCue = (lbl) => {
    if (!lbl || cues.length >= 2) return;
    const low = lbl.toLowerCase();
    const isDup = cues.some((c) => {
      const cl = c.toLowerCase();
      return cl === low || (/\bicy\b/.test(cl) && /\bicy\b/.test(low)) || (/\bsnow/.test(cl) && /\bsnow/.test(low));
    });
    if (!isDup) cues.push(lbl);
  };
  const pushWhitelist = (txt) => {
    const str = String(txt || '');
    if (!str) return;
    for (const [re, label] of _WEATHER_REASON_WHITELIST) {
      if (cues.length >= 2) break;
      if (re.test(str)) pushCue(label);
    }
  };
  const liveOps = resolveLiveOperationalControls(vm, activePt);
  const rLevel = String(liveOps?.chain_control_level || '').toUpperCase().replace(/^R([123])$/, 'R-$1');
  if (rLevel === 'R-3') pushCue('R-3 chains required');
  else if (rLevel === 'R-2') pushCue('R-2 chain control');
  else if (rLevel === 'R-1') pushCue('R-1 chain control');
  else if (liveOps?.chain_law_code18) pushCue('Chain law');
  else if (liveOps?.traction_law_code15) pushCue('Traction law');
  if (!activePt?.past) {
    const cond = resolveLiveSurfaceCond(vm, activePt);
    if (cond && cond.tone === 'warn') pushCue(cond.text);
  }
  const activeAlerts = Array.isArray(vm?.activeAlerts) ? vm.activeAlerts : [];
  for (const a of activeAlerts) {
    if (cues.length >= 2) break;
    if (!isAlertActiveAtHour(a, vm?.date?.date, activePt?.hour)) continue;
    pushWhitelist(a?.event);
  }
  pushWhitelist(activePt?.reason);
  if (cues.length === 0) pushCue('Road weather');
  return [...cues, tempTxt].filter(Boolean).join(' · ');
}

function hasAdverseLiveSurface(vm, activePt) {
  const cond = resolveLiveSurfaceCond(vm, activePt);
  return Boolean(cond && cond.tone === 'warn');
}

/**
 * Build a reconciled clear-road + traffic + weather + live breakdown whose minutes
 * sum cleanly to the displayed total duration for the stacked section-divider bar.
 */
export function buildTimeBreakdown(activePt, vm = null) {
  if (!activePt || activePt.closed || !Number.isFinite(activePt.durationS) || activePt.durationS <= 0) {
    return null;
  }
  const totalMin = Math.max(1, Math.round(activePt.durationS / 60));
  const rawDelay = Math.max(0, Math.round(activePt.delayMin || 0));
  const delayMin = rawDelay >= 5 && rawDelay < totalMin ? rawDelay : 0;
  const baseMin = Math.max(1, totalMin - delayMin);
  const baseHuman = formatDurationHuman(baseMin * 60);
  const totalHuman = activePt.durationHuman || formatDurationHuman(totalMin * 60);

  const tempTxt = formatTemp(activePt.tempC);
  const snowTxt = formatSnowLabel(activePt.snowMmH);
  const wxDisplay = [snowTxt, tempTxt].filter(Boolean).join(' · ');

  const delaySegs = [];
  let weatherIncluded = false;

  if (delayMin > 0) {
    const attr = activePt.attr && typeof activePt.attr === 'object' ? activePt.attr : {};
    const trafficLabel = resolveTrafficRowLabel(vm?.date);
    const wxDelayName = buildWeatherRowLabel(activePt, vm, snowTxt, tempTxt);
    const rawCauses = [
      { kind: 'traffic', raw: Number(attr.t ?? 0), name: trafficLabel },
      { kind: 'weather', raw: Number(attr.w ?? 0), name: wxDelayName || 'Weather' },
      { kind: 'live', raw: Number(attr.l ?? 0), name: 'Live slowdown' },
    ];
    const parts = apportionMinutes(rawCauses, delayMin);
    if (parts.length > 0) {
      for (const p of parts) {
        if (p.kind === 'weather') weatherIncluded = true;
        delaySegs.push({ kind: p.kind, minutes: p.minutes, name: p.name, value: `+${p.minutes}m`, label: `${p.name} +${p.minutes}m` });
      }
    } else {
      delaySegs.push({ kind: 'traffic', minutes: delayMin, name: 'Expected delay', value: `+${delayMin}m`, label: `Expected delay +${delayMin}m` });
    }
  }

  const wxTrail = !weatherIncluded && wxDisplay ? wxDisplay : null;
  const baseLabel = hasAdverseLiveSurface(vm, activePt) ? 'Base drive' : 'Clear road';
  const baseName = wxTrail ? `${baseLabel} · ${wxTrail}` : baseLabel;
  const segments = [
    { kind: 'base', minutes: baseMin, name: baseName, value: baseHuman, label: `${baseName} ${baseHuman}` },
    ...delaySegs,
  ];
  const ariaParts = segments.map((s) => s.label);
  return {
    totalMin,
    totalHuman,
    baseMin,
    baseHuman,
    delayMin,
    segments,
    wxTrail,
    ariaLabel: `Drive breakdown: ${ariaParts.join(', ')}`,
  };
}

export function buildAttributionLines(activePt) {
  const attr = activePt?.attr;
  if (!attr || typeof attr !== 'object') return [];
  const specs = [
    ['t', 'Typical traffic'],
    ['w', 'Weather'],
    ['l', 'Live slowdown'],
  ];
  const lines = [];
  for (const [key, label] of specs) {
    const raw = Number(attr[key] ?? 0);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const rounded = Math.round(raw / 5) * 5;
    if (rounded < 5) continue;
    lines.push({ key, label, minutes: rounded, text: `${label} ~+${rounded}m` });
    if (lines.length >= 3) break;
  }
  return lines;
}

export function buildPastMissExplanation(vm, activePt) {
  if (!activePt?.past || !Number.isFinite(activePt.actualS)) return null;
  const forecastS = Number.isFinite(activePt.curveForecastS)
    ? activePt.curveForecastS
    : Number.isFinite(activePt.actualForecastS)
      ? activePt.actualForecastS
      : activePt.durationS;
  if (!Number.isFinite(forecastS)) return null;
  const diffS = activePt.actualS - forecastS;
  if (Math.abs(diffS) < 900) return null;

  const deltaMin = Math.round(diffS / 60);
  const signed = deltaMin > 0 ? `+${deltaMin}m` : `-${Math.abs(deltaMin)}m`;
  const dirWord = deltaMin > 0 ? 'slower' : 'faster';
  const verb = activePt.actualState === 'inflight' ? 'Tracking' : 'Ran';
  const cleanReason = String(activePt.actualReason || activePt.reason || '')
    .replace(/\u2014/g, ' - ')
    .replace(/traction law[^,;]*/i, 'winter tire rules')
    .replace(/chain law[^,;]*/i, 'chain rules')
    .trim();
  const fcHuman =
    activePt.curveForecastS === activePt.actualForecastS && activePt.actualForecastHuman
      ? activePt.actualForecastHuman
      : formatDurationHuman(forecastS);
  const actHuman = activePt.actualHuman || formatDurationHuman(activePt.actualS);

  const scopeDetail = getActualScopeMeta(activePt.actualScope, vm?.resort?.corridorId || null)?.whyDetail || '';

  if (Number.isFinite(activePt.actualMeanMph) && activePt.actualMeanMph > 0) {
    const mphTxt = `${formatSpeed(activePt.actualMeanMph)} observed`;
    const tail = [mphTxt, scopeDetail, cleanReason].filter(Boolean).join('; ');
    return `${verb} ${signed} ${dirWord} than forecast (${tail}).`;
  }
  const causeTxt = cleanReason ? ` for ${cleanReason}` : '';
  const scopeTail = scopeDetail ? `; ${scopeDetail}` : '';
  return `${verb} ${signed} ${dirWord} than forecast (drove ${actHuman} vs ${fcHuman} called${causeTxt}${scopeTail}).`;
}

/**
 * Build compact road-rules, alert, surface condition, and weather pills (deduplicated, severity-ranked).
 */
export function extractRoadPills(vm, activePt) {
  const pills = [];
  const isToday = !vm.date || vm.date.key === 'today';
  const hourHasClosure = hasPrimaryClosureAtHour(vm, activePt);

  const alerts = (vm.activeAlerts || [])
    .filter((a) => (activePt ? isAlertActiveAtHour(a, vm.date?.date, activePt.hour) : true))
    .slice()
    .sort((a, b) => alertSeverityRank(b) - alertSeverityRank(a));
  if (alerts.length > 0) {
    const top = alerts[0];
    const til = formatEndClock(top.ends);
    const tone = alertSeverityRank(top) >= 3 ? 'red' : 'warn';
    pills.push({ kind: 'alert', text: `${top.event || 'Winter Alert'}${til ? ` · ${til}` : ''}`, tone });
  }

  const explicitKey = resolveExplicitRouteKey(activePt);
  const routeMeta = resolveRouteDisplayMeta(explicitKey, vm.liveRoutes, vm.resort);
  const isStandaloneAlt = Boolean(routeMeta);
  const maxMpOverride = explicitKey === 'g_us6_golden' ? I70_US6_JUNCTION_MP : null;
  const { clipLo, clipHi } = corridorClipBounds(vm.resort, maxMpOverride);
  const routeIncidents = isToday
    ? isStandaloneAlt
      ? [
          ...(vm.liveRoutes?.[explicitKey]?.incidents || []),
          ...(vm.resort?.corridorId === routeMeta.corridorId ? vm.liveCorridor?.incidents || [] : []),
        ]
      : [
          ...(vm.liveCorridor?.incidents || []),
          ...(explicitKey === 'g_us6_golden' ? vm.liveRoutes?.g_us6_golden?.incidents || [] : []),
        ]
    : [];

  let tractionRange = null;
  let hasChainLaw = false;
  let chainControlLevel = 0;
  let chainControlRange = null;
  let closureMp = null;

  for (const inc of routeIncidents) {
    const clipped = isStandaloneAlt
      ? [Number(inc.mp ?? 0), Number(inc.end_mp ?? inc.mp ?? 0)]
      : clipInterval(inc.mp ?? 0, inc.end_mp ?? inc.mp ?? 0, clipLo, clipHi);
    if (!clipped) continue;
    const [cLo, cHi] = [Math.round(Math.min(clipped[0], clipped[1])), Math.round(Math.max(clipped[0], clipped[1]))];
    const t = String(inc.type || '');
    const rMatch = t.match(/\bR-?([123])\b/i);
    if (inc.is_closure && hourHasClosure && closureMp === null) {
      const rawMp = Number(inc.mp ?? cLo);
      closureMp = isStandaloneAlt ? Math.round(rawMp) : Math.round(Math.max(clipLo, Math.min(clipHi, rawMp)));
    } else if (rMatch) {
      const lvl = Number(rMatch[1]);
      if (lvl > chainControlLevel) {
        chainControlLevel = lvl;
        chainControlRange = [cLo, cHi];
      } else if (lvl === chainControlLevel && (!chainControlRange || cHi - cLo > chainControlRange[1] - chainControlRange[0])) {
        chainControlRange = [cLo, cHi];
      }
    } else if (/traction law/i.test(t)) {
      if (!tractionRange || cHi - cLo > tractionRange[1] - tractionRange[0]) {
        tractionRange = [cLo, cHi];
      }
    } else if (/chain law/i.test(t)) {
      hasChainLaw = true;
    }
  }

  if (chainControlLevel === 0 && isToday) {
    const liveOps = resolveLiveOperationalControls(vm, activePt);
    const rOps = String(liveOps?.chain_control_level || '').match(/^R-?([123])$/i);
    if (rOps) chainControlLevel = Number(rOps[1]);
  }

  if (closureMp !== null) {
    pills.push({ kind: 'closure', text: `Closure near MP ${closureMp}`, tone: 'red' });
  }
  if (chainControlLevel > 0) {
    const span = chainControlRange && chainControlRange[1] > chainControlRange[0]
      ? ` (MP ${chainControlRange[0]}-${chainControlRange[1]})`
      : '';
    const rText =
      chainControlLevel === 3
        ? `R-3: Chains required on all vehicles${span}`
        : chainControlLevel === 2
          ? `R-2: Chains or 4WD/AWD with snow tires required${span}`
          : `R-1: Chains or snow tires required${span}`;
    pills.push({ kind: 'chain_control', text: rText, tone: chainControlLevel === 3 ? 'red' : 'warn' });
  }
  if (tractionRange) {
    const span = tractionRange[1] > tractionRange[0] ? ` (MP ${tractionRange[0]}-${tractionRange[1]})` : '';
    pills.push({ kind: 'traction', text: `AWD/4WD or winter tires required${span}`, tone: 'warn' });
  }
  if (hasChainLaw) {
    pills.push({ kind: 'chain', text: 'Commercial chain law active', tone: 'warn' });
  }

  if (isToday) {
    const condPill = formatRoadCondition(resolveRouteRoadCondition(vm, explicitKey, isStandaloneAlt));
    if (condPill && !pills.some((p) => p.text.toLowerCase() === condPill.text.toLowerCase())) {
      pills.push({ kind: 'condition', ...condPill });
    }
  }

  if (activePt) {
    const wx = [formatTemp(activePt.tempC), formatSnowLabel(activePt.snowMmH)].filter(Boolean);
    if (wx.length > 0) {
      pills.push({ kind: 'weather', text: wx.join(' · '), tone: 'neutral' });
    }
  }

  return pills;
}

function pickBetterJumpOption(vm, activePt) {
  if (!activePt) return null;
  const curS = activePt.durationS;
  if (!Number.isFinite(curS)) return null;

  const optHr = resolveDefaultActiveHour(vm);
  const targetHr = Number.isFinite(optHr) ? optHr : vm.bestHour;
  if (Number.isFinite(targetHr) && Math.abs(targetHr - activePt.hour) > 1e-6) {
    const bestPt = resolvePointAtHour(vm.hourly || [], targetHr);
    if (bestPt && !bestPt.past && !bestPt.closed) {
      const saveMin = Math.round((curS - bestPt.durationS) / 60);
      if (activePt.closed || saveMin >= 5) {
        const parts = formatHourParts(bestPt.hour);
        return {
          hour: bestPt.hour,
          label: `Best time · ${parts.main} ${parts.ampm}`,
          durationHuman: bestPt.durationHuman,
          saveMin: saveMin > 0 ? saveMin : 0,
        };
      }
    }
  }

  let bestOpt = null;
  let bestSaveMin = 9;
  for (const st of vm.strategyOptions || []) {
    if (st.hour === activePt.hour) continue;
    const matchPt = (vm.hourly || []).find((h) => h.hour === st.hour);
    if (!matchPt || matchPt.past || matchPt.closed) continue;
    const saveMin = Math.round((curS - matchPt.durationS) / 60);
    const hourDiff = Math.abs(st.hour - activePt.hour);
    const worthwhile = saveMin >= 20 || (saveMin >= 10 && hourDiff <= 2);
    if (worthwhile && saveMin > bestSaveMin) {
      bestSaveMin = saveMin;
      const parts = formatHourParts(st.hour);
      bestOpt = {
        hour: st.hour,
        label: st.hour > activePt.hour ? `Wait until ${parts.main} ${parts.ampm}` : `Leave at ${parts.main} ${parts.ampm}`,
        durationHuman: matchPt.durationHuman,
        saveMin,
      };
    }
  }
  return bestOpt;
}

export function renderWhySheetContent({ titleEl, subEl, bodyEl, vm, activePt, onJumpHour }) {
  if (!bodyEl || !vm) return;

  const goingUp = isToMountain(vm.dir);
  const hrLabel = activePt ? activePt.label : vm.date.shortLabel;
  if (titleEl) {
    titleEl.textContent =
      goingUp
        ? `${vm.origin.displayLabel} → ${vm.resort.short} · ${hrLabel}`
        : `${vm.resort.short} → ${vm.origin.displayLabel} · ${hrLabel}`;
  }
  const adverseSurface = hasAdverseLiveSurface(vm, activePt);
  if (subEl) {
    const detour = resolveDetourNotice(vm, activePt);
    const dayPrefix = vm.date?.shortLabel ? `${vm.date.shortLabel} · ` : '';
    const calmLabel = adverseSurface ? 'Normal traffic' : 'Clear roads';
    if (detour) {
      subEl.textContent = `Detour: ${detour.detourName} · ${detour.closedLabel}`;
    } else if (activePt?.closed) {
      subEl.textContent = `${dayPrefix}Closed on ${vm.resort.corridorId}`;
    } else if (activePt && activePt.delayMin >= 5) {
      subEl.textContent = `${dayPrefix}${activePt.durationHuman} (${activePt.delayMin}m slower than ${adverseSurface ? 'normal traffic' : 'clear roads'})`;
    } else if (activePt) {
      subEl.textContent = `${dayPrefix}${activePt.durationHuman} · ${calmLabel}`;
    } else {
      subEl.textContent = `${dayPrefix}${calmLabel}`;
    }
  }

  const sections = [];

  const missNote = buildPastMissExplanation(vm, activePt);
  if (missNote) {
    sections.push(`<div class="ds-note-box ds-miss-note">${esc(missNote)}</div>`);
  } else if (activePt && !activePt.past && !activePt.closed) {
    const p2l = Number(vm.resort?.parkToLiftMin) || 0;
    const rawNote = String(vm.resort?.parkToLiftNote || '').trim();
    const parseClock = (s) => {
      const parts = String(s || '').split(':').map(Number);
      return Number.isFinite(parts[0]) ? parts[0] + (Number(parts[1]) || 0) / 60 : null;
    };
    if (goingUp && vm.resort?.liftOpen && p2l > 0) {
      const openHr = parseClock(vm.resort.liftOpen);
      const closeHr = vm.resort?.liftClose ? parseClock(vm.resort.liftClose) : null;
      if (openHr !== null) {
        const lotHr = activePt.hour + activePt.durationS / 3600;
        const isWknd = vm.date?.dayKind === 'weekend' || Boolean(vm.date?.isHoliday);
        const activeLot = resolveLotForArrival(vm.resort?.opsContext, lotHr, {
          demandTier: vm.resort?.demandTier || 'quiet_weekday',
          fallbackAccessMin: vm.resort?.parkToLiftMin,
          accessProfile: vm.resort?.accessProfile || null,
          isWeekend: isWknd,
          vmsParkingAlert: vm.date?.key === 'today' ? (vm.resort?.opsContext?.vms_parking_alert || null) : null,
          lotCutoffLocal: vm.resort?.lotCutoffLocal || null,
        });
        const effP2l = activeLot ? activeLot.effectiveAccessMin : p2l;
        const liftHr = lotHr + effP2l / 60;
        const openFmt = formatHourParts(openHr);
        const onLiftFmt = formatHourParts(liftHr);
        const shiftedMode = activeLot?.shifted ? formatShortTransitMode(activeLot.transitMode) : '';
        const accessTxt = activeLot?.shifted && activeLot.lotName
          ? `~${effP2l}m via ${activeLot.lotName}${shiftedMode ? ` (${shiftedMode})` : ''}`
          : (rawNote
            ? `~${effP2l}m ${/to lift$/i.test(rawNote) ? rawNote : `via ${rawNote}`}`
            : (effP2l <= 20 ? `~${effP2l}m park to lift` : `~${effP2l}m park & walk/shuttle`));
        const isAfternoonLaps = Boolean(liftHr > openHr + 1.5 && closeHr !== null && closeHr > liftHr);
        if (isAfternoonLaps) {
          const closeFmt = formatHourParts(closeHr);
          const remMin = Math.max(0, Math.round((closeHr - liftHr) * 60));
          const remH = Math.floor(remMin / 60);
          const remM = remMin % 60;
          const remTxt = remH > 0 ? (remM > 0 ? `${remH}h${String(remM).padStart(2, '0')}m` : `${remH}h`) : `${remMin}m`;
          const turnoverNote = activeLot?.turnoverActive ? ' · close lots opening' : '';
          const rezTxt = vm.resort?.reservationNote ? `<div class="ds-note-sub">${esc(vm.resort.reservationNote)}</div>` : '';
          sections.push(
            `<div class="ds-note-box">Afternoon laps · ${esc(accessTxt)} · at lift ~${esc(onLiftFmt.main)} ${esc(onLiftFmt.ampm)} (~${esc(remTxt)} before ${esc(closeFmt.main)} ${esc(closeFmt.ampm)} close)${esc(turnoverNote)}${rezTxt}</div>`,
          );
        } else {
          const cutoffHr = vm.resort?.lotCutoffLocal ? parseClock(vm.resort.lotCutoffLocal) : null;
          const cutoffFmt = cutoffHr !== null ? formatHourParts(cutoffHr) : null;
          const cutoffTxt = cutoffFmt ? ` · target lot by ${cutoffFmt.main} ${cutoffFmt.ampm}` : '';
          const rezTxt = vm.resort?.reservationNote ? `<div class="ds-note-sub">${esc(vm.resort.reservationNote)}</div>` : '';
          sections.push(
            `<div class="ds-note-box">First chair ${esc(openFmt.main)} ${esc(openFmt.ampm)} · ${esc(accessTxt)} · at lift ~${esc(onLiftFmt.main)} ${esc(onLiftFmt.ampm)}${esc(cutoffTxt)}${rezTxt}</div>`,
          );
        }
      }
    } else if (isFromMountain(vm.dir) && vm.resort?.liftClose) {
      const l2c = Number(vm.resort?.liftToCarMin) || p2l;
      const closeHr = parseClock(vm.resort.liftClose);
      if (closeHr !== null && l2c > 0) {
        const closeFmt = formatHourParts(closeHr);
        const homeFmt = formatHourParts(activePt.hour + activePt.durationS / 3600);
        const timingTxt = activePt.hour < closeHr + l2c / 60 - 0.35 ? 'leaving early' : `~${l2c}m lift to car`;
        sections.push(
          `<div class="ds-note-box">Last chair ${esc(closeFmt.main)} ${esc(closeFmt.ampm)} · ${esc(timingTxt)} · home ~${esc(homeFmt.main)} ${esc(homeFmt.ampm)}</div>`,
        );
      }
    }
  }

  const allPills = extractRoadPills(vm, activePt);
  const segModel =
    !vm.date || vm.date.key === 'today'
      ? buildCorridorSegments(vm.liveCorridor, vm.resort, vm.dir, { activePt, liveRoutes: vm.liveRoutes, compass: vm.liveCompass })
      : null;
  const hasLiveRibbon = Boolean(segModel && !segModel.unmeasured && segModel.ribbon.length > 0);
  const hasRibbonTraction = Boolean(hasLiveRibbon && (segModel.tractionOverlays || []).length > 0);
  const inlineSurfacePill = hasLiveRibbon ? allPills.find((p) => p.kind === 'condition') || null : null;

  if (hasLiveRibbon) {
    const segBars = segModel.ribbon
      .map((s) => `<div class="ds-seg ds-seg--${segToneClass(s.status)}" style="flex:${s.lenMi.toFixed(1)}"></div>`)
      .join('');
    const tractionHalos = (segModel.tractionOverlays || [])
      .map(
        (ov) =>
          `<div class="ds-ribbon-traction" style="left:${ov.leftPct}%;width:${ov.widthPct}%" aria-hidden="true"></div>`,
      )
      .join('');
    const keyParts = [];
    if (segModel.tractionLabel) {
      keyParts.push(`<span class="ds-ribbon-key__box" aria-hidden="true"></span><span>${esc(segModel.tractionLabel)}</span>`);
    }
    if (inlineSurfacePill) {
      if (keyParts.length > 0) keyParts.push(`<span aria-hidden="true">·</span>`);
      keyParts.push(`<span class="ds-ribbon-key__warn">${esc(inlineSurfacePill.text)}</span>`);
    }
    const tractionKeyHtml = keyParts.length > 0 ? `<div class="ds-ribbon-key">${keyParts.join('')}</div>` : '';
    const zoneRows = segModel.highlights
      .map((z) => {
        const cls = segToneClass(z.status);
        const mpHtml = z.mpRange ? ` <span class="ds-zone-mp">${esc(z.mpRange)}</span>` : '';
        return (
          `<div class="ds-zone-row">` +
          `<span class="ds-zone-name"><span class="ds-dot ds-dot--${cls}"></span>${esc(z.label)}${mpHtml}</span>` +
          `<span class="ds-zone-val ds-zone-val--${cls}">${esc(z.speedText)}</span>` +
          `</div>`
        );
      })
      .join('');

    const dirTitle =
      segModel.title ||
      (goingUp
        ? `Live ${segModel.corridorId} ${segModel.dirLabel} to ${vm.resort.short}`
        : `Live ${segModel.corridorId} ${segModel.dirLabel} from ${vm.resort.short}`);
    const ribbonMeta = [segModel.tractionLabel, inlineSurfacePill?.text].filter(Boolean).join('. ');
    const ribbonAria = ribbonMeta
      ? `Live route speed breakdown. ${ribbonMeta}.`
      : 'Live route speed breakdown';
    const hasGeoMid = Boolean(segModel.midLabel && Number.isFinite(segModel.midPct));
    const inlineMidHtml = !hasGeoMid && segModel.midLabel ? `<span>${esc(segModel.midLabel)}</span>` : '';
    let geoMidRowHtml = '';
    if (hasGeoMid) {
      const p = Math.max(0, Math.min(100, segModel.midPct));
      const leftGrow = p.toFixed(1);
      const rightGrow = (100 - p).toFixed(1);
      geoMidRowHtml =
        `<div class="ds-ribbon-geo">` +
        `<span class="ds-ribbon-mid-tick" style="left:${leftGrow}%" aria-hidden="true"></span>` +
        `<span class="ds-ribbon-geo-sp" style="flex-grow:${leftGrow}" aria-hidden="true"></span>` +
        `<span class="ds-ribbon-mid">${esc(segModel.midLabel)}</span>` +
        `<span class="ds-ribbon-geo-sp" style="flex-grow:${rightGrow}" aria-hidden="true"></span>` +
        `</div>`;
    }
    sections.push(
      `<div>` +
      `<div class="ds-sec-lbl"><span>${esc(dirTitle)}</span><span class="ds-sec-lbl__meta">${esc(segModel.freshLabel)}</span></div>` +
      `<div class="ds-ribbon-ends"><span>${esc(segModel.leftLabel)}</span>${inlineMidHtml}<span>${esc(segModel.rightLabel)}</span></div>` +
      `<div class="ds-ribbon-wrap">` +
      `<div class="ds-ribbon" role="img" aria-label="${esc(ribbonAria)}">${segBars}</div>` +
      `${tractionHalos}` +
      `</div>` +
      `${geoMidRowHtml}` +
      `${tractionKeyHtml}` +
      `<div class="ds-zones">${zoneRows}</div>` +
      `</div>`,
    );
  } else if (segModel?.unmeasured) {
    const unmTitle = segModel.title || `Live ${segModel.corridorId} Sensors`;
    sections.push(
      `<div>` +
      `<div class="ds-sec-lbl"><span>${esc(unmTitle)}</span><span class="ds-sec-lbl__meta">${esc(segModel.freshLabel)}</span></div>` +
      `<div class="ds-note-box">${esc(segModel.message)}</div>` +
      `</div>`,
    );
  }

  const alertPills = allPills.filter((p) => {
    if (p.kind === 'weather') return false;
    if ((p.kind === 'traction' || p.kind === 'chain_control') && hasRibbonTraction) return false;
    if (p.kind === 'condition' && inlineSurfacePill) return false;
    return true;
  });
  if (alertPills.length > 0) {
    const pillHtml = alertPills
      .map((p) => {
        const cls = p.tone === 'red' ? 'ds-pill ds-pill--red' : p.tone === 'warn' ? 'ds-pill ds-pill--warn' : 'ds-pill';
        return `<span class="${cls}">${esc(p.text)}</span>`;
      })
      .join('');
    const showHeading = !segModel || segModel.unmeasured;
    sections.push(
      `<div>` +
      `${showHeading ? `<div class="ds-sec-lbl"><span>Road Rules &amp; Alerts</span></div>` : ''}` +
      `<div class="ds-pills">${pillHtml}</div>` +
      `</div>`,
    );
  }

  const breakdown = buildTimeBreakdown(activePt, vm);
  if (breakdown) {
    const rowsHtml = breakdown.segments
      .map((seg) => {
        const rowCls = seg.kind === 'base' ? 'ds-bd-row ds-bd-row--base' : 'ds-bd-row';
        return (
          `<div class="${rowCls}">` +
          `<span class="ds-bd-left"><span class="ds-bd-swatch ds-bd-swatch--${seg.kind}" aria-hidden="true"></span>${esc(seg.name)}</span>` +
          `<span class="ds-bd-val">${esc(seg.value)}</span>` +
          `</div>`
        );
      })
      .join('');
    const tickParts = [];
    breakdown.segments.forEach((seg, idx) => {
      if (idx > 0) tickParts.push(`<div class="ds-tick-mark" aria-hidden="true"></div>`);
      const edgeCls =
        breakdown.segments.length === 1
          ? ' ds-tick-seg--only'
          : idx === 0
            ? ' ds-tick-seg--start'
            : idx === breakdown.segments.length - 1
              ? ' ds-tick-seg--end'
              : '';
      tickParts.push(`<div class="ds-tick-seg ds-time-seg--${seg.kind}${edgeCls}" style="flex:${seg.minutes}"></div>`);
    });
    const headingHtml = breakdown.delayMin > 0 ? `<div class="ds-sec-lbl"><span>Drive Breakdown</span></div>` : '';
    sections.push(
      `<div class="ds-breakdown">` +
      `${headingHtml}` +
      `<div class="ds-bd-list">${rowsHtml}</div>` +
      `<div class="ds-tick-bar" role="img" aria-label="${esc(breakdown.ariaLabel)}">${tickParts.join('')}</div>` +
      `</div>`,
    );
  }

  const cands = (activePt?.candidates || []).filter((c, idx) => idx <= 1 || c.closed || c.deltaMin <= 60);
  if (cands.length > 0) {
    const routeRows = cands
      .map((c, idx) => {
        const isWin = idx === 0 && !c.closed;
        const rightHtml = c.closed
          ? 'Closed'
          : isWin
            ? `${esc(c.durationHuman)} · Fastest`
            : `${esc(c.durationHuman)} <span class="ds-route-delta">(+${c.deltaMin}m)</span>`;
        const cls = c.closed ? ' ds-route-row--closed' : isWin ? ' ds-route-row--win' : '';
        return (
          `<div class="ds-route-row${cls}">` +
          `<span class="ds-route-name">${esc(c.route)}</span>` +
          `<span class="ds-route-time">${rightHtml}</span>` +
          `</div>`
        );
      })
      .join('');
    sections.push(
      `<div><div class="ds-sec-lbl"><span>Routes at ${esc(hrLabel)}</span></div><div class="ds-routes">${routeRows}</div></div>`,
    );
  }

  const jump = pickBetterJumpOption(vm, activePt);
  if (jump) {
    const saveTxt = jump.saveMin > 0 ? ` (saves ${jump.saveMin}m)` : '';
    sections.push(
      `<button type="button" class="ds-jump-row" data-jump-hour="${jump.hour}">` +
      `<span><strong>${esc(jump.label)}</strong> · ${esc(jump.durationHuman)}${esc(saveTxt)}</span>` +
      `<span class="ds-jump-cta">Jump →</span>` +
      `</button>`,
    );
  }

  const opsSectionHtml = buildResortOpsWhySection(vm, activePt);
  if (opsSectionHtml) {
    sections.push(opsSectionHtml);
  }

  if (vm.resort.caveat) {
    sections.push(`<div class="ds-note-box"><strong>Data coverage:</strong> ${esc(vm.resort.caveat)}</div>`);
  }

  bodyEl.innerHTML = sections.join('');
  bodyEl.querySelector('[data-jump-hour]')?.addEventListener('click', (e) => {
    const hr = Number(e.currentTarget.dataset.jumpHour);
    if (Number.isFinite(hr) && typeof onJumpHour === 'function') {
      onJumpHour(hr);
    }
  });
}
