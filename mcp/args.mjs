/**
 * drive.ski - MCP Argument Resolvers, Strict Input Validators & Shared Helpers
 */

import {
  decodeGeohash,
  encodeGeohash,
  isValidGeohash,
  normalizeDirection,
  normalizeResortSlug,
  parseLatLonString,
} from '../js/geohash.js';
import {
  DEFAULT_CO_REGION,
  KNOWN_REGIONS,
  getRegionCorridors,
  getRegionDefaultGeohash,
  getRegionDefaultHubLabel,
  getRegionHubs,
  getRegionResortAliases,
  getRegionShortName,
  getRegionStateNames,
  isInRegionBounds,
  normalizeRegionId,
  resolveDirectionSemantics,
  resolveRegionBaseUrl,
  resolveTripDirection,
} from '../js/core/region.js';
import { searchLocalPlaces } from '../js/places_search.js';

export const VALID_CORRIDORS = [...DEFAULT_CO_REGION.corridors];
export const VALID_PASSES = ['epic', 'ikon', 'independent'];
export const VALID_CONFIDENCE_LEVELS = ['typical', 'conservative'];
export const VALID_DETAIL_MODES = ['summary', 'full'];
export const VALID_SORT_BY = ['duration', 'delay', 'confidence'];

const CORRIDOR_INPUT_RE = /^(I|US|CO|CA|SR|NV|UT|WA|OR|WY|MT)[\s-]?(\d+)$/;

const MCP_RESORT_ALIASES = {
  'breck-ski-resort': 'breck',
  'breckenridge-resort': 'breck',
  'breckenridge-ski-resort': 'breck',
  'breckenridge-ski-area': 'breck',
  'breckenridge-mountain': 'breck',
  'keystone-resort': 'keystone',
  'keystone-ski-resort': 'keystone',
  'keystone-mountain': 'keystone',
  'copper-mountain-resort': 'copper',
  'copper-mountain-ski-resort': 'copper',
  'copper-mtn': 'copper',
  'copper-ski-resort': 'copper',
  'vail-resort': 'vail',
  'vail-mountain': 'vail',
  'vail-ski-resort': 'vail',
  'beaver': 'bc',
  'beav': 'bc',
  'beaver-creek-resort': 'bc',
  'beaver-creek-mountain': 'bc',
  'beaver-creek-ski-resort': 'bc',
  'bc-resort': 'bc',
  'arapahoe': 'abasin',
  'a-basin': 'abasin',
  'a-basin-resort': 'abasin',
  'abasin-resort': 'abasin',
  'arapahoe-basin-ski-area': 'abasin',
  'arapahoe-basin-ski-resort': 'abasin',
  'a-basin-ski-resort': 'abasin',
  'abasin-ski-area': 'abasin',
  'loveland-ski-area': 'loveland',
  'loveland-ski-resort': 'loveland',
  'loveland-pass-ski-area': 'loveland',
  'loveland-basin': 'loveland',
  'winterpark': 'wp',
  'winter-park-resort': 'wp',
  'winter-park-ski-resort': 'wp',
  'mary-jane': 'wp',
  'eldora-mountain': 'eldora',
  'eldora-mountain-resort': 'eldora',
  'eldora-ski-resort': 'eldora',
  'eldora-ski-area': 'eldora',
};

const TRAILING_RESORT_NOUN_RE = /\s+(?:ski\s+resort|ski\s+area|mountain\s+resort|ski\s+mountain|resort|mountain|mtn)$/i;

const MCP_TO_MOUNTAIN_ALIASES = new Set([
  'going-up', 'going_up', 'going up', 'to-resort', 'to_resort', 'morning',
]);

const MCP_FROM_MOUNTAIN_ALIASES = new Set([
  'going-home', 'going_home', 'going home', 'return', 'returning', 'afternoon',
]);

export function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

export function clipText(val, maxLen) {
  if (typeof val !== 'string') return '';
  const clean = val.trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 3)}...`;
}

export function bandBounds(pt) {
  if (!pt) return { lowS: null, highS: null };
  const lowS = Number.isFinite(pt.s2LoS)
    ? Math.round(pt.s2LoS)
    : Number.isFinite(pt.loS)
      ? Math.round(pt.loS)
      : null;
  const highS = Number.isFinite(pt.s2HiS)
    ? Math.round(pt.s2HiS)
    : Number.isFinite(pt.hiS)
      ? Math.round(pt.hiS)
      : null;
  return { lowS, highS };
}

export function canonicalPublicBaseUrl(baseUrl = 'https://drive.ski') {
  try {
    const u = new URL(String(baseUrl || 'https://drive.ski'));
    if (u.protocol === 'https:' && (u.hostname === 'drive.ski' || u.hostname.endsWith('.drive.ski'))) {
      if (u.hostname === 'mcp.drive.ski' || u.hostname === 'www.drive.ski') return 'https://drive.ski';
      return `${u.protocol}//${u.host}`;
    }
  } catch { /* fall through */ }
  return 'https://drive.ski';
}

export function inferHostRegionId(baseUrl = '') {
  try {
    const u = new URL(String(baseUrl || ''));
    if (u.hostname.endsWith('.drive.ski')) {
      const sub = u.hostname.slice(0, -'.drive.ski'.length).toLowerCase();
      if (sub && sub !== 'www' && sub !== 'mcp') return normalizeRegionId(sub);
    }
  } catch { /* ignore */ }
  return null;
}

export function resolveMcpRegion(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new Error('Invalid region: expected a region ID such as co or ca.');
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const norm = normalizeRegionId(trimmed);
  if (!norm) {
    throw new Error('Invalid region: expected a region ID such as co or ca.');
  }
  return norm;
}

export function resolveServerRegion(argv = [], env = {}) {
  let cliRegion = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i] || '');
    if (arg === '--region' && i + 1 < argv.length) {
      cliRegion = String(argv[i + 1] || '').trim();
      i += 1;
    } else if (arg.startsWith('--region=')) {
      cliRegion = arg.slice('--region='.length).trim();
    }
  }
  const regionRaw = cliRegion || (typeof env?.DRIVE_SKI_REGION === 'string' ? env.DRIVE_SKI_REGION.trim() : '');
  return regionRaw ? normalizeRegionId(regionRaw) : null;
}

export function resolveServerBaseUrl(argv = [], env = {}) {
  const explicitUrl = typeof env?.DRIVE_SKI_BASE_URL === 'string' ? env.DRIVE_SKI_BASE_URL.trim() : '';
  if (explicitUrl) return explicitUrl;
  const norm = resolveServerRegion(argv, env);
  if (norm) return resolveRegionBaseUrl(norm);
  return 'https://drive.ski';
}

export function resolveToolBaseUrls(regionArg, defaultBaseUrl = 'https://drive.ski') {
  const explicitRegionId = resolveMcpRegion(regionArg);
  const hostRegionId = inferHostRegionId(defaultBaseUrl);
  const isPublicDriveSki = (() => {
    try {
      const u = new URL(String(defaultBaseUrl || 'https://drive.ski'));
      return u.protocol === 'https:' && (u.hostname === 'drive.ski' || u.hostname.endsWith('.drive.ski'));
    } catch { return false; }
  })();
  if (explicitRegionId) {
    // Keep bare apex https://drive.ski for CO when caller passes documented default region="co"
    if (explicitRegionId === 'co' && !hostRegionId) {
      return {
        fetchBaseUrl: defaultBaseUrl,
        publicBaseUrl: canonicalPublicBaseUrl(defaultBaseUrl),
        regionId: 'co',
        explicitRegion: true,
      };
    }
    const publicBaseUrl = resolveRegionBaseUrl(explicitRegionId);
    return {
      fetchBaseUrl: isPublicDriveSki ? publicBaseUrl : defaultBaseUrl,
      publicBaseUrl,
      regionId: explicitRegionId,
      explicitRegion: true,
    };
  }
  return {
    fetchBaseUrl: defaultBaseUrl,
    publicBaseUrl: canonicalPublicBaseUrl(defaultBaseUrl),
    regionId: hostRegionId || 'co',
    explicitRegion: Boolean(hostRegionId),
  };
}

export function buildShortUrl(slug, dir, geohash, dateIso, includeDate, baseUrl = 'https://drive.ski') {
  const urlParams = new URLSearchParams({ to: slug, dir, at: geohash });
  if (includeDate && dateIso) urlParams.set('date', dateIso);
  urlParams.set('utm_source', 'mcp');
  const origin = canonicalPublicBaseUrl(baseUrl);
  return `${origin}/?${urlParams.toString()}`;
}

function buildStateSuffixRegex(region = null) {
  const names = getRegionStateNames(region)
    .map((s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .filter(Boolean);
  if (names.length === 0) return null;
  return new RegExp(`,?\\s*(?:${names.join('|')})\\s*$`, 'i');
}

function stripAbbrevPeriods(str) {
  return String(str || '').replace(/\b([a-z]{1,4})\.(?=\s|$)/gi, '$1');
}

export function resolveMcpResortSlug(raw, region = null) {
  if (typeof raw !== 'string') return null;
  if (raw.includes('/') || raw.includes('..')) return null;
  const direct = normalizeResortSlug(raw, null, region);
  if (direct) return direct;
  const stateRe = buildStateSuffixRegex(region);
  const stripped = stripAbbrevPeriods(
    raw
      .trim()
      .replace(stateRe || /,?\s*(?:co|colorado)\s*$/i, '')
      .replace(/[.!/]+$/g, '')
      .trim(),
  );
  const afterStrip = normalizeResortSlug(stripped, null, region);
  if (afterStrip) return afterStrip;
  const slugKey = stripped.toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
  const regAliases = getRegionResortAliases(region);
  if (regAliases[slugKey]) return normalizeResortSlug(regAliases[slugKey], null, region);
  if (!region || region.region_id === 'co') {
    const legacy = MCP_RESORT_ALIASES[slugKey];
    if (legacy) return normalizeResortSlug(legacy, null, region);
  }
  const nounStripped = stripped.replace(TRAILING_RESORT_NOUN_RE, '').trim();
  if (nounStripped && nounStripped !== stripped) {
    const directNoNoun = normalizeResortSlug(nounStripped, null, region);
    if (directNoNoun) return directNoNoun;
    const nounKey = nounStripped.toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
    if (regAliases[nounKey]) return normalizeResortSlug(regAliases[nounKey], null, region);
    if (!region || region.region_id === 'co') {
      const legacyNoNoun = MCP_RESORT_ALIASES[nounKey];
      if (legacyNoNoun) return normalizeResortSlug(legacyNoNoun, null, region);
    }
  }
  return null;
}

export function resolveMcpDirection(raw, region = null, opts = null) {
  const sem = resolveDirectionSemantics(region);
  const defaultUp = sem.toMountainKey;
  const defaultDown = sem.fromMountainKey;
  const corridorId = opts?.corridorId || null;
  const catchmentId = opts?.catchmentId || null;
  const hint = defaultUp === 'wb' ? 'wb or eb' : 'to_mountain or from_mountain';
  if (raw === undefined || raw === null) return { dir: defaultUp, fallback: false, note: null };
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed) return { dir: defaultUp, fallback: false, note: null };
    const direct = resolveTripDirection(trimmed, region, corridorId, catchmentId);
    if (direct) return { dir: direct, fallback: false, note: null };
    const low = trimmed.toLowerCase();
    if (MCP_TO_MOUNTAIN_ALIASES.has(low)) return { dir: defaultUp, fallback: false, note: null };
    if (MCP_FROM_MOUNTAIN_ALIASES.has(low)) return { dir: defaultDown, fallback: false, note: null };
    const clipped = trimmed.length > 32 ? `${trimmed.slice(0, 29)}...` : trimmed;
    return {
      dir: defaultUp,
      fallback: true,
      note: `Unrecognized direction "${clipped}"; defaulted to ${defaultUp} (Going Up). Use ${hint}.`,
    };
  }
  return {
    dir: defaultUp,
    fallback: true,
    note: `Unrecognized direction value; defaulted to ${defaultUp} (Going Up). Use ${hint}.`,
  };
}

function pointInBounds(lat, lon, bounds) {
  if (!bounds || !Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  return lat >= bounds.lat_min && lat <= bounds.lat_max && lon >= bounds.lon_min && lon <= bounds.lon_max;
}

export function inferRegionForResort(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes('/') || trimmed.includes('..')) return null;
  const matches = new Set();
  for (const reg of Object.values(KNOWN_REGIONS)) {
    const stateRe = buildStateSuffixRegex(reg);
    const cleaned = stripAbbrevPeriods(
      trimmed
        .replace(stateRe || /,?\s*(?:co|colorado)\s*$/i, '')
        .replace(/[.!/]+$/g, '')
        .trim(),
    );
    const slugKey = cleaned.toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
    if (!slugKey) continue;
    const slugSet = new Set(reg.resorts);
    const mapped = reg.resort_aliases?.[slugKey] || (reg.region_id === 'co' ? MCP_RESORT_ALIASES[slugKey] : null) || slugKey;
    if (slugSet.has(mapped)) {
      matches.add(reg.region_id);
      continue;
    }
    const nounStripped = cleaned.replace(TRAILING_RESORT_NOUN_RE, '').trim();
    if (nounStripped && nounStripped !== cleaned) {
      const nounKey = nounStripped.toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
      const mappedNoNoun = reg.resort_aliases?.[nounKey] || (reg.region_id === 'co' ? MCP_RESORT_ALIASES[nounKey] : null) || nounKey;
      if (slugSet.has(mappedNoNoun)) matches.add(reg.region_id);
    }
  }
  return matches.size === 1 ? [...matches][0] : null;
}

export function inferRegionForCorridor(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return null;
  const norm = trimmed.match(CORRIDOR_INPUT_RE);
  const candidate = norm ? `${norm[1]}-${norm[2]}` : trimmed;
  const matches = new Set();
  for (const reg of Object.values(KNOWN_REGIONS)) {
    if (reg.corridors.includes(candidate)) matches.add(reg.region_id);
  }
  return matches.size === 1 ? [...matches][0] : null;
}

export function inferRegionForOrigin(originRaw) {
  if (originRaw === undefined || originRaw === null) return null;
  const matches = new Set();

  if (isPlainObject(originRaw)) {
    const lat = Number(originRaw.lat ?? originRaw.latitude);
    const lon = Number(originRaw.lon ?? originRaw.lng ?? originRaw.longitude);
    if (Number.isFinite(lat) && Number.isFinite(lon)) {
      for (const reg of Object.values(KNOWN_REGIONS)) {
        if (pointInBounds(lat, lon, reg.coverage_bounds)) matches.add(reg.region_id);
      }
      return matches.size === 1 ? [...matches][0] : null;
    }
    return null;
  }

  if (typeof originRaw !== 'string' && typeof originRaw !== 'number') return null;
  const q = String(originRaw).trim();
  if (!q) return null;

  const latLonMatch = q.match(/^(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)$/);
  if (latLonMatch) {
    const lat = Number(latLonMatch[1]);
    const lon = Number(latLonMatch[2]);
    for (const reg of Object.values(KNOWN_REGIONS)) {
      if (pointInBounds(lat, lon, reg.coverage_bounds)) matches.add(reg.region_id);
    }
    return matches.size === 1 ? [...matches][0] : null;
  }

  if (isValidGeohash(q) && q.length >= 5 && q.length <= 7 && !/^\d{5}$/.test(q)) {
    const pt = decodeGeohash(q);
    if (pt) {
      for (const reg of Object.values(KNOWN_REGIONS)) {
        if (pointInBounds(pt.lat, pt.lon, reg.coverage_bounds)) matches.add(reg.region_id);
      }
      if (matches.size === 1) return [...matches][0];
      matches.clear();
    }
  }

  const lower = q.toLowerCase();
  for (const reg of Object.values(KNOWN_REGIONS)) {
    const stateRe = buildStateSuffixRegex(reg);
    const stripped = lower.replace(stateRe || /^$/, '').replace(/\s+/g, ' ').trim();
    const dashed = stripped.replace(/\s+/g, '-');
    if (
      reg.origin_hubs.includes(lower) ||
      reg.origin_hubs.includes(stripped) ||
      reg.hubs.includes(lower) ||
      reg.hubs.includes(dashed)
    ) {
      matches.add(reg.region_id);
    }
  }
  if (matches.size === 1) return [...matches][0];
  if (matches.size > 1) return null;

  for (const m of q.matchAll(/\b(\d{5})\b/g)) {
    const code = Number(m[1]);
    for (const reg of Object.values(KNOWN_REGIONS)) {
      if ((reg.zip_ranges || []).some(([lo, hi]) => code >= lo && code <= hi)) {
        matches.add(reg.region_id);
      }
    }
  }
  return matches.size === 1 ? [...matches][0] : null;
}

export function resolvePinnedRegion(baseUrl = 'https://drive.ski', defaultRegion = null) {
  const hostRegionId = inferHostRegionId(baseUrl);
  if (hostRegionId) return hostRegionId;
  const normDefault = normalizeRegionId(defaultRegion || '');
  return normDefault && normDefault !== 'co' ? normDefault : null;
}

export function inferMcpRegionFromArgs(args = {}, defaultBaseUrl = 'https://drive.ski', defaultRegion = null) {
  if (!isPlainObject(args)) return null;
  if (typeof args.region === 'string' && args.region.trim()) return null;
  if (resolvePinnedRegion(defaultBaseUrl, defaultRegion)) return null;

  if (typeof args.resort === 'string' && args.resort.trim()) {
    const byResort = inferRegionForResort(args.resort);
    if (byResort) return byResort;
  }
  if (Array.isArray(args.resorts) && args.resorts.length > 0) {
    const found = new Set();
    for (const item of args.resorts) {
      const r = inferRegionForResort(item);
      if (r) found.add(r);
    }
    if (found.size === 1) return [...found][0];
    if (found.size > 1) return null;
  }
  if (typeof args.corridor === 'string' && args.corridor.trim()) {
    const byCorr = inferRegionForCorridor(args.corridor);
    if (byCorr) return byCorr;
  }
  if (args.origin !== undefined && args.origin !== null) {
    const byOrigin = inferRegionForOrigin(args.origin);
    if (byOrigin) return byOrigin;
  }
  return null;
}

export function buildRegionsRegistryPayload({ baseUrl = 'https://drive.ski', defaultRegion = null, regionCfg = null } = {}) {
  const activeRegion = inferHostRegionId(baseUrl) || normalizeRegionId(defaultRegion || '') || regionCfg?.region_id || 'co';
  return {
    active_region: activeRegion,
    default_region: 'co',
    auto_inference: true,
    regions: Object.values(KNOWN_REGIONS).map((reg) => ({
      region_id: reg.region_id,
      name: reg.name,
      short_name: reg.short_name,
      host: reg.host,
      subdomain: reg.subdomain,
      mcp_endpoint: `${reg.host}/mcp`,
      timezone: reg.timezone,
      primary_corridor: reg.primary_corridor,
      default_resort: reg.default_resort,
      default_hub: reg.default_hub,
      corridors: [...reg.corridors],
      resorts: [...reg.resorts],
      hubs: [...reg.hubs],
    })),
  };
}

export function rpcInvalidParams(message) {
  const err = new Error(message);
  err.rpcCode = -32602;
  return err;
}

function optTrimmedStr(args, key) {
  return typeof args[key] === 'string' ? args[key].trim() : '';
}

export function buildMcpPrompt(name, rawArgs = {}, regionCfg = null) {
  const cleanName = typeof name === 'string' ? name.trim() : '';
  const args = isPlainObject(rawArgs) ? rawArgs : {};
  if (!cleanName) throw rpcInvalidParams('Invalid params: missing prompt name');
  const isCo = !regionCfg || regionCfg.region_id === 'co';
  const regionName = getRegionShortName(regionCfg) || 'Colorado';
  const defaultOrigin = getRegionDefaultHubLabel(regionCfg) || 'Denver';
  const returnDir = resolveDirectionSemantics(regionCfg).fromMountainKey;
  const rawRegionArg = optTrimmedStr(args, 'region');
  const regionExtra = rawRegionArg ? `, region=${JSON.stringify(rawRegionArg)}` : '';

  if (cleanName === 'plan_ski_departure') {
    const rawResort = optTrimmedStr(args, 'resort');
    if (!rawResort) throw rpcInvalidParams('Invalid params: plan_ski_departure requires resort');
    const resort = resolveMcpResortSlug(rawResort, regionCfg) || rawResort;
    const origin = optTrimmedStr(args, 'origin') || defaultOrigin;
    const arriveBy = optTrimmedStr(args, 'arrive_by');
    const date = optTrimmedStr(args, 'date');
    const extras = [
      arriveBy ? `, arrive_by=${JSON.stringify(arriveBy)}` : '',
      date ? `, date=${JSON.stringify(date)}` : '',
      regionExtra,
    ].join('');
    return {
      description: isCo
        ? 'Plan a Colorado ski departure window using Drive.Ski CDOT radar telemetry.'
        : `Plan a ${regionName} ski departure window using live Drive.Ski corridor telemetry.`,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Call get_ski_departure(resort=${JSON.stringify(resort)}, origin=${JSON.stringify(origin)}${extras}) and summarize the optimal :15 departure time, travel-time range, clear-road vs delay breakdown, route candidates at optimal departure, active traction/chain laws or closures, and the drive.ski short_url.`,
          },
        },
      ],
    };
  }
  if (cleanName === 'plan_ski_return') {
    const rawResort = optTrimmedStr(args, 'resort');
    if (!rawResort) throw rpcInvalidParams('Invalid params: plan_ski_return requires resort');
    const resort = resolveMcpResortSlug(rawResort, regionCfg) || rawResort;
    const origin = optTrimmedStr(args, 'origin') || defaultOrigin;
    const date = optTrimmedStr(args, 'date');
    const extras = [date ? `, date=${JSON.stringify(date)}` : '', regionExtra].join('');
    return {
      description: isCo
        ? 'Plan the best eastbound return time from a Colorado ski resort after last chair.'
        : `Plan the best return time from a ${regionName} ski resort after last chair.`,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Call get_ski_departure(resort=${JSON.stringify(resort)}, origin=${JSON.stringify(origin)}, direction=${JSON.stringify(returnDir)}${extras}) and summarize the best return leave time relative to lift close, whether leaving early or waiting avoids an afternoon rush, route alternatives, road conditions, and the drive.ski short_url.`,
          },
        },
      ],
    };
  }
  if (cleanName === 'pick_fastest_resort') {
    const origin = optTrimmedStr(args, 'origin') || defaultOrigin;
    const pass = optTrimmedStr(args, 'pass');
    const date = optTrimmedStr(args, 'date');
    const extras = [
      pass ? `, pass=${JSON.stringify(pass)}` : '',
      date ? `, date=${JSON.stringify(date)}` : '',
      regionExtra,
    ].join('');
    return {
      description: `Compare ${regionName} ski resorts by drive time, delay, and pass access.`,
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: `Call compare_resorts(origin=${JSON.stringify(origin)}${extras}) and rank the top ${regionName} ski resorts by drive time, delay, corridor status, and confidence, including each resort's drive.ski short_url.`,
          },
        },
      ],
    };
  }
  throw rpcInvalidParams(`Unknown prompt: ${cleanName}`);
}

function extractLocalDateIso(localTime, validDates = []) {
  const m = String(localTime || '').match(/^(\d{4}-\d{2}-\d{2})/);
  if (m) return m[1];
  return Array.isArray(validDates) && validDates.length > 0 ? validDates[0] : null;
}

function addDaysIso(isoDate, deltaDays) {
  const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + deltaDays));
  const y = dt.getUTCFullYear();
  const mo = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${mo}-${d}`;
}

export function resolveMcpDate(raw, localTime = '', validDates = []) {
  if (raw === undefined || raw === null) return { dateIso: null, fallback: false, note: null };
  if (typeof raw !== 'string') {
    return {
      dateIso: null,
      fallback: true,
      note: 'Unrecognized date value (expected YYYY-MM-DD, "today", or "tomorrow"); defaulted to next open ski day.',
    };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { dateIso: null, fallback: false, note: null };

  const lower = trimmed.toLowerCase();
  let candidate = null;
  if (lower === 'today') {
    candidate = extractLocalDateIso(localTime, validDates);
  } else if (lower === 'tomorrow') {
    const base = extractLocalDateIso(localTime, validDates);
    candidate = base ? addDaysIso(base, 1) : null;
  } else {
    const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T|\s)/);
    if (m) {
      const y = Number(m[1]);
      const mo = Number(m[2]);
      const d = Number(m[3]);
      const dt = new Date(Date.UTC(y, mo - 1, d));
      if (dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d) {
        candidate = `${m[1]}-${m[2]}-${m[3]}`;
      }
    }
  }

  if (!candidate) {
    const clipped = trimmed.length > 32 ? `${trimmed.slice(0, 29)}...` : trimmed;
    return {
      dateIso: null,
      fallback: true,
      note: `Unrecognized date "${clipped}" (expected YYYY-MM-DD, "today", or "tomorrow"); defaulted to next open ski day.`,
    };
  }

  if (Array.isArray(validDates) && validDates.length > 0 && !validDates.includes(candidate)) {
    return {
      dateIso: null,
      fallback: true,
      note: `Date "${candidate}" is outside the forecast window (${validDates[0]} to ${validDates[validDates.length - 1]}); defaulted to next open ski day.`,
    };
  }

  return { dateIso: candidate, fallback: false, note: null };
}

export function resolveMcpArriveBy(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new Error('Invalid arrive_by: expected HH:MM (24h) or H:MM AM/PM.');
  }
  const s = raw.trim();
  if (!s) return null;

  const m12 = s.match(/^(\d{1,2})(?::(\d{2}))?\s*(am|pm)$/i);
  if (m12) {
    const h = Number(m12[1]);
    const min = m12[2] !== undefined ? Number(m12[2]) : 0;
    if (h >= 1 && h <= 12 && min >= 0 && min <= 59) {
      return ((h % 12) + (m12[3].toLowerCase() === 'pm' ? 12 : 0)) + min / 60;
    }
    throw new Error('Invalid arrive_by: expected HH:MM (24h) or H:MM AM/PM.');
  }

  const m24 = s.match(/^(\d{1,2}):(\d{2})$/);
  if (m24) {
    const h = Number(m24[1]);
    const min = Number(m24[2]);
    if (h >= 0 && h <= 23 && min >= 0 && min <= 59) return h + min / 60;
  }

  throw new Error('Invalid arrive_by: expected HH:MM (24h) or H:MM AM/PM.');
}

export function resolveMcpEnum(raw, paramName, allowedList, defaultVal) {
  if (raw === undefined || raw === null) return defaultVal;
  if (typeof raw === 'string') {
    const trimmed = raw.trim().toLowerCase();
    if (!trimmed) return defaultVal;
    if (allowedList.includes(trimmed)) return trimmed;
  }
  throw new Error(`Invalid ${paramName}: expected one of ${allowedList.join(', ')}.`);
}

export function resolveMcpLimit(raw, defaultVal, minVal = 1, maxVal = 50) {
  if (raw === undefined || raw === null) return defaultVal;
  const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : NaN;
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < minVal) {
    throw new Error(`Invalid limit: expected an integer between ${minVal} and ${maxVal}.`);
  }
  return Math.min(maxVal, n);
}

export function resolveMcpCorridor(raw, validCorridors = null, region = null) {
  const allowed = Array.isArray(validCorridors) && validCorridors.length > 0
    ? validCorridors
    : getRegionCorridors(region);
  const allowedSet = new Set(allowed);
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') {
    throw new Error(`Unknown corridor. Valid corridors: ${allowed.join(', ')}.`);
  }
  const trimmed = raw.trim().toUpperCase();
  if (!trimmed) return null;
  const norm = trimmed.match(CORRIDOR_INPUT_RE);
  const candidate = norm ? `${norm[1]}-${norm[2]}` : trimmed;
  if (!allowedSet.has(candidate)) {
    throw new Error(`Unknown corridor. Valid corridors: ${allowed.join(', ')}.`);
  }
  return candidate;
}

export function tryResolveOriginWithoutPlaces(originRaw, region = null) {
  const defaultHash = getRegionDefaultGeohash(region);
  const defaultHubLabel = getRegionDefaultHubLabel(region);
  const regionLabel = getRegionShortName(region);
  const hubs = getRegionHubs(region);

  if (originRaw === undefined || originRaw === null) {
    return { resolved: true, geohash: defaultHash, fallback: false, note: null };
  }
  if (isPlainObject(originRaw)) {
    const lat = Number(originRaw.lat ?? originRaw.latitude);
    const lon = Number(originRaw.lon ?? originRaw.lng ?? originRaw.longitude);
    if (isInRegionBounds(lat, lon, region)) {
      return { resolved: true, geohash: encodeGeohash(lat, lon, 6), fallback: false, note: null };
    }
    return {
      resolved: true,
      geohash: defaultHash,
      fallback: true,
      note: `Origin coordinates are outside ${regionLabel} coverage; defaulted to ${defaultHubLabel}.`,
    };
  }
  if (typeof originRaw !== 'string' && typeof originRaw !== 'number') {
    return {
      resolved: true,
      geohash: defaultHash,
      fallback: true,
      note: `Unrecognized origin value; defaulted to ${defaultHubLabel}.`,
    };
  }
  const q = String(originRaw).trim();
  if (!q) return { resolved: true, geohash: defaultHash, fallback: false, note: null };

  const latLon = parseLatLonString(q, region);
  if (latLon) {
    if (isInRegionBounds(latLon.lat, latLon.lon, region)) {
      return { resolved: true, geohash: encodeGeohash(latLon.lat, latLon.lon, 6), fallback: false, note: null };
    }
    return {
      resolved: true,
      geohash: defaultHash,
      fallback: true,
      note: `Origin coordinates are outside ${regionLabel} coverage; defaulted to ${defaultHubLabel}.`,
    };
  }

  const lower = q.toLowerCase();
  const stateRe = buildStateSuffixRegex(region);
  const hubQuery = lower.replace(stateRe || /,?\s*(?:co|colorado)\s*$/i, '').trim();
  const hubHit = hubs.find(
    (h) =>
      h.id === lower ||
      h.id === hubQuery ||
      h.short.toLowerCase() === lower ||
      h.short.toLowerCase() === hubQuery ||
      h.label.toLowerCase() === lower ||
      h.label.toLowerCase() === hubQuery,
  );
  if (hubHit) return { resolved: true, geohash: hubHit.geohash, fallback: false, note: null };

  if (isValidGeohash(q) && q.length >= 5 && q.length <= 7 && !/^\d{5}$/.test(q)) {
    const pt = decodeGeohash(q);
    if (pt && isInRegionBounds(pt.lat, pt.lon, region)) {
      return { resolved: true, geohash: lower.slice(0, 6), fallback: false, note: null };
    }
  }

  return { resolved: false, geohash: null, fallback: false, note: null };
}

export function resolveOriginToGeohash(originRaw, placesBundle, region = null) {
  const fast = tryResolveOriginWithoutPlaces(originRaw, region);
  if (fast.resolved) {
    return { geohash: fast.geohash, fallback: fast.fallback, note: fast.note };
  }
  const q = String(originRaw).trim();
  const localHits = searchLocalPlaces(placesBundle, q, 1, region);
  if (localHits.length > 0) return { geohash: localHits[0].geohash, fallback: false, note: null };

  const clipped = q.length > 48 ? `${q.slice(0, 45)}...` : q;
  return {
    geohash: getRegionDefaultGeohash(region),
    fallback: true,
    note: `Origin "${clipped}" is outside ${getRegionShortName(region)} coverage or unrecognized; defaulted to ${getRegionDefaultHubLabel(region)}.`,
  };
}

export const CORRIDOR_GUIDE_SLUGS = Object.freeze({
  'I-70': 'i-70',
  'US-6': 'us-6',
  'US-40': 'us-40',
  'I-80': 'i-80',
  'US-50': 'us-50',
  'SR-89': 'sr-89',
  'SR-267': 'sr-267',
  'SR-28': 'sr-28',
  'NV-431': 'nv-431',
  'NV-28': 'nv-28',
  'NV-50': 'nv-50',
  'NV-207': 'nv-207',
  'I-80-BAY': 'i-80-bay',
  'US-50-VALLEY': 'us-50-valley',
  'I-680': 'i-680',
});

export const FEEDBACK_CATEGORIES = new Set([
  'wrong_prediction',
  'missing_data',
  'tool_bug',
  'schema_or_docs_gap',
  'feature_request',
  'other',
]);

export function isReadOnlyMcpUrl(urlOrPath) {
  try {
    const u = urlOrPath instanceof URL ? urlOrPath : new URL(String(urlOrPath || ''), 'https://drive.ski');
    const path = u.pathname.replace(/\/+$/, '');
    if (path === '/mcp/readonly') return true;
    const mode = (u.searchParams.get('mode') || '').trim().toLowerCase();
    if (mode === 'readonly' || mode === 'read-only' || mode === 'ro') return true;
    const ro = (u.searchParams.get('readonly') || '').trim().toLowerCase();
    return ro === '1' || ro === 'true';
  } catch {
    return false;
  }
}

export function isSameMcpEndpoint(requestUrl, targetEndpoint) {
  if (!requestUrl || !targetEndpoint) return false;
  try {
    const reqU = new URL(String(requestUrl));
    const endU = new URL(String(targetEndpoint));
    const reqPath = reqU.pathname.replace(/\/+$/, '') || '/';
    const endPath = endU.pathname.replace(/\/+$/, '') || '/';
    return reqU.origin === endU.origin && (reqPath === endPath || (reqPath === '/' && endPath === '/mcp'));
  } catch {
    return false;
  }
}
