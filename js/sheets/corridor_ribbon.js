/**
 * drive.ski - Pure Live Corridor Ribbon & Traction-Zone Geometry Builder
 *
 * Slices live CDOT radar stretches, standalone mountain routes, and US-6 -> I-70
 * composite feeds strictly to the user's resort exit, and projects active
 * traction-control milepost spans onto the ribbon without speculation.
 */

import {
  formatSpeed,
  formatSpeedRange,
  getRegionCorridorMeta,
  getRegionPrimaryCorridor,
  isToMountain,
} from '../core/region.js';

const COMPASS_LABELS = {
  WB: 'Westbound',
  EB: 'Eastbound',
  NB: 'Northbound',
  SB: 'Southbound',
};

const I70_WEST_EXIT_MP = {
  wp: 232,
  loveland: 216,
  abasin: 216,
  keystone: 205,
  breck: 205,
  copper: 195,
  vail: 176,
  bc: 167,
};

const I70_EAST_GATEWAY_MP = 259;
export const I70_US6_JUNCTION_MP = 244;
const US6_CLEAR_CREEK_LEN_MI = 12.0;

export const ROUTE_DISPLAY_META = {
  g_us285_morrison: { corridorId: 'US-285', label: 'US-285 Hoosier', fromLabel: 'Morrison', midLabel: 'Hoosier Pass', toLabel: 'Breck' },
  g_us24_cos: { corridorId: 'US-24', label: 'US-24 Ute Pass', fromLabel: 'Manitou', midLabel: 'Woodland Park', toLabel: 'Hoosier Pass' },
  g_co119_boulder: { corridorId: 'CO-119', label: 'CO-119 Boulder Cyn', fromLabel: 'Boulder', midLabel: 'Nederland', toLabel: 'Eldora' },
  g_co72_arvada: { corridorId: 'CO-72', label: 'CO-72 Coal Creek', fromLabel: 'Arvada', midLabel: 'Coal Creek', toLabel: 'Nederland' },
  corridor_us40: { corridorId: 'US-40', label: 'US-40 Berthoud', fromLabel: 'Empire', midLabel: 'Berthoud Pass', toLabel: 'Winter Park' },
};

export function resolveRouteDisplayMeta(routeKey, liveRoutes = null, resort = null) {
  if (!routeKey) return null;
  if (routeKey in ROUTE_DISPLAY_META) return ROUTE_DISPLAY_META[routeKey];
  if (routeKey === 'g_us6_golden') return null;
  const lr = liveRoutes && typeof liveRoutes === 'object' ? liveRoutes[routeKey] : null;
  if (!lr || typeof lr !== 'object') return null;
  const corridorId = String(lr.corridor_id || resort?.corridorId || '').trim().toUpperCase();
  const label = String(lr.label || corridorId || routeKey).trim();
  if (!corridorId && !label) return null;
  const fromLabel = String(lr.from_label || '').trim() || label;
  const toLabel = String(lr.to_label || resort?.short || '').trim() || label;
  const midLabel = lr.mid_label != null ? String(lr.mid_label).trim() : '';
  return {
    corridorId: corridorId || label,
    label,
    fromLabel,
    midLabel,
    toLabel,
  };
}

const PUBLIC_SOURCE_LABELS = {
  live_cam_cv: 'Cam CV',
  still_cam_cv: 'Pass Cam',
  transit_probe: 'Transit',
  plow_probe: 'Plow',
  cdot_radar: 'Radar',
  inferred: 'Inferred',
};

function resolveCorridorDir(corridorId, dir, liveDir = null, opts = {}) {
  const goingUp = isToMountain(dir);
  const meta = getRegionCorridorMeta(corridorId, opts?.region || null, opts?.catchmentId || null);
  const rawCompass = opts?.compass || liveDir?.compass || (goingUp ? meta.to_mountain : meta.from_mountain);
  const compass = String(rawCompass || (goingUp ? 'WB' : 'EB')).toUpperCase();
  let mpDescending;
  if (typeof opts?.mpDescending === 'boolean') {
    mpDescending = opts.mpDescending;
  } else if (typeof liveDir?.mp_descending === 'boolean') {
    mpDescending = liveDir.mp_descending;
  } else {
    const baseToDesc =
      typeof opts?.toMountainMpDescending === 'boolean'
        ? opts.toMountainMpDescending
        : typeof liveDir?.to_mountain_mp_descending === 'boolean'
          ? liveDir.to_mountain_mp_descending
          : meta.to_mountain_mp_descending;
    mpDescending = goingUp ? baseToDesc : !baseToDesc;
    if (opts?.compass && meta.from_mountain !== meta.to_mountain) {
      if (goingUp && compass === meta.from_mountain) mpDescending = !baseToDesc;
      else if (!goingUp && compass === meta.to_mountain) mpDescending = baseToDesc;
    }
  }
  return {
    goingUp,
    mpDescending,
    compass,
    dirLabel: COMPASS_LABELS[compass] || (goingUp ? 'Westbound' : 'Eastbound'),
    landmarks: meta.landmarks,
  };
}

function pickMidLandmark(minMp, maxMp, mpDescending, landmarks = null, corridorId = null, region = null) {
  const span = maxMp - minMp;
  const list = Array.isArray(landmarks)
    ? landmarks
    : getRegionCorridorMeta(corridorId || getRegionPrimaryCorridor(region), region).landmarks;
  if (!Number.isFinite(span) || span < 12 || list.length === 0) return { midLabel: '', midPct: null };
  let best = null;
  let bestDist = Infinity;
  for (const lm of list) {
    if (!lm.preferred_mid) continue;
    const pct = mpDescending ? ((maxMp - lm.mp) / span) * 100 : ((lm.mp - minMp) / span) * 100;
    if (pct < 32 || pct > 56) continue;
    const d = Math.abs(pct - 44);
    if (d < bestDist) {
      bestDist = d;
      best = { midLabel: lm.name, midPct: Number(pct.toFixed(1)) };
    }
  }
  return best || { midLabel: '', midPct: null };
}

function nearestLandmark(mp, landmarks = null, corridorId = null, region = null) {
  const list = Array.isArray(landmarks)
    ? landmarks
    : getRegionCorridorMeta(corridorId || getRegionPrimaryCorridor(region), region).landmarks;
  if (list.length === 0) return `MP ${Math.round(mp)}`;
  let best = list[0];
  let bestD = Infinity;
  for (const lm of list) {
    const d = Math.abs(lm.mp - mp);
    if (d < bestD) {
      bestD = d;
      best = lm;
    }
  }
  return best.name;
}

function nameCorridorStretch(corridorId, mpLo, mpHi, mpDescending, landmarks = null, region = null) {
  const list = Array.isArray(landmarks) ? landmarks : getRegionCorridorMeta(corridorId, region).landmarks;
  if (list.length === 0) {
    return `${corridorId} MP ${Math.round(mpLo)}-${Math.round(mpHi)}`;
  }
  const mid = (mpLo + mpHi) / 2;
  if (mpHi - mpLo <= 4) {
    return nearestLandmark(mid, list);
  }
  const startName = nearestLandmark(mpDescending ? mpHi : mpLo, list);
  const endName = nearestLandmark(mpDescending ? mpLo : mpHi, list);
  return startName === endName ? startName : `${startName} → ${endName}`;
}

function normalizeStatus(st) {
  const s = String(st || '').toUpperCase();
  if (s === 'CLOSED') return 'CLOSED';
  if (s === 'STOPPED') return 'STOPPED';
  if (s === 'SLOW' || s === 'CONGESTED') return 'SLOW';
  if (s === 'FLOWING' || s === 'OPEN') return 'FLOWING';
  if (s === 'UNMEASURED') return 'UNMEASURED';
  return 'NO_DATA';
}

export function segToneClass(status) {
  if (status === 'CLOSED' || status === 'STOPPED') return 'stop';
  if (status === 'SLOW') return 'slow';
  if (status === 'FLOWING') return 'flow';
  return 'muted';
}

function formatRouteSpeedText(status, meanMph, minMph) {
  if (status === 'CLOSED') return 'Closed';
  if (status === 'STOPPED') return 'Standstill';
  if (status === 'UNMEASURED' || status === 'NO_DATA') return 'No live speed';
  const meanOk = Number.isFinite(meanMph);
  const minOk = Number.isFinite(minMph);
  if (status === 'SLOW') {
    if (minOk && meanOk && meanMph - minMph >= 5) return formatSpeedRange(minMph, meanMph);
    return meanOk ? `${formatSpeed(meanMph)} slow` : 'Slow';
  }
  return meanOk ? `${formatSpeed(meanMph)} flowing` : 'Flowing';
}

export function resolveExplicitRouteKey(activePt) {
  if (!activePt) return null;
  const rawGw = String(activePt.targetGateway || activePt.gateway || '');
  const gw = rawGw.includes(':') ? rawGw.split(':')[0] : rawGw;
  if (gw === 'g_us40_berthoud') return 'corridor_us40';
  if (gw) return gw;
  const route = String(activePt.route || '');
  const short = String(activePt.routeShort || '');
  if (route === 'US-6 Clear Creek' || short === 'US-6') return 'g_us6_golden';
  if (route === 'I-70 Floyd Hill' || short === 'I-70') return 'g_i70_morrison';
  if (route === 'US-285 Hoosier' || short === 'US-285') return 'g_us285_morrison';
  if (route === 'US-24 Ute Pass' || short === 'US-24') return 'g_us24_cos';
  if (route === 'CO-119 Boulder Cyn' || short === 'CO-119') return 'g_co119_boulder';
  if (route === 'CO-72 Coal Creek' || short === 'CO-72') return 'g_co72_arvada';
  if (route === 'US-40 Berthoud' || short === 'US-40') return 'corridor_us40';
  return null;
}

function resolveRouteKey(activePt, resort, region = null) {
  const explicit = resolveExplicitRouteKey(activePt);
  if (explicit) return explicit;
  if (resort?.corridorId === 'CO-119') return 'g_co119_boulder';
  if (resort?.corridorId === 'US-40') return 'corridor_us40';
  const cid = resort?.corridorId || getRegionPrimaryCorridor(region) || 'I-70';
  return cid === 'I-70' ? 'g_i70_morrison' : `corridor_${String(cid).toLowerCase().replace(/[^a-z0-9]+/g, '')}`;
}

function formatFreshAge(freshnessS) {
  if (!Number.isFinite(freshnessS)) return 'Live';
  if (freshnessS < 60) return 'Just now';
  return `${Math.round(freshnessS / 60)}m ago`;
}

function formatLiveSourceFreshLabel(liveRoute, fallbackFreshnessS) {
  const freshTxt = formatFreshAge(liveRoute?.freshness_s ?? fallbackFreshnessS);
  const tiers = Array.isArray(liveRoute?.source_tiers) && liveRoute.source_tiers.length > 0
    ? liveRoute.source_tiers
    : (liveRoute?.source && liveRoute.source !== 'unmeasured' && liveRoute.source !== 'cdot_radar'
      ? String(liveRoute.source).split('+')
      : []);
  const labels = tiers.map((t) => PUBLIC_SOURCE_LABELS[t]).filter(Boolean);
  return labels.length > 0 ? `${labels.join(' + ')} · ${freshTxt}` : freshTxt;
}

function minFreshnessS(...vals) {
  const valid = vals.filter((v) => Number.isFinite(v));
  return valid.length > 0 ? Math.min(...valid) : null;
}

export function corridorClipBounds(resort, maxMpOverride = null, region = null) {
  const isI70 = (resort?.corridorId || getRegionPrimaryCorridor(region) || 'I-70') === 'I-70';
  return {
    isI70,
    clipLo: isI70 ? (I70_WEST_EXIT_MP[resort?.slug] ?? 205) : -Infinity,
    clipHi: isI70 ? (maxMpOverride ?? I70_EAST_GATEWAY_MP) : Infinity,
  };
}

export function clipInterval(a, b, clipLo, clipHi) {
  const rawLo = Math.min(Number(a), Number(b));
  const rawHi = Math.max(Number(a), Number(b));
  if (!Number.isFinite(rawLo) || !Number.isFinite(rawHi)) return null;
  if (rawHi < clipLo || rawLo > clipHi) return null;
  return [Math.max(clipLo, rawLo), Math.min(clipHi, rawHi)];
}

function mergeIntervals(items) {
  if (items.length <= 1) return items;
  const sorted = items.slice().sort((a, b) => a.mpLo - b.mpLo);
  const merged = [{ ...sorted[0] }];
  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i];
    const prev = merged[merged.length - 1];
    if (cur.mpLo <= prev.mpHi + 0.05) {
      prev.mpHi = Math.max(prev.mpHi, cur.mpHi);
      if (cur.status === 'CLOSED') prev.status = 'CLOSED';
    } else {
      merged.push({ ...cur });
    }
  }
  return merged;
}

export function formatRoadCondition(raw) {
  const txt = typeof raw === 'string' ? raw : (raw?.label || raw?.condition || raw?.status || '');
  const clean = String(txt || '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean || /^(dry|clear|bare|normal|unknown|none|n\/a)$/i.test(clean)) return null;
  const label = clean.charAt(0).toUpperCase() + clean.slice(1).toLowerCase();
  const tone = /icy|ice|snow|slush|packed|slick|impassable/i.test(clean) ? 'warn' : 'neutral';
  return { text: label, tone };
}

export function resolveRouteRoadCondition(vm, explicitKey, isStandaloneAlt) {
  const routeMeta = isStandaloneAlt ? resolveRouteDisplayMeta(explicitKey, vm.liveRoutes, vm.resort) : null;
  if (isStandaloneAlt && routeMeta) {
    const direct = vm.liveRoutes?.[explicitKey]?.road_condition;
    if (direct) return direct;
    if (vm.resort?.corridorId === routeMeta.corridorId) {
      return vm.liveCorridor?.road_condition || null;
    }
    return null;
  }
  if (explicitKey === 'g_us6_golden') {
    return vm.liveRoutes?.g_us6_golden?.road_condition || vm.liveCorridor?.road_condition || null;
  }
  return vm.liveCorridor?.road_condition || null;
}

function buildRadarCorridorSlice(liveDir, resort, dir, maxMpOverride = null, opts = {}) {
  if (!liveDir) return null;
  const region = opts?.region || null;
  const corridorId = resort?.corridorId || getRegionPrimaryCorridor(region) || 'I-70';
  const dirInfo = resolveCorridorDir(corridorId, dir, liveDir, opts);
  const cov = Number(liveDir.coverage_pct ?? 0);
  const hasClosure = Boolean(liveDir.has_closure);

  if (cov <= 0 && !hasClosure && !(liveDir.blocked_stretches || []).length) {
    return null;
  }

  const { isI70, clipLo, clipHi } = corridorClipBounds(resort, maxMpOverride, region);

  const raw = [];
  for (const s of liveDir.worst_stretches || []) {
    if (s.provenance === 'NO_DATA') continue;
    const clipped = clipInterval(s.mp_from, s.mp_to, clipLo, clipHi);
    if (!clipped || clipped[1] - clipped[0] < 0.3) continue;
    raw.push({
      mpLo: clipped[0],
      mpHi: clipped[1],
      status: normalizeStatus(s.status),
      meanMph: Number.isFinite(s.mean_speed_mph) ? Math.round(s.mean_speed_mph) : null,
      minMph: Number.isFinite(s.min_speed_mph) ? Math.round(s.min_speed_mph) : null,
    });
  }

  const rawBlocked = [];
  for (const b of liveDir.blocked_stretches || []) {
    const clipped = clipInterval(b.mp_from, b.mp_to, clipLo, clipHi);
    if (!clipped || clipped[1] - clipped[0] < 0.3) continue;
    rawBlocked.push({
      mpLo: clipped[0],
      mpHi: clipped[1],
      status: hasClosure ? 'CLOSED' : 'STOPPED',
      meanMph: 0,
      minMph: 0,
    });
  }
  const blocked = mergeIntervals(rawBlocked);

  let pieces = raw;
  for (const blk of blocked) {
    const next = [];
    for (const p of pieces) {
      if (p.mpHi <= blk.mpLo || p.mpLo >= blk.mpHi) {
        next.push(p);
      } else {
        if (p.mpLo < blk.mpLo - 0.2) next.push({ ...p, mpHi: blk.mpLo });
        if (p.mpHi > blk.mpHi + 0.2) next.push({ ...p, mpLo: blk.mpHi });
      }
    }
    pieces = next;
  }

  const all = [...pieces, ...blocked].filter((s) => s.status !== 'NO_DATA');
  if (all.length === 0) return null;

  all.sort((a, b) => (dirInfo.mpDescending ? b.mpHi - a.mpHi : a.mpLo - b.mpLo));

  const ribbon = all.map((s) => ({
    ...s,
    lenMi: Math.max(0.1, s.mpHi - s.mpLo),
  }));

  const bad = all.filter((s) => s.status === 'CLOSED' || s.status === 'STOPPED');
  const slow = all.filter((s) => s.status === 'SLOW').sort((a, b) => (b.mpHi - b.mpLo) - (a.mpHi - a.mpLo));
  const flow = all.filter((s) => s.status === 'FLOWING').sort((a, b) => (b.mpHi - b.mpLo) - (a.mpHi - a.mpLo));

  const picked = [];
  if (bad.length > 0) picked.push(bad[0]);
  if (slow.length > 0) picked.push(slow[0]);
  if (slow.length > 1 && picked.length < 2) picked.push(slow[1]);
  if (flow.length > 0 && picked.length < 3) picked.push(flow[0]);

  const highlights = picked.map((s) => ({
    label: nameCorridorStretch(corridorId, s.mpLo, s.mpHi, dirInfo.mpDescending, dirInfo.landmarks, region),
    mpRange: `MP ${Math.round(s.mpLo)}-${Math.round(s.mpHi)}`,
    status: s.status,
    speedText: formatRouteSpeedText(s.status, s.meanMph, s.minMph),
  }));

  const minMp = Math.min(...all.map((s) => s.mpLo));
  const maxMp = Math.max(...all.map((s) => s.mpHi));
  return { isI70, corridorId, minMp, maxMp, ribbon, highlights, dirInfo };
}

export function buildTractionOverlays(incidents, { minMp, maxMp, offsetPct = 0, spanPct = 100 }, dir = 'wb', mpDescendingOverride = null) {
  if (!Array.isArray(incidents) || incidents.length === 0) return { overlays: [], label: null };
  const totalMp = maxMp - minMp;
  if (!Number.isFinite(totalMp) || totalMp <= 0) return { overlays: [], label: null };
  const mpDescending = typeof mpDescendingOverride === 'boolean' ? mpDescendingOverride : isToMountain(dir);

  const rawRanges = [];
  const rawPoints = [];
  let maxChainRank = 0;
  for (const inc of incidents) {
    const t = String(inc?.type || '');
    const rMatch = t.match(/\bR-?([123])\b/i);
    if (!/traction law|chain\s+control/i.test(t) && !rMatch) continue;
    if (rMatch) maxChainRank = Math.max(maxChainRank, Number(rMatch[1]));
    const mp = Number(inc.mp);
    if (!Number.isFinite(mp)) continue;
    const endMp = inc.end_mp !== null && inc.end_mp !== undefined ? Number(inc.end_mp) : NaN;
    if (Number.isFinite(endMp) && Math.abs(endMp - mp) >= 0.5) {
      const clipped = clipInterval(mp, endMp, minMp, maxMp);
      if (clipped && clipped[1] - clipped[0] >= 0.5) {
        rawRanges.push({ mpLo: clipped[0], mpHi: clipped[1] });
      }
    } else if (mp >= minMp - 0.5 && mp <= maxMp + 0.5) {
      rawPoints.push(Math.max(minMp, Math.min(maxMp, mp)));
    }
  }

  const merged = mergeIntervals(rawRanges);
  const overlays = [];
  const mpToPct = (mp) => {
    const frac = mpDescending ? (maxMp - mp) / totalMp : (mp - minMp) / totalMp;
    return offsetPct + Math.max(0, Math.min(1, frac)) * spanPct;
  };

  for (const r of merged) {
    const a = mpToPct(r.mpLo);
    const b = mpToPct(r.mpHi);
    const leftPct = Number(Math.min(a, b).toFixed(2));
    const widthPct = Number(Math.max(3, Math.abs(b - a)).toFixed(2));
    overlays.push({
      leftPct,
      widthPct: Math.min(widthPct, Number((100 - leftPct).toFixed(2))),
      mpLo: Math.round(r.mpLo),
      mpHi: Math.round(r.mpHi),
      isPoint: false,
    });
  }

  if (overlays.length === 0 && rawPoints.length > 0) {
    const mp = rawPoints[0];
    const center = mpToPct(mp);
    const widthPct = Math.min(8, spanPct);
    const leftPct = Number(Math.max(offsetPct, Math.min(offsetPct + spanPct - widthPct, center - widthPct / 2)).toFixed(2));
    overlays.push({
      leftPct,
      widthPct: Number(widthPct.toFixed(2)),
      mpLo: Math.round(mp),
      mpHi: Math.round(mp),
      isPoint: true,
    });
  }

  if (overlays.length === 0) return { overlays: [], label: null };
  const primary = overlays.reduce((best, cur) => (cur.widthPct > best.widthPct ? cur : best), overlays[0]);
  const loc = primary.isPoint || primary.mpHi <= primary.mpLo
    ? `near MP ${primary.mpLo}`
    : `MP ${primary.mpLo}-${primary.mpHi}`;
  const prefix =
    maxChainRank === 3
      ? 'R-3 chains required'
      : maxChainRank === 2
        ? 'R-2 chain control'
        : maxChainRank === 1
          ? 'R-1 chain control'
          : 'AWD / winter tires';
  return { overlays, label: `${prefix} · ${loc}` };
}

function synthesizeUnmeasuredMessage(liveRoute, resort, activePt, fallbackLiveDir) {
  const parts = [(liveRoute?.incidents || []).length > 0 ? 'Open · incident active' : 'Open (no closures)'];
  const cond = formatRoadCondition(liveRoute?.road_condition || fallbackLiveDir?.road_condition);
  if (cond) parts.push(cond.text);
  const trunk = getRegionPrimaryCorridor() || 'I-70';
  parts.push(
    /spillover/i.test(activePt?.note || '')
      ? `${trunk} spillover factored in`
      : /historical_counts/.test(resort?.trafficModel || '')
        ? 'est. from traffic counts & weather'
        : 'baseline time + live weather/closures',
  );
  return parts.join(' · ');
}

function filterDisplayStations(stations) {
  return Array.isArray(stations) ? stations.filter((s) => !s?.outlier) : [];
}

function inferStillConditionStatus(stillConds) {
  let worst = 'UNMEASURED';
  for (const sc of stillConds) {
    const reasons = Array.isArray(sc?.reasons) ? sc.reasons : [];
    if (reasons.includes('stopped_queue')) return 'STOPPED';
    if (reasons.includes('dense_queue') || reasons.includes('snow_packed')) worst = 'SLOW';
  }
  return worst;
}

function formatStillConditionText(sc) {
  const reasons = Array.isArray(sc?.reasons) ? sc.reasons : [];
  if (reasons.includes('stopped_queue')) return 'Stopped queue visible';
  if (reasons.includes('dense_queue')) return 'Dense slow traffic';
  if (reasons.includes('snow_packed')) return 'Snow-packed road';
  return 'Pass camera advisory';
}

function buildStandaloneRouteSegments(liveRoute, routeKey, resort, dir, fallbackLiveDir, activePt, resolvedMeta = null, opts = {}) {
  const meta = resolvedMeta || resolveRouteDisplayMeta(routeKey, liveRoute ? { [routeKey]: liveRoute } : null, resort);
  if (!meta) return null;
  const goingUp = isToMountain(dir);
  const { dirLabel: standaloneDirLabel } = resolveCorridorDir(meta.corridorId, dir, liveRoute, opts);

  if (liveRoute && (liveRoute.measured || liveRoute.has_closure)) {
    const routeLabel = liveRoute.label || meta.label;
    const fromLbl = liveRoute.from_label || meta.fromLabel;
    const toLbl = liveRoute.to_label || meta.toLabel;
    const midLbl = liveRoute.mid_label ?? meta.midLabel;
    const stations = filterDisplayStations(liveRoute.stations);
    const routeStatus = liveRoute.has_closure ? 'CLOSED' : normalizeStatus(liveRoute.status);
    const tiers = Array.isArray(liveRoute.source_tiers) ? liveRoute.source_tiers : [];
    const isPlowOnlyTiers = (
      tiers.includes('plow_probe')
      && tiers.every((t) => t === 'plow_probe' || t === 'still_cam_cv' || t === 'inferred')
    );
    const hasBadStation = stations.some((s) => {
      const st = normalizeStatus(s.status);
      return st === 'CLOSED' || st === 'STOPPED';
    });
    const plowOnlyInferred = (
      routeStatus !== 'CLOSED'
      && !hasBadStation
      && isPlowOnlyTiers
      && Number.isFinite(liveRoute.inferred_mph)
    );
    const inferredStateWord = routeStatus === 'STOPPED' ? 'standstill' : (routeStatus === 'SLOW' ? 'slow' : 'flowing');

    let ribbon;
    if (stations.length > 0) {
      const segLen = Number((10 / stations.length).toFixed(2));
      const anyStationClosed = stations.some((s) => normalizeStatus(s.status) === 'CLOSED');
      const alignAllSlow = routeStatus === 'SLOW' && !hasBadStation && stations.every((s) => normalizeStatus(s.status) === 'FLOWING');
      ribbon = stations.map((s) => ({
        status: liveRoute.has_closure && !anyStationClosed
          ? 'CLOSED'
          : (plowOnlyInferred || alignAllSlow ? routeStatus : normalizeStatus(s.status)),
        lenMi: segLen,
        label: s.label,
        mp: s.mp,
        meanMph: plowOnlyInferred ? Math.round(liveRoute.inferred_mph) : (Number.isFinite(s.mph) ? Math.round(s.mph) : null),
        minMph: plowOnlyInferred ? Math.round(liveRoute.inferred_mph) : (Number.isFinite(s.mph) ? Math.round(s.mph) : null),
      }));
    } else {
      ribbon = [{
        status: routeStatus,
        lenMi: 10,
        label: routeLabel,
        meanMph: Number.isFinite(liveRoute.mean_mph) ? Math.round(liveRoute.mean_mph) : null,
        minMph: Number.isFinite(liveRoute.min_mph) ? Math.round(liveRoute.min_mph) : null,
      }];
    }

    const highlights = [];
    const bad = stations.filter((s) => {
      const st = normalizeStatus(s.status);
      return st === 'CLOSED' || st === 'STOPPED';
    });
    const slow = stations
      .filter((s) => normalizeStatus(s.status) === 'SLOW')
      .sort((a, b) => (a.mph ?? 99) - (b.mph ?? 99));
    const flow = stations.filter((s) => normalizeStatus(s.status) === 'FLOWING');

    if (plowOnlyInferred) {
      highlights.push({
        label: routeLabel,
        mpRange: goingUp ? `${fromLbl} → ${toLbl}` : `${toLbl} → ${fromLbl}`,
        status: routeStatus,
        speedText: `~${formatSpeed(liveRoute.inferred_mph)} est. ${inferredStateWord}`,
      });
    } else if (bad.length > 0 || slow.length > 0) {
      if (bad.length > 0) {
        const s = bad[0];
        const st = normalizeStatus(s.status);
        highlights.push({
          label: s.label,
          mpRange: Number.isFinite(s.mp) ? `MP ${Math.round(s.mp)}` : '',
          status: st,
          speedText: formatRouteSpeedText(st, s.mph, s.mph),
        });
      }
      if (slow.length > 0) {
        const s = slow[0];
        highlights.push({
          label: s.label,
          mpRange: Number.isFinite(s.mp) ? `MP ${Math.round(s.mp)}` : '',
          status: 'SLOW',
          speedText: formatRouteSpeedText('SLOW', s.mph, s.mph),
        });
      }
      if (slow.length > 1 && highlights.length < 2) {
        const s = slow[1];
        highlights.push({
          label: s.label,
          mpRange: Number.isFinite(s.mp) ? `MP ${Math.round(s.mp)}` : '',
          status: 'SLOW',
          speedText: formatRouteSpeedText('SLOW', s.mph, s.mph),
        });
      }
      if (flow.length > 0 && highlights.length < 3) {
        const avgFlow = Math.round(flow.reduce((acc, s) => acc + (Number(s.mph) || 0), 0) / flow.length);
        highlights.push({
          label: flow.length === 1 ? flow[0].label : `Other ${meta.corridorId} stretches`,
          mpRange: flow.length === 1 && Number.isFinite(flow[0].mp) ? `MP ${Math.round(flow[0].mp)}` : '',
          status: 'FLOWING',
          speedText: formatRouteSpeedText('FLOWING', avgFlow, avgFlow),
        });
      }
    } else {
      const inferredSlowFallback = (
        routeStatus === 'SLOW'
        && tiers.includes('inferred')
        && Number.isFinite(liveRoute.inferred_mph)
      );
      highlights.push({
        label: routeLabel,
        mpRange: goingUp ? `${fromLbl} → ${toLbl}` : `${toLbl} → ${fromLbl}`,
        status: routeStatus,
        speedText: inferredSlowFallback
          ? `~${formatSpeed(liveRoute.inferred_mph)} est. slow`
          : formatRouteSpeedText(routeStatus, liveRoute.mean_mph, liveRoute.min_mph),
      });
    }

    const destName = resort?.short || toLbl;
    return {
      unmeasured: false,
      corridorId: meta.corridorId,
      routeKey,
      title: goingUp ? `Live ${routeLabel} to ${destName}` : `Live ${routeLabel} from ${destName}`,
      dirLabel: standaloneDirLabel,
      freshLabel: formatLiveSourceFreshLabel(liveRoute, fallbackLiveDir?.freshness_s),
      leftLabel: goingUp ? fromLbl : toLbl,
      midLabel: midLbl,
      rightLabel: goingUp ? toLbl : fromLbl,
      ribbon,
      highlights,
      tractionOverlays: [],
      tractionLabel: null,
    };
  }

  const stillConds = Array.isArray(liveRoute?.still_conditions) ? liveRoute.still_conditions : [];
  if (liveRoute && (stillConds.length > 0 || Number.isFinite(liveRoute.inferred_mph))) {
    const routeLabel = liveRoute.label || meta.label;
    const fromLbl = liveRoute.from_label || meta.fromLabel;
    const toLbl = liveRoute.to_label || meta.toLabel;
    const midLbl = liveRoute.mid_label ?? meta.midLabel;
    const rawSt = normalizeStatus(liveRoute.status);
    const routeStatus = rawSt !== 'NO_DATA'
      ? rawSt
      : (stillConds.length > 0
        ? inferStillConditionStatus(stillConds)
        : (Number.isFinite(liveRoute.inferred_mph) ? 'FLOWING' : 'UNMEASURED'));
    const estMph = Number.isFinite(liveRoute.inferred_mph) ? Math.round(liveRoute.inferred_mph) : null;
    const highlights = [];
    if (stillConds.length > 0) {
      const sc = stillConds[0];
      highlights.push({
        label: sc.label || routeLabel,
        mpRange: Number.isFinite(sc.mp) ? `MP ${Math.round(sc.mp)}` : '',
        status: routeStatus,
        speedText: formatStillConditionText(sc),
      });
    } else {
      const stateWord = routeStatus === 'STOPPED' ? 'standstill' : (routeStatus === 'SLOW' ? 'slow' : 'flowing');
      highlights.push({
        label: routeLabel,
        mpRange: goingUp ? `${fromLbl} → ${toLbl}` : `${toLbl} → ${fromLbl}`,
        status: routeStatus,
        speedText: estMph !== null ? `~${formatSpeed(estMph)} est. ${stateWord}` : formatRouteSpeedText(routeStatus, null, null),
      });
    }
    const destName = resort?.short || toLbl;
    return {
      unmeasured: false,
      corridorId: meta.corridorId,
      routeKey,
      title: goingUp ? `Live ${routeLabel} to ${destName}` : `Live ${routeLabel} from ${destName}`,
      dirLabel: standaloneDirLabel,
      freshLabel: formatLiveSourceFreshLabel(liveRoute, fallbackLiveDir?.freshness_s),
      leftLabel: goingUp ? fromLbl : toLbl,
      midLabel: midLbl,
      rightLabel: goingUp ? toLbl : fromLbl,
      ribbon: [{ status: routeStatus, lenMi: 10, label: routeLabel, meanMph: estMph, minMph: estMph }],
      highlights,
      tractionOverlays: [],
      tractionLabel: null,
    };
  }

  if (fallbackLiveDir && resort?.corridorId === meta.corridorId) {
    const slice = buildRadarCorridorSlice(fallbackLiveDir, resort, dir, null, opts);
    if (slice) {
      const { mpDescending, dirLabel, landmarks } = slice.dirInfo;
      const hasLandmarks = landmarks.length > 0;
      const highEnd = hasLandmarks ? `${nearestLandmark(slice.maxMp, landmarks)} (MP ${Math.round(slice.maxMp)})` : `MP ${Math.round(slice.maxMp)}`;
      const lowEnd = hasLandmarks ? `${nearestLandmark(slice.minMp, landmarks)} (MP ${Math.round(slice.minMp)})` : `MP ${Math.round(slice.minMp)}`;
      const { midLabel, midPct } = hasLandmarks
        ? pickMidLandmark(slice.minMp, slice.maxMp, mpDescending, landmarks)
        : { midLabel: '', midPct: null };
      const traction = buildTractionOverlays(
        fallbackLiveDir.incidents || [],
        { minMp: slice.minMp, maxMp: slice.maxMp },
        dir,
        mpDescending,
      );
      return {
        unmeasured: false,
        corridorId: meta.corridorId,
        routeKey,
        dirLabel,
        freshLabel: formatFreshAge(fallbackLiveDir.freshness_s),
        leftLabel: mpDescending ? highEnd : lowEnd,
        midLabel,
        midPct,
        rightLabel: mpDescending ? lowEnd : highEnd,
        ribbon: slice.ribbon,
        highlights: slice.highlights,
        tractionOverlays: traction.overlays,
        tractionLabel: traction.label,
      };
    }
  }

  return {
    unmeasured: true,
    corridorId: meta.corridorId,
    routeKey,
    title: `Live ${meta.label}`,
    freshLabel: formatFreshAge(liveRoute?.freshness_s ?? fallbackLiveDir?.freshness_s),
    message: synthesizeUnmeasuredMessage(liveRoute, resort, activePt, fallbackLiveDir),
    ribbon: [],
    highlights: [],
    tractionOverlays: [],
    tractionLabel: null,
  };
}

function buildI70FallbackSlice(liveDir, resort, dir, maxMp) {
  if (Number(liveDir?.coverage_pct ?? 0) <= 0) return null;
  const { isI70, clipLo, clipHi } = corridorClipBounds(resort, maxMp);
  const rawStatus = normalizeStatus(liveDir.status);
  if (rawStatus === 'NO_DATA') return null;
  const meanMph = Number.isFinite(liveDir.mean_mph) ? Math.round(liveDir.mean_mph) : null;
  const status = rawStatus === 'SLOW' && meanMph !== null && meanMph >= 50 ? 'FLOWING' : rawStatus;
  const lenMi = Math.max(1, clipHi - clipLo);
  const { mpDescending, landmarks } = resolveCorridorDir('I-70', dir, liveDir);
  return {
    isI70, corridorId: 'I-70', minMp: clipLo, maxMp: clipHi,
    ribbon: [{ mpLo: clipLo, mpHi: clipHi, status, meanMph, minMph: meanMph, lenMi }],
    highlights: [{
      label: nameCorridorStretch('I-70', clipLo, clipHi, mpDescending, landmarks),
      mpRange: `MP ${Math.round(clipLo)}-${Math.round(clipHi)}`,
      status, speedText: formatRouteSpeedText(status, meanMph, meanMph),
    }],
  };
}

function buildUs6PlusI70Segments(liveDir, resort, dir, liveUs6, activePt) {
  const goingUp = isToMountain(dir);
  const destName = resort?.short || 'Resort';
  const dirTitle = goingUp ? `Live US-6 → I-70 to ${destName}` : `Live I-70 → US-6 from ${destName}`;
  const us6Measured = Boolean(liveUs6 && (liveUs6.measured || liveUs6.has_closure));
  const us6MpRange = goingUp ? 'Golden → Exit 244' : 'Exit 244 → Golden';
  let us6Ribbon;
  let us6Highlight;
  if (us6Measured) {
    const us6Status = liveUs6.has_closure ? 'CLOSED' : normalizeStatus(liveUs6.status);
    const stations = filterDisplayStations(liveUs6.stations);
    const perLen = stations.length > 0 ? Number((US6_CLEAR_CREEK_LEN_MI / stations.length).toFixed(2)) : US6_CLEAR_CREEK_LEN_MI;
    const anyClosed = stations.some((s) => normalizeStatus(s.status) === 'CLOSED');
    us6Ribbon = stations.length > 0
      ? stations.map((s) => ({ status: liveUs6.has_closure && !anyClosed ? 'CLOSED' : normalizeStatus(s.status), lenMi: perLen, isUs6: true, label: s.label, mp: s.mp }))
      : [{ status: us6Status, lenMi: US6_CLEAR_CREEK_LEN_MI, isUs6: true }];
    us6Highlight = { label: 'US-6 Clear Creek', mpRange: us6MpRange, status: us6Status, speedText: formatRouteSpeedText(us6Status, liveUs6.mean_mph, liveUs6.min_mph) };
  } else {
    const us6Cond = formatRoadCondition(liveUs6?.road_condition);
    const us6SpeedText = /spillover/i.test(activePt?.note || '')
      ? 'Open · I-70 spillover'
      : (liveUs6?.incidents || []).length > 0 ? 'Open · incident active' : us6Cond ? `Open · ${us6Cond.text}` : 'Open · modeled';
    us6Ribbon = [{ status: 'UNMEASURED', lenMi: US6_CLEAR_CREEK_LEN_MI, isUs6: true }];
    us6Highlight = { label: 'US-6 Clear Creek', mpRange: us6MpRange, status: 'UNMEASURED', speedText: us6SpeedText };
  }

  const i70Slice = buildRadarCorridorSlice(liveDir, resort, dir, I70_US6_JUNCTION_MP) || buildI70FallbackSlice(liveDir, resort, dir, I70_US6_JUNCTION_MP);
  if (!i70Slice && !us6Measured) {
    return {
      unmeasured: true, corridorId: 'US-6', routeKey: 'g_us6_golden', title: dirTitle,
      freshLabel: formatFreshAge(liveDir?.freshness_s),
      message: synthesizeUnmeasuredMessage(liveUs6, resort, activePt, liveDir), ribbon: [], highlights: [],
      tractionOverlays: [], tractionLabel: null,
    };
  }
  const i70Ribbon = i70Slice ? i70Slice.ribbon : [];
  const i70Highlights = i70Slice ? i70Slice.highlights.slice(0, 2) : [];
  const i70Landmarks = getRegionCorridorMeta('I-70').landmarks;
  const westEnd = i70Slice ? `${nearestLandmark(i70Slice.minMp, i70Landmarks)} (MP ${Math.round(i70Slice.minMp)})` : 'US-6 Jct (MP 244)';
  const eastEnd = 'Golden (US-6)';
  let traction = { overlays: [], label: null };
  let midPct = null;
  if (i70Slice && i70Slice.maxMp > i70Slice.minMp) {
    const i70Len = i70Slice.maxMp - i70Slice.minMp;
    const totalLen = US6_CLEAR_CREEK_LEN_MI + i70Len;
    const spanPct = (i70Len / totalLen) * 100;
    const offsetPct = goingUp ? (US6_CLEAR_CREEK_LEN_MI / totalLen) * 100 : 0;
    midPct = Number((goingUp ? (US6_CLEAR_CREEK_LEN_MI / totalLen) * 100 : (i70Len / totalLen) * 100).toFixed(1));
    traction = buildTractionOverlays(
      liveDir?.incidents || [],
      { minMp: i70Slice.minMp, maxMp: i70Slice.maxMp, offsetPct, spanPct },
      dir,
      goingUp,
    );
  }
  return {
    unmeasured: false, corridorId: 'US-6', routeKey: 'g_us6_golden', title: dirTitle,
    dirLabel: goingUp ? 'Westbound' : 'Eastbound',
    freshLabel: formatLiveSourceFreshLabel(liveUs6, minFreshnessS(liveDir?.freshness_s, liveUs6?.freshness_s)),
    leftLabel: goingUp ? eastEnd : westEnd, midLabel: i70Slice ? 'US-6 Jct (MP 244)' : '', midPct,
    rightLabel: goingUp ? westEnd : eastEnd,
    ribbon: goingUp ? [...us6Ribbon, ...i70Ribbon] : [...i70Ribbon, ...us6Ribbon],
    highlights: goingUp ? [us6Highlight, ...i70Highlights] : [...i70Highlights, us6Highlight],
    tractionOverlays: traction.overlays,
    tractionLabel: traction.label,
  };
}

/**
 * Slice and order live road stretches strictly along the user's recommended route.
 */
export function buildCorridorSegments(liveDir, resort, dir = 'wb', opts = {}) {
  const { activePt = null, liveRoutes = null, region = null } = opts || {};
  const routeKey = resolveRouteKey(activePt, resort, region);

  const routeMeta = resolveRouteDisplayMeta(routeKey, liveRoutes, resort);
  if (routeMeta) {
    return buildStandaloneRouteSegments(liveRoutes?.[routeKey] || null, routeKey, resort, dir, liveDir, activePt, routeMeta, opts);
  }

  if (resort?.corridorId === 'US-40') {
    return buildStandaloneRouteSegments(liveRoutes?.corridor_us40 || null, 'corridor_us40', resort, dir, liveDir, activePt, null, opts);
  }

  if (routeKey === 'g_us6_golden') {
    return buildUs6PlusI70Segments(liveDir, resort, dir, liveRoutes?.g_us6_golden || null, activePt);
  }

  if (!liveDir) return null;
  const corridorId = resort?.corridorId || getRegionPrimaryCorridor(opts?.region || null) || 'I-70';
  const slice = buildRadarCorridorSlice(liveDir, resort, dir, null, opts);
  if (!slice) {
    const cov = Number(liveDir.coverage_pct ?? 0);
    if (cov <= 0 && !liveDir.has_closure && !(liveDir.blocked_stretches || []).length) {
      return {
        unmeasured: true,
        corridorId,
        routeKey,
        freshLabel: formatFreshAge(liveDir.freshness_s),
        message: synthesizeUnmeasuredMessage(null, resort, activePt, liveDir),
        ribbon: [],
        highlights: [],
        tractionOverlays: [],
        tractionLabel: null,
      };
    }
    return null;
  }

  const { mpDescending, dirLabel, landmarks } = slice.dirInfo;
  const hasLandmarks = landmarks.length > 0;
  const highEnd = hasLandmarks ? `${nearestLandmark(slice.maxMp, landmarks)} (MP ${Math.round(slice.maxMp)})` : `MP ${Math.round(slice.maxMp)}`;
  const lowEnd = hasLandmarks ? `${nearestLandmark(slice.minMp, landmarks)} (MP ${Math.round(slice.minMp)})` : `MP ${Math.round(slice.minMp)}`;
  const { midLabel, midPct } = hasLandmarks
    ? pickMidLandmark(slice.minMp, slice.maxMp, mpDescending, landmarks)
    : { midLabel: '', midPct: null };
  const traction = buildTractionOverlays(
    liveDir.incidents || [],
    { minMp: slice.minMp, maxMp: slice.maxMp },
    dir,
    mpDescending,
  );

  return {
    unmeasured: false,
    corridorId,
    routeKey,
    dirLabel,
    freshLabel: formatFreshAge(liveDir.freshness_s),
    leftLabel: mpDescending ? highEnd : lowEnd,
    midLabel,
    midPct,
    rightLabel: mpDescending ? lowEnd : highEnd,
    ribbon: slice.ribbon,
    highlights: slice.highlights,
    tractionOverlays: traction.overlays,
    tractionLabel: traction.label,
  };
}
