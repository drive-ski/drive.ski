/**
 * drive.ski - Zero-Dependency Active Region Metadata & Direction Semantics
 *
 * Holds Colorado defaults matching /api/v1/index.json, reads globalThis.__dsRegion
 * synchronously on boot, and hydrates dynamically when /api/v1/index.json loads.
 */

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';

const STATE_CODE_NAMES = Object.freeze({
  co: 'colorado', ca: 'california', nv: 'nevada', ut: 'utah', wa: 'washington', or: 'oregon',
  id: 'idaho', wy: 'wyoming', mt: 'montana', nm: 'new mexico', az: 'arizona', vt: 'vermont',
  nh: 'new hampshire', me: 'maine', ny: 'new york', bc: 'british columbia', ab: 'alberta', qc: 'quebec',
});

const REGION_ALIASES = Object.freeze({
  colorado: 'co', california: 'ca', tahoe: 'ca', utah: 'ut', wasatch: 'ut', pnw: 'pnw', northeast: 'ne',
});

const RESERVED_SUBDOMAINS = new Set([
  'www', 'mcp', 'api', 'cdn', 'static', 'edge', 'admin', 'mail', 'status', 'docs',
]);

export const DEFAULT_CO_HUBS = Object.freeze([
  Object.freeze({ id: 'denver', label: 'Denver', short: 'Denver', lat: 39.7392, lon: -104.9903, geohash: '9xj64f' }),
  Object.freeze({ id: 'boulder', label: 'Boulder', short: 'Boulder', lat: 40.015, lon: -105.2705, geohash: '9xj5ss' }),
  Object.freeze({ id: 'golden', label: 'Golden', short: 'Golden', lat: 39.7555, lon: -105.2211, geohash: '9xj4jt' }),
  Object.freeze({ id: 'dia', label: 'Denver Airport (DEN)', short: 'DEN', lat: 39.8561, lon: -104.6737, geohash: '9xjddp' }),
  Object.freeze({ id: 'colorado-springs', label: 'Colorado Springs', short: 'Colo Spgs', lat: 38.8339, lon: -104.8214, geohash: '9wvkyt' }),
  Object.freeze({ id: 'fort-collins', label: 'Fort Collins', short: 'Ft Collins', lat: 40.5853, lon: -105.0844, geohash: '9xjqbs' }),
]);

export const DEFAULT_CO_RESORT_SLUGS = Object.freeze([
  'breck', 'keystone', 'copper', 'vail', 'bc', 'abasin', 'loveland', 'wp', 'eldora',
]);

export const DEFAULT_CO_RESORT_ALIASES = Object.freeze({
  breckenridge: 'breck', 'breckenridge-ski-resort': 'breck', 'keystone-resort': 'keystone',
  'copper-mountain': 'copper', 'vail-mountain': 'vail', 'vail-resort': 'vail',
  'beaver-creek': 'bc', beavercreek: 'bc', 'arapahoe-basin': 'abasin', 'a-basin': 'abasin',
  'a-basin-ski-area': 'abasin', 'loveland-ski-area': 'loveland', 'winter-park': 'wp',
  'winter-park-resort': 'wp', winterpark: 'wp', 'eldora-mountain': 'eldora', 'eldora-mountain-resort': 'eldora',
});

export const DEFAULT_CO_LANDMARKS = Object.freeze({
  'I-70': Object.freeze([
    { mp: 167, name: 'Avon' }, { mp: 176, name: 'Vail' }, { mp: 190, name: 'Vail Pass', preferred_mid: true },
    { mp: 195, name: 'Copper' }, { mp: 205, name: 'Silverthorne', preferred_mid: true },
    { mp: 214, name: 'Eisenhower', preferred_mid: true }, { mp: 228, name: 'Georgetown', preferred_mid: true },
    { mp: 232, name: 'Empire' }, { mp: 240, name: 'Idaho Springs', preferred_mid: true },
    { mp: 244, name: 'US-6 Jct' }, { mp: 247, name: 'Floyd Hill', preferred_mid: true },
    { mp: 252, name: 'El Rancho' }, { mp: 259, name: 'C-470' },
  ]),
  'US-6': Object.freeze([
    { mp: 205, name: 'Silverthorne' }, { mp: 216, name: 'Keystone' }, { mp: 223, name: 'A-Basin' },
    { mp: 229, name: 'Loveland Pass', preferred_mid: true }, { mp: 235, name: 'Loveland Ski Area' },
    { mp: 257, name: 'Floyd Hill (MP 244)' }, { mp: 272, name: 'Golden' },
  ]),
  'US-285': Object.freeze([
    { mp: 160, name: 'Hoosier Pass', preferred_mid: true }, { mp: 183, name: 'Fairplay' },
    { mp: 200, name: 'Kenosha Pass', preferred_mid: true }, { mp: 221, name: 'Bailey' },
    { mp: 235, name: 'Conifer' }, { mp: 250, name: 'Morrison' },
  ]),
  'US-40': Object.freeze([
    { mp: 232, name: 'Winter Park' }, { mp: 243, name: 'Berthoud Pass', preferred_mid: true }, { mp: 256, name: 'Empire' },
  ]),
  'CO-119': Object.freeze([
    { mp: 14, name: 'Eldora' }, { mp: 26, name: 'Nederland', preferred_mid: true }, { mp: 41, name: 'Boulder' },
  ]),
  'CO-72': Object.freeze([
    { mp: 0, name: 'Arvada' }, { mp: 12, name: 'Coal Creek', preferred_mid: true }, { mp: 29, name: 'Nederland' },
  ]),
  'US-24': Object.freeze([
    { mp: 200, name: 'Hoosier Pass' }, { mp: 285, name: 'Woodland Park', preferred_mid: true }, { mp: 300, name: 'Manitou' },
  ]),
});

export const DEFAULT_CO_COVERAGE_BOUNDS = Object.freeze({ lat_min: 36.5, lat_max: 41.5, lon_min: -109.5, lon_max: -102.0 });

export const DEFAULT_CO_REGION = Object.freeze({
  region_id: 'co', name: 'Colorado Front Range & I-70 Mountain Corridor', short_name: 'Colorado',
  subdomain: 'co.drive.ski', aliases: Object.freeze(['co', 'colorado']), state_codes: Object.freeze(['CO']),
  state_names: Object.freeze(['co', 'colorado']), timezone: 'America/Denver', unit_system: 'imperial',
  coverage_bounds: DEFAULT_CO_COVERAGE_BOUNDS,
  bounds: Object.freeze({ lat_min: 38.76, lat_max: 40.64, lon_min: -105.36, lon_max: -104.6 }),
  zip_regex: '\\b(80\\d{3}|81\\d{3})\\b', zip_ranges: Object.freeze([Object.freeze([80001, 81658])]),
  default_resort: 'breck', default_hub: 'denver', default_hub_label: 'Denver', default_geohash: '9xj64f',
  primary_corridor: 'I-70', corridors: Object.freeze(['I-70', 'US-6', 'US-285', 'US-40', 'CO-119', 'CO-72', 'US-24']),
  resort_slugs: DEFAULT_CO_RESORT_SLUGS, resort_aliases: DEFAULT_CO_RESORT_ALIASES,
  direction_semantics: Object.freeze({
    canonical_keys: Object.freeze(['to_mountain', 'from_mountain']),
    legacy_keys: Object.freeze({ to_mountain: 'wb', from_mountain: 'eb' }),
    default_catchment: 'front_range',
    catchments: Object.freeze([Object.freeze({ id: 'front_range', label: 'Colorado Front Range', default: true })]),
    corridors: Object.freeze({
      'I-70': Object.freeze({ to_mountain: 'WB', from_mountain: 'EB', to_mountain_mp_descending: true }),
      'US-6': Object.freeze({ to_mountain: 'WB', from_mountain: 'EB', to_mountain_mp_descending: true }),
      'US-285': Object.freeze({ to_mountain: 'SB', from_mountain: 'NB', to_mountain_mp_descending: true }),
      'US-40': Object.freeze({ to_mountain: 'WB', from_mountain: 'EB', to_mountain_mp_descending: true }),
      'CO-119': Object.freeze({ to_mountain: 'WB', from_mountain: 'EB', to_mountain_mp_descending: true }),
      'CO-72': Object.freeze({ to_mountain: 'WB', from_mountain: 'EB', to_mountain_mp_descending: false }),
      'US-24': Object.freeze({ to_mountain: 'WB', from_mountain: 'EB', to_mountain_mp_descending: true }),
    }),
  }),
  corridor_landmarks: DEFAULT_CO_LANDMARKS, hubs: DEFAULT_CO_HUBS,
});

const CA_KNOWN_RESORT_SLUGS = Object.freeze([
  'palisades', 'alpine', 'northstar', 'sugarbowl', 'boreal', 'homewood', 'heavenly', 'sierra', 'mtrose', 'diamondpeak',
]);

const CA_KNOWN_RESORT_ALIASES = Object.freeze({
  'palisades-tahoe': 'palisades', 'palisades-tahoe-olympic-valley': 'palisades', 'olympic-valley': 'palisades',
  squaw: 'palisades', 'squaw-valley': 'palisades', 'alpine-meadows': 'alpine', 'palisades-tahoe-alpine-meadows': 'alpine',
  'northstar-california': 'northstar', 'northstar-at-tahoe': 'northstar', 'sugar-bowl': 'sugarbowl',
  'sugar-bowl-resort': 'sugarbowl', 'boreal-mountain': 'boreal', 'boreal-mountain-resort': 'boreal',
  'homewood-mountain': 'homewood', 'homewood-mountain-resort': 'homewood', 'heavenly-mountain': 'heavenly',
  'heavenly-mountain-resort': 'heavenly', 'heavenly-tahoe': 'heavenly', 'sierra-at-tahoe': 'sierra',
  'sierra-at-tahoe-resort': 'sierra', 'mt-rose': 'mtrose', 'mt-rose-ski-tahoe': 'mtrose', 'mount-rose': 'mtrose',
  'diamond-peak': 'diamondpeak', 'diamond-peak-ski-resort': 'diamondpeak',
});

export const KNOWN_REGIONS = Object.freeze({
  co: Object.freeze({
    region_id: 'co', name: DEFAULT_CO_REGION.name, short_name: DEFAULT_CO_REGION.short_name,
    host: 'https://drive.ski', subdomain: 'co.drive.ski', timezone: DEFAULT_CO_REGION.timezone,
    default_resort: DEFAULT_CO_REGION.default_resort, default_hub: DEFAULT_CO_REGION.default_hub,
    primary_corridor: DEFAULT_CO_REGION.primary_corridor, state_codes: DEFAULT_CO_REGION.state_codes,
    state_names: DEFAULT_CO_REGION.state_names, corridors: DEFAULT_CO_REGION.corridors,
    resorts: DEFAULT_CO_RESORT_SLUGS, resort_aliases: DEFAULT_CO_RESORT_ALIASES,
    hubs: Object.freeze(DEFAULT_CO_HUBS.map((h) => h.id)),
    origin_hubs: Object.freeze([
      'denver', 'boulder', 'golden', 'dia', 'den', 'denver airport', 'denver airport (den)',
      'colorado springs', 'colo springs', 'colo spgs', 'fort collins', 'ft collins',
    ]),
    coverage_bounds: DEFAULT_CO_COVERAGE_BOUNDS, zip_ranges: DEFAULT_CO_REGION.zip_ranges,
  }),
  ca: Object.freeze({
    region_id: 'ca', name: 'California: Lake Tahoe & I-80 Donner Corridor', short_name: 'California · Tahoe',
    host: 'https://ca.drive.ski', subdomain: 'ca.drive.ski', timezone: 'America/Los_Angeles',
    default_resort: 'palisades', default_hub: 'sacramento', primary_corridor: 'I-80',
    state_codes: Object.freeze(['CA', 'NV']), state_names: Object.freeze(['ca', 'california', 'nv', 'nevada']),
    corridors: Object.freeze(['I-80', 'SR-89', 'SR-267', 'US-50', 'SR-28', 'NV-431', 'NV-28', 'NV-50', 'NV-207', 'I-80-BAY', 'US-50-VALLEY', 'I-680']),
    resorts: CA_KNOWN_RESORT_SLUGS, resort_aliases: CA_KNOWN_RESORT_ALIASES,
    hubs: Object.freeze([
      'sacramento', 'san-francisco', 'oakland', 'san-jose', 'roseville', 'reno', 'carson-city', 'truckee', 'south-lake-tahoe',
    ]),
    origin_hubs: Object.freeze([
      'sacramento', 'san francisco', 'sf', 'oakland', 'oakland / east bay', 'east bay',
      'san jose', 'san jose / south bay', 'south bay', 'roseville', 'roseville / rocklin', 'rocklin',
      'reno', 'reno (rno)', 'rno', 'carson city', 'truckee', 'south lake tahoe', 'south tahoe',
    ]),
    coverage_bounds: Object.freeze({ lat_min: 37.1, lat_max: 39.75, lon_min: -122.65, lon_max: -119.45 }),
    zip_ranges: Object.freeze([Object.freeze([94000, 96199]), Object.freeze([89400, 89799])]),
  }),
});

export function encodeGeohashBits(lat, lon, precision = 6) {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return '';
  const safeLat = Math.max(-90, Math.min(90, lat));
  const safeLon = Math.max(-180, Math.min(180, lon));
  let latMin = -90, latMax = 90, lonMin = -180, lonMax = 180, isLon = true, bit = 0, ch = 0, out = '';
  while (out.length < precision) {
    if (isLon) {
      const mid = (lonMin + lonMax) / 2;
      if (safeLon >= mid) { ch = (ch << 1) | 1; lonMin = mid; } else { ch <<= 1; lonMax = mid; }
    } else {
      const mid = (latMin + latMax) / 2;
      if (safeLat >= mid) { ch = (ch << 1) | 1; latMin = mid; } else { ch <<= 1; latMax = mid; }
    }
    isLon = !isLon;
    bit += 1;
    if (bit === 5) { out += BASE32[ch]; bit = 0; ch = 0; }
  }
  return out;
}

function normalizeBounds(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const latMin = Number(raw.lat_min ?? raw.latMin);
  const latMax = Number(raw.lat_max ?? raw.latMax);
  const lonMin = Number(raw.lon_min ?? raw.lonMin);
  const lonMax = Number(raw.lon_max ?? raw.lonMax);
  if (![latMin, latMax, lonMin, lonMax].every(Number.isFinite)) return null;
  return { lat_min: latMin, lat_max: latMax, lon_min: lonMin, lon_max: lonMax };
}

function slugifyName(raw) {
  return String(raw || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function normalizeHubList(hubsList, regionId) {
  const coById = Object.fromEntries(DEFAULT_CO_HUBS.map((h) => [h.id, h]));
  if (!Array.isArray(hubsList) || hubsList.length === 0) {
    return regionId === 'co' ? DEFAULT_CO_HUBS.map((h) => ({ ...h })) : [];
  }
  const out = [];
  for (const raw of hubsList) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || '').trim().toLowerCase();
    if (!id) continue;
    const fallback = regionId === 'co' ? coById[id] : null;
    const lat = Number.isFinite(Number(raw.lat)) ? Number(raw.lat) : (fallback?.lat ?? NaN);
    const lon = Number.isFinite(Number(raw.lon)) ? Number(raw.lon) : (fallback?.lon ?? NaN);
    const geohash =
      typeof raw.geohash === 'string' && raw.geohash.length >= 4
        ? raw.geohash.toLowerCase().slice(0, 6)
        : (Number.isFinite(lat) && Number.isFinite(lon) ? encodeGeohashBits(lat, lon, 6) : (fallback?.geohash || ''));
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || !geohash) continue;
    const label = String(raw.label || fallback?.label || id);
    const short = String(raw.short || fallback?.short || label.split(' / ')[0]);
    out.push({ id, label, short, lat, lon, geohash });
  }
  if (out.length === 0 && regionId === 'co') {
    return DEFAULT_CO_HUBS.map((h) => ({ ...h }));
  }
  return out;
}

function deriveStateNames(raw, regionId) {
  const out = new Set();
  const add = (val) => {
    const clean = String(val || '').trim().toLowerCase();
    if (!clean) return;
    out.add(clean);
    if (STATE_CODE_NAMES[clean]) out.add(STATE_CODE_NAMES[clean]);
  };
  if (Array.isArray(raw?.state_names)) raw.state_names.forEach(add);
  if (Array.isArray(raw?.state_codes)) raw.state_codes.forEach(add);
  if (Array.isArray(raw?.aliases)) raw.aliases.forEach(add);
  if (out.size === 0 && regionId === 'co') {
    out.add('co');
    out.add('colorado');
  }
  return [...out];
}

function deriveShortName(raw, regionId) {
  if (typeof raw?.short_name === 'string' && raw.short_name.trim()) return raw.short_name.trim();
  if (regionId === 'co') return 'Colorado';
  const name = String(raw?.name || '').trim();
  if (!name) return regionId.toUpperCase();
  const colonIdx = name.indexOf(':');
  return colonIdx > 0 ? name.slice(0, colonIdx).trim() : name;
}

function deriveCorridors(raw, resortsList, regionId) {
  const set = new Set();
  if (Array.isArray(raw?.corridors)) {
    for (const c of raw.corridors) if (typeof c === 'string' && c.trim()) set.add(c.trim().toUpperCase());
  }
  const semCorrs = raw?.direction_semantics?.corridors;
  if (semCorrs && typeof semCorrs === 'object') {
    for (const k of Object.keys(semCorrs)) set.add(k.trim().toUpperCase());
  }
  const lms = raw?.corridor_landmarks;
  if (lms && typeof lms === 'object') {
    for (const k of Object.keys(lms)) set.add(k.trim().toUpperCase());
  }
  if (Array.isArray(resortsList)) {
    for (const r of resortsList) {
      if (typeof r?.corridor_id === 'string' && r.corridor_id.trim()) set.add(r.corridor_id.trim().toUpperCase());
    }
  }
  if (set.size === 0 && regionId === 'co') return [...DEFAULT_CO_REGION.corridors];
  return [...set];
}

function deriveResorts(raw, resortsList, regionId) {
  const slugs = new Set();
  const aliases = regionId === 'co' ? { ...DEFAULT_CO_RESORT_ALIASES } : {};

  if (Array.isArray(raw?.resort_slugs)) {
    for (const s of raw.resort_slugs) {
      const clean = String(s || '').trim().toLowerCase();
      if (clean) slugs.add(clean);
    }
  }
  if (raw?.resort_aliases && typeof raw.resort_aliases === 'object') {
    for (const [k, v] of Object.entries(raw.resort_aliases)) {
      const alias = slugifyName(k);
      const target = String(v || '').trim().toLowerCase();
      if (alias && target) aliases[alias] = target;
    }
  }
  if (Array.isArray(resortsList)) {
    for (const r of resortsList) {
      const slug = String(r?.slug || '').trim().toLowerCase();
      if (!slug) continue;
      slugs.add(slug);
      const nameAlias = slugifyName(r?.name);
      if (nameAlias && nameAlias !== slug) aliases[nameAlias] = slug;
      const shortAlias = slugifyName(r?.short);
      if (shortAlias && shortAlias !== slug) aliases[shortAlias] = slug;
      if (Array.isArray(r?.aliases)) {
        for (const a of r.aliases) {
          const cleanA = slugifyName(a);
          if (cleanA && cleanA !== slug) aliases[cleanA] = slug;
        }
      }
    }
  }
  if (typeof raw?.default_resort === 'string' && raw.default_resort.trim()) {
    slugs.add(raw.default_resort.trim().toLowerCase());
  }
  if (slugs.size === 0 && regionId === 'co') {
    for (const s of DEFAULT_CO_RESORT_SLUGS) slugs.add(s);
  }
  return { slugs: [...slugs], aliases };
}

function normalizeLandmarkList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((lm) =>
      Array.isArray(lm)
        ? { mp: Number(lm[0]), name: String(lm[1] || '').trim(), preferred_mid: Boolean(lm[2]) }
        : { mp: Number(lm?.mp), name: String(lm?.name || '').trim(), preferred_mid: Boolean(lm?.preferred_mid) },
    )
    .filter((lm) => Number.isFinite(lm.mp) && lm.name);
}

function normalizeCorridorLandmarks(rawMap) {
  if (!rawMap || typeof rawMap !== 'object') return {};
  const out = {};
  for (const [key, list] of Object.entries(rawMap)) {
    const cid = String(key || '').trim().toUpperCase();
    if (!cid) continue;
    const cleaned = normalizeLandmarkList(list);
    if (cleaned.length > 0) out[cid] = cleaned;
  }
  return out;
}

function readBootLandmarksForRegion(regionId) {
  if (typeof globalThis === 'undefined' || !globalThis.__dsRegion || typeof globalThis.__dsRegion !== 'object') {
    return null;
  }
  const boot = globalThis.__dsRegion;
  const bootId = String(boot.region?.region_id || boot.region?.id || boot.region_id || boot.id || '').trim().toLowerCase();
  if (!bootId || bootId !== regionId) return null;
  const topRaw = boot.corridor_landmarks;
  const nestedRaw = boot.region?.corridor_landmarks;
  const raw = topRaw && typeof topRaw === 'object' && Object.keys(topRaw).length > 0 ? topRaw : nestedRaw;
  if (!raw || typeof raw !== 'object' || Object.keys(raw).length === 0) return null;
  const norm = normalizeCorridorLandmarks(raw);
  return Object.keys(norm).length > 0 ? norm : null;
}

export function normalizeRegionConfig(regionObj = null, hubsList = null, resortsList = null) {
  if (!regionObj || typeof regionObj !== 'object') {
    return { ...DEFAULT_CO_REGION, hubs: DEFAULT_CO_HUBS.map((h) => ({ ...h })) };
  }
  const regionId = String(regionObj.region_id || regionObj.id || 'co').trim().toLowerCase() || 'co';
  const isCo = regionId === 'co';
  const explicitCoverage = normalizeBounds(regionObj.coverage_bounds);
  const gridBounds = normalizeBounds(regionObj.bounds) || (isCo ? DEFAULT_CO_REGION.bounds : null);
  const coverageBounds = explicitCoverage || (isCo ? DEFAULT_CO_COVERAGE_BOUNDS : gridBounds);

  const hubs = normalizeHubList(hubsList || regionObj.hubs, regionId);
  const corridors = deriveCorridors(regionObj, resortsList, regionId);
  const { slugs: resortSlugs, aliases: resortAliases } = deriveResorts(regionObj, resortsList, regionId);

  const rawDirSem = regionObj.direction_semantics && typeof regionObj.direction_semantics === 'object'
    ? regionObj.direction_semantics
    : null;
  const legacyKeys = rawDirSem && rawDirSem.legacy_keys !== undefined
    ? { ...(rawDirSem.legacy_keys || {}) }
    : regionObj.legacy_direction_keys !== undefined
      ? { ...(regionObj.legacy_direction_keys || {}) }
      : (isCo ? { ...DEFAULT_CO_REGION.direction_semantics.legacy_keys } : {});
  const dirCorridors = {
    ...(isCo ? DEFAULT_CO_REGION.direction_semantics.corridors : {}),
    ...(rawDirSem?.corridors || {}),
  };

  const defaultHubId = String(regionObj.default_hub || regionObj.default_origin_id || hubs[0]?.id || (isCo ? 'denver' : '')).trim().toLowerCase();
  const defaultHubObj = hubs.find((h) => h.id === defaultHubId) || hubs[0] || null;
  const defaultGeohash =
    typeof regionObj.default_geohash === 'string' && regionObj.default_geohash.length >= 4
      ? regionObj.default_geohash.toLowerCase().slice(0, 6)
      : (defaultHubObj?.geohash || (isCo ? '9xj64f' : ''));
  const defaultHubLabel = String(regionObj.default_hub_label || defaultHubObj?.short || defaultHubObj?.label || (isCo ? 'Denver' : defaultHubId || 'Hub'));
  const defaultResort = String(
    regionObj.default_resort ||
      (Array.isArray(regionObj.default_resort_ids) ? regionObj.default_resort_ids[0] : '') ||
      resortSlugs[0] ||
      (isCo ? 'breck' : ''),
  ).trim().toLowerCase();

  const normalizedExplicitLandmarks =
    regionObj.corridor_landmarks && typeof regionObj.corridor_landmarks === 'object'
      ? normalizeCorridorLandmarks(regionObj.corridor_landmarks)
      : {};
  const hasExplicitLandmarks = Object.keys(normalizedExplicitLandmarks).length > 0;
  const bootLandmarks = !hasExplicitLandmarks ? readBootLandmarksForRegion(regionId) : null;
  const landmarks = hasExplicitLandmarks
    ? { ...(isCo ? DEFAULT_CO_LANDMARKS : {}), ...normalizedExplicitLandmarks }
    : bootLandmarks
      ? { ...(isCo ? DEFAULT_CO_LANDMARKS : {}), ...bootLandmarks }
      : (isCo ? { ...DEFAULT_CO_LANDMARKS } : {});

  const primaryCorridor = String(regionObj.primary_corridor || corridors[0] || (isCo ? 'I-70' : '')).trim().toUpperCase();
  const unitSystem = String(regionObj.unit_system || 'imperial').trim().toLowerCase() === 'metric' ? 'metric' : 'imperial';
  const zipRegex = typeof regionObj.zip_regex === 'string' && regionObj.zip_regex.trim()
    ? regionObj.zip_regex.trim()
    : (isCo ? DEFAULT_CO_REGION.zip_regex : null);
  const zipRanges = Array.isArray(regionObj.zip_ranges) && regionObj.zip_ranges.length > 0
    ? regionObj.zip_ranges
    : (isCo ? DEFAULT_CO_REGION.zip_ranges : []);

  return {
    region_id: regionId,
    name: String(regionObj.name || (isCo ? DEFAULT_CO_REGION.name : regionId.toUpperCase())),
    short_name: deriveShortName(regionObj, regionId),
    subdomain: String(regionObj.subdomain || `${regionId}.drive.ski`),
    aliases: Array.isArray(regionObj.aliases) ? regionObj.aliases.slice() : [regionId],
    state_codes: Array.isArray(regionObj.state_codes) ? regionObj.state_codes.slice() : (isCo ? ['CO'] : []),
    state_names: deriveStateNames(regionObj, regionId),
    timezone: String(regionObj.timezone || (isCo ? 'America/Denver' : 'UTC')),
    unit_system: unitSystem,
    coverage_bounds: coverageBounds,
    bounds: gridBounds || coverageBounds,
    zip_regex: zipRegex,
    zip_ranges: zipRanges,
    default_resort: defaultResort,
    default_hub: defaultHubId,
    default_hub_label: defaultHubLabel,
    default_geohash: defaultGeohash,
    primary_corridor: primaryCorridor,
    corridors,
    resort_slugs: resortSlugs,
    resort_aliases: resortAliases,
    direction_semantics: {
      canonical_keys: Array.isArray(rawDirSem?.canonical_keys) ? rawDirSem.canonical_keys.slice() : ['to_mountain', 'from_mountain'],
      legacy_keys: legacyKeys,
      default_catchment: rawDirSem?.default_catchment || (isCo ? 'front_range' : 'default'),
      catchments: Array.isArray(rawDirSem?.catchments)
        ? rawDirSem.catchments
        : (Array.isArray(regionObj.catchments) ? regionObj.catchments : []),
      corridors: dirCorridors,
    },
    corridor_landmarks: landmarks,
    corridor_meta: regionObj.corridor_meta && typeof regionObj.corridor_meta === 'object' ? { ...regionObj.corridor_meta } : {},
    to_mountain_mp_descending:
      typeof regionObj.to_mountain_mp_descending === 'boolean' ? regionObj.to_mountain_mp_descending : null,
    operational_control_scheme: String(regionObj.operational_control_scheme || (isCo ? 'cdot_code' : 'generic')),
    hubs,
  };
}

let activeRegion = normalizeRegionConfig(DEFAULT_CO_REGION, DEFAULT_CO_HUBS, null);

export function setRegionConfig(regionObj, hubsList = null, resortsList = null) {
  const prev = activeRegion;
  const next = normalizeRegionConfig(regionObj, hubsList, resortsList);
  if (
    prev &&
    prev.region_id === next.region_id &&
    Object.keys(next.corridor_landmarks || {}).length === 0 &&
    Object.keys(prev.corridor_landmarks || {}).length > 0
  ) {
    next.corridor_landmarks = prev.corridor_landmarks;
  }
  activeRegion = next;
  return activeRegion;
}

export function resetRegionConfig() {
  activeRegion = normalizeRegionConfig(DEFAULT_CO_REGION, DEFAULT_CO_HUBS, null);
  return activeRegion;
}

export function getRegionConfig(region = null) {
  return region && typeof region === 'object' ? region : activeRegion;
}

export function isInRegionBounds(lat, lon, region = null) {
  const cfg = getRegionConfig(region);
  const b = cfg?.coverage_bounds || (cfg?.region_id === 'co' ? DEFAULT_CO_COVERAGE_BOUNDS : null);
  if (!b || !Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  return (
    lat >= Number(b.lat_min ?? b.latMin) && lat <= Number(b.lat_max ?? b.latMax) &&
    lon >= Number(b.lon_min ?? b.lonMin) && lon <= Number(b.lon_max ?? b.lonMax)
  );
}

export const getRegionTimezone = (region = null) => {
  const cfg = getRegionConfig(region);
  return cfg?.timezone || (cfg?.region_id === 'co' ? 'America/Denver' : 'UTC');
};
export const getRegionUnitSystem = (region = null) => (getRegionConfig(region)?.unit_system === 'metric' ? 'metric' : 'imperial');

export function formatSpeed(mph, unitSystem = null) {
  if (!Number.isFinite(mph)) return null;
  const units = unitSystem || getRegionUnitSystem();
  return units === 'metric' ? `${Math.round(mph * 1.609344)} km/h` : `${Math.round(mph)} mph`;
}

export function formatSpeedRange(minMph, maxMph, unitSystem = null) {
  if (!Number.isFinite(minMph) || !Number.isFinite(maxMph)) return null;
  const units = unitSystem || getRegionUnitSystem();
  return units === 'metric'
    ? `${Math.round(minMph * 1.609344)}-${Math.round(maxMph * 1.609344)} km/h`
    : `${Math.round(minMph)}-${Math.round(maxMph)} mph`;
}

export function getRegionDefaultResort(region = null) {
  const cfg = getRegionConfig(region);
  return cfg?.default_resort || (cfg?.region_id === 'co' ? 'breck' : '');
}
export function getRegionDefaultGeohash(region = null) {
  const cfg = getRegionConfig(region);
  return cfg?.default_geohash || cfg?.hubs?.[0]?.geohash || (cfg?.region_id === 'co' ? '9xj64f' : '');
}
export function getRegionDefaultHubLabel(region = null) {
  const cfg = getRegionConfig(region);
  return cfg?.default_hub_label || cfg?.hubs?.[0]?.short || (cfg?.region_id === 'co' ? 'Denver' : '');
}
export function getRegionShortName(region = null) {
  const cfg = getRegionConfig(region);
  return cfg?.short_name || (cfg?.region_id === 'co' ? 'Colorado' : '');
}
export function getRegionHubs(region = null) {
  const cfg = getRegionConfig(region);
  return Array.isArray(cfg?.hubs) && cfg.hubs.length > 0 ? cfg.hubs : (cfg?.region_id === 'co' ? DEFAULT_CO_HUBS : []);
}
export function getRegionResortSlugs(region = null) {
  const cfg = getRegionConfig(region);
  const slugs = cfg?.resort_slugs;
  return new Set(Array.isArray(slugs) && slugs.length > 0 ? slugs : (cfg?.region_id === 'co' ? DEFAULT_CO_RESORT_SLUGS : []));
}
export function getRegionResortAliases(region = null) {
  const cfg = getRegionConfig(region);
  return cfg?.resort_aliases && typeof cfg.resort_aliases === 'object' ? cfg.resort_aliases : (cfg?.region_id === 'co' ? DEFAULT_CO_RESORT_ALIASES : {});
}
export function getRegionCorridors(region = null) {
  const cfg = getRegionConfig(region);
  const corrs = cfg?.corridors;
  return Array.isArray(corrs) && corrs.length > 0 ? corrs : (cfg?.region_id === 'co' ? DEFAULT_CO_REGION.corridors : []);
}
export function getRegionPrimaryCorridor(region = null) {
  const cfg = getRegionConfig(region);
  return cfg?.primary_corridor || (cfg?.region_id === 'co' ? 'I-70' : '');
}

export function getRegionZipRegex(region = null) {
  const cfg = getRegionConfig(region);
  if (cfg?.zip_regex) {
    try { return new RegExp(cfg.zip_regex); } catch { /* fall through */ }
  }
  return null;
}

export function extractRegionZip(raw, region = null) {
  const str = String(raw || '');
  const cfg = getRegionConfig(region);
  const re = getRegionZipRegex(cfg);
  if (re) {
    const m = str.match(re);
    return m ? (m[1] || m[0]) : null;
  }
  const ranges = Array.isArray(cfg?.zip_ranges) ? cfg.zip_ranges : [];
  if (ranges.length > 0) {
    for (const m of str.matchAll(/\b(\d{5})\b/g)) {
      const code = Number(m[1]);
      if (ranges.some(([lo, hi]) => code >= Number(lo) && code <= Number(hi))) return m[1];
    }
    return null;
  }
  const fallback = str.match(/\b(\d{5})\b/);
  return fallback ? fallback[1] : null;
}

export function getRegionStateNames(region = null) {
  const names = getRegionConfig(region)?.state_names;
  return Array.isArray(names) && names.length > 0 ? names : ['co', 'colorado'];
}

export function resolveDirectionSemantics(region = null) {
  const cfg = getRegionConfig(region);
  const sem = cfg?.direction_semantics || DEFAULT_CO_REGION.direction_semantics;
  const legacyKeys = sem.legacy_keys && typeof sem.legacy_keys === 'object' ? sem.legacy_keys : {};
  return {
    canonicalKeys: Array.isArray(sem.canonical_keys) ? sem.canonical_keys : ['to_mountain', 'from_mountain'],
    legacyKeys,
    toMountainKey: legacyKeys.to_mountain || 'to_mountain',
    fromMountainKey: legacyKeys.from_mountain || 'from_mountain',
    defaultCatchment: sem.default_catchment || 'front_range',
    catchments: Array.isArray(sem.catchments) ? sem.catchments : [],
    corridors: sem.corridors && typeof sem.corridors === 'object' ? sem.corridors : {},
  };
}

const TO_MOUNTAIN_TOKENS = new Set(['to_mountain', 'up', 'going_up', 'inbound', 'to']);
const FROM_MOUNTAIN_TOKENS = new Set(['from_mountain', 'home', 'going_home', 'return', 'returning', 'outbound', 'from']);
const COMPASS_TOKEN_MAP = Object.freeze({
  eb: 'EB', east: 'EB', eastbound: 'EB',
  wb: 'WB', west: 'WB', westbound: 'WB',
  nb: 'NB', north: 'NB', northbound: 'NB',
  sb: 'SB', south: 'SB', southbound: 'SB',
});

function lookupCorridorCatchment(catchmentsRaw, catchmentId) {
  if (!catchmentId || !catchmentsRaw) return null;
  const norm = String(catchmentId).trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!norm) return null;
  if (Array.isArray(catchmentsRaw)) {
    return catchmentsRaw.find((c) => String(c?.catchment_id || c?.id || '').trim().toLowerCase().replace(/[\s-]+/g, '_') === norm) || null;
  }
  if (typeof catchmentsRaw === 'object') {
    if (catchmentsRaw[norm]) return catchmentsRaw[norm];
    for (const [k, v] of Object.entries(catchmentsRaw)) {
      if (String(k).trim().toLowerCase().replace(/[\s-]+/g, '_') === norm) return v;
    }
  }
  return null;
}

export function decodeGeohashBits(hash) {
  if (typeof hash !== 'string' || hash.length < 4 || hash.length > 9) return null;
  let latMin = -90, latMax = 90, lonMin = -180, lonMax = 180, isLon = true;
  for (const ch of hash.toLowerCase()) {
    const val = BASE32.indexOf(ch);
    if (val < 0) return null;
    for (let mask = 16; mask > 0; mask >>= 1) {
      if (isLon) {
        const mid = (lonMin + lonMax) / 2;
        if (val & mask) lonMin = mid; else lonMax = mid;
      } else {
        const mid = (latMin + latMax) / 2;
        if (val & mask) latMin = mid; else latMax = mid;
      }
      isLon = !isLon;
    }
  }
  return { lat: (latMin + latMax) / 2, lon: (lonMin + lonMax) / 2 };
}

export function inferCatchmentId(geohashOrOrigin = null, region = null, originRaw = null) {
  const cfg = getRegionConfig(region);
  const sem = resolveDirectionSemantics(cfg);
  let catchments = Array.isArray(sem.catchments) ? sem.catchments : [];
  if (catchments.length <= 1 && sem.corridors && typeof sem.corridors === 'object') {
    const ids = new Set();
    for (const cMeta of Object.values(sem.corridors)) {
      const cMap = cMeta?.catchments;
      if (Array.isArray(cMap)) cMap.forEach((it) => { const cid = String(it?.catchment_id || it?.id || '').trim().toLowerCase(); if (cid) ids.add(cid); });
      else if (cMap && typeof cMap === 'object') Object.keys(cMap).forEach((k) => ids.add(String(k).trim().toLowerCase()));
    }
    if (ids.size > 1) catchments = [...ids].map((id) => ({ id, label: id.replace(/_/g, ' ') }));
  }
  if (catchments.length <= 1) return sem.defaultCatchment || null;

  const tokenize = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().split(/\s+/).filter((t) => t.length >= 3 && !/^(and|the|city|area)$/.test(t));
  const matchText = (text) => {
    const clean = String(text || '').trim().toLowerCase();
    if (!clean) return null;
    const normId = clean.replace(/[\s-]+/g, '_');
    const exact = catchments.find((c) => { const cid = String(c?.id || '').trim().toLowerCase(); return cid && (cid === clean || cid === normId); });
    if (exact) return String(exact.id).trim().toLowerCase();
    const tokens = new Set(tokenize(clean));
    if (tokens.size === 0) return null;
    for (const c of catchments) {
      const cid = String(c?.id || '').trim().toLowerCase();
      if (cid && [...tokenize(cid), ...tokenize(c?.label || '')].some((t) => tokens.has(t))) return cid;
    }
    return null;
  };

  if (typeof originRaw === 'string' && originRaw.trim()) {
    const hit = matchText(originRaw);
    if (hit) return hit;
  }
  if (typeof geohashOrOrigin === 'string' && geohashOrOrigin.trim()) {
    const directHit = matchText(geohashOrOrigin);
    if (directHit) return directHit;
    const gh = geohashOrOrigin.trim().toLowerCase();
    const hubs = getRegionHubs(cfg);
    const exactHub = hubs.find((h) => h.geohash === gh || h.id === gh);
    if (exactHub) {
      const hubHit = matchText(`${exactHub.id} ${exactHub.label} ${exactHub.short}`);
      if (hubHit) return hubHit;
    }
    const pt = decodeGeohashBits(gh);
    if (pt && hubs.length > 0) {
      let bestHub = null, bestD2 = Infinity;
      const cosLat = Math.cos((pt.lat * Math.PI) / 180);
      for (const h of hubs) {
        if (!Number.isFinite(h.lat) || !Number.isFinite(h.lon)) continue;
        const d2 = (h.lat - pt.lat) ** 2 + ((h.lon - pt.lon) * cosLat) ** 2;
        if (d2 < bestD2) { bestD2 = d2; bestHub = h; }
      }
      if (bestHub && Math.sqrt(bestD2) * 111.32 <= 20) {
        const nearHit = matchText(`${bestHub.id} ${bestHub.label} ${bestHub.short}`);
        if (nearHit) return nearHit;
      }
    }
  }
  return sem.defaultCatchment || null;
}

export function getRegionCorridorMeta(corridorId = null, region = null, catchmentId = null) {
  const cfg = getRegionConfig(region);
  const fallbackCid =
    cfg?.primary_corridor ||
    (cfg?.region_id === 'co' ? 'I-70' : (cfg?.corridors?.[0] || Object.keys(cfg?.direction_semantics?.corridors || {})[0] || ''));
  const cid = String(corridorId || fallbackCid).trim().toUpperCase();
  const sem = cfg?.direction_semantics?.corridors?.[cid] || {};
  const extra = cfg?.corridor_meta?.[cid] || {};
  const resolvedCatchment = catchmentId ? (inferCatchmentId(catchmentId, cfg) || catchmentId) : null;
  const catchEntry =
    lookupCorridorCatchment(sem.catchments, resolvedCatchment) ||
    lookupCorridorCatchment(extra.catchments, resolvedCatchment);
  const landmarks = normalizeLandmarkList(cfg?.corridor_landmarks?.[cid]);
  const toCompass = String(catchEntry?.to_mountain || sem.to_mountain || extra.to_mountain || 'WB').toUpperCase();
  const fromCompass = String(catchEntry?.from_mountain || sem.from_mountain || extra.from_mountain || 'EB').toUpperCase();
  let toMpDesc = true;
  if (typeof catchEntry?.to_mountain_mp_descending === 'boolean') toMpDesc = catchEntry.to_mountain_mp_descending;
  else if (typeof extra.to_mountain_mp_descending === 'boolean') toMpDesc = extra.to_mountain_mp_descending;
  else if (typeof sem.to_mountain_mp_descending === 'boolean') toMpDesc = sem.to_mountain_mp_descending;
  else if (typeof cfg?.to_mountain_mp_descending === 'boolean') toMpDesc = cfg.to_mountain_mp_descending;
  else toMpDesc = toCompass === 'WB' || toCompass === 'SB';

  return {
    corridorId: cid,
    landmarks,
    to_mountain: toCompass,
    from_mountain: fromCompass,
    to_mountain_mp_descending: toMpDesc,
  };
}

export function resolveTripDirection(rawDir, region = null, corridorId = null, catchmentId = null) {
  if (typeof rawDir !== 'string') return null;
  const clean = rawDir.trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (!clean) return null;
  const cfg = getRegionConfig(region);
  const sem = resolveDirectionSemantics(cfg);

  if (TO_MOUNTAIN_TOKENS.has(clean)) return sem.toMountainKey;
  if (FROM_MOUNTAIN_TOKENS.has(clean)) return sem.fromMountainKey;

  const compass = COMPASS_TOKEN_MAP[clean];
  if (!compass) return null;

  const matchMeta = (meta) => {
    if (!meta) return null;
    if (compass === meta.to_mountain) return sem.toMountainKey;
    if (compass === meta.from_mountain) return sem.fromMountainKey;
    return null;
  };

  const primaryHit = matchMeta(getRegionCorridorMeta(corridorId, cfg, catchmentId));
  if (primaryHit) return primaryHit;

  if (corridorId && cfg?.primary_corridor && String(corridorId).trim().toUpperCase() !== String(cfg.primary_corridor).trim().toUpperCase()) {
    const trunkHit = matchMeta(getRegionCorridorMeta(cfg.primary_corridor, cfg, catchmentId));
    if (trunkHit) return trunkHit;
  }

  const allCorrIds = Object.keys(sem.corridors || {});
  if (allCorrIds.length > 0) {
    const intents = new Set();
    for (const cid of allCorrIds) {
      const hit = matchMeta(getRegionCorridorMeta(cid, cfg, catchmentId));
      if (hit) intents.add(hit);
    }
    if (intents.size === 1) return [...intents][0];
  }
  return null;
}

export function isToMountain(dir) {
  const clean = String(dir || '').trim().toLowerCase();
  return clean === 'wb' || clean === 'to_mountain' || clean === 'to-mountain' || clean === 'up';
}

export function isFromMountain(dir) {
  const clean = String(dir || '').trim().toLowerCase();
  return clean === 'eb' || clean === 'from_mountain' || clean === 'from-mountain' || clean === 'home';
}

export function flipDirection(dir, region = null) {
  const clean = String(dir || '').trim().toLowerCase();
  if (clean === 'to_mountain' || clean === 'to-mountain') return 'from_mountain';
  if (clean === 'from_mountain' || clean === 'from-mountain') return 'to_mountain';
  const sem = resolveDirectionSemantics(region);
  const resolved = resolveTripDirection(dir, region);
  if (resolved) return isToMountain(resolved) ? sem.fromMountainKey : sem.toMountainKey;
  if (clean === 'wb') return 'eb';
  if (clean === 'eb') return 'wb';
  return isToMountain(clean) ? sem.fromMountainKey : sem.toMountainKey;
}

export function resolveDirKey(container, dir) {
  if (!container || typeof container !== 'object') return null;
  if (container[dir] !== undefined && container[dir] !== null) return container[dir];
  const clean = String(dir || '').trim().toLowerCase();
  const alt =
    clean === 'wb'
      ? 'to_mountain'
      : clean === 'to_mountain'
        ? 'wb'
        : clean === 'eb'
          ? 'from_mountain'
          : clean === 'from_mountain'
            ? 'eb'
            : null;
  if (alt && container[alt] !== undefined && container[alt] !== null) return container[alt];
  return null;
}

export function resolveLiveCompass(
  liveMap,
  dir,
  winningCompass = null,
  corridorId = null,
  region = null,
  tripDirections = null,
) {
  if (!liveMap || typeof liveMap !== 'object') return null;
  const cleanDir = String(dir || '').trim().toLowerCase();
  const semantic = isToMountain(cleanDir)
    ? 'to_mountain'
    : isFromMountain(cleanDir)
      ? 'from_mountain'
      : null;
  const normCompass = typeof winningCompass === 'string' ? winningCompass.trim().toLowerCase() : '';

  const td =
    liveMap.trip_directions && typeof liveMap.trip_directions === 'object'
      ? liveMap.trip_directions
      : tripDirections && typeof tripDirections === 'object'
        ? tripDirections
        : null;
  if (td && semantic) {
    if (normCompass && td.catchments && typeof td.catchments === 'object') {
      for (const catchMap of Object.values(td.catchments)) {
        const ref = catchMap?.[semantic];
        const refCompass = typeof ref?.compass === 'string' ? ref.compass.trim().toLowerCase() : '';
        const refKey = typeof ref?.key === 'string' ? ref.key.trim().toLowerCase() : '';
        if (refCompass === normCompass && refKey && liveMap[refKey] !== undefined && liveMap[refKey] !== null) {
          return liveMap[refKey];
        }
      }
    }
    const rawRef = td[semantic];
    const tdKey =
      typeof rawRef === 'string'
        ? rawRef.trim().toLowerCase()
        : typeof rawRef?.key === 'string'
          ? rawRef.key.trim().toLowerCase()
          : '';
    if (tdKey && liveMap[tdKey] !== undefined && liveMap[tdKey] !== null) {
      return liveMap[tdKey];
    }
  }

  if (semantic && liveMap[semantic] !== undefined && liveMap[semantic] !== null) {
    return liveMap[semantic];
  }

  const hasWbOrEb =
    (liveMap.wb !== undefined && liveMap.wb !== null) ||
    (liveMap.eb !== undefined && liveMap.eb !== null);
  const hasNbOrSb =
    (liveMap.nb !== undefined && liveMap.nb !== null) ||
    (liveMap.sb !== undefined && liveMap.sb !== null);

  if (hasWbOrEb && !hasNbOrSb) {
    const meta = getRegionCorridorMeta(corridorId, region);
    const defaultToCompass = String(meta.to_mountain || '').trim().toLowerCase();
    const defaultFromCompass = String(meta.from_mountain || '').trim().toLowerCase();
    if (normCompass && defaultToCompass && defaultFromCompass && defaultToCompass !== defaultFromCompass) {
      if (normCompass === defaultToCompass && liveMap.wb !== undefined && liveMap.wb !== null) {
        return liveMap.wb;
      }
      if (normCompass === defaultFromCompass && liveMap.eb !== undefined && liveMap.eb !== null) {
        return liveMap.eb;
      }
    }
    if (semantic === 'to_mountain' && liveMap.wb !== undefined && liveMap.wb !== null) return liveMap.wb;
    if (semantic === 'from_mountain' && liveMap.eb !== undefined && liveMap.eb !== null) return liveMap.eb;
  }

  if (normCompass && liveMap[normCompass] !== undefined && liveMap[normCompass] !== null) {
    return liveMap[normCompass];
  }
  if (cleanDir && liveMap[cleanDir] !== undefined && liveMap[cleanDir] !== null) {
    return liveMap[cleanDir];
  }
  const meta = getRegionCorridorMeta(corridorId, region);
  const mappedCompass = (isToMountain(cleanDir) ? meta.to_mountain : meta.from_mountain).toLowerCase();
  if (mappedCompass && liveMap[mappedCompass] !== undefined && liveMap[mappedCompass] !== null) {
    return liveMap[mappedCompass];
  }
  return resolveDirKey(liveMap, cleanDir);
}

export function normalizeRegionId(raw) {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toLowerCase();
  if (!clean) return null;
  const mapped = REGION_ALIASES[clean] || clean;
  if (RESERVED_SUBDOMAINS.has(mapped)) return null;
  return /^[a-z]{2,8}$/.test(mapped) ? mapped : null;
}

export function resolveRegionBaseUrl(regionId, defaultBaseUrl = 'https://drive.ski') {
  const norm = normalizeRegionId(regionId);
  if (!norm) return defaultBaseUrl;
  if (norm === 'co') return 'https://drive.ski';
  return `https://${norm}.drive.ski`;
}

const BOOT_REGION_KEYS = [
  'hubs', 'coverage_bounds', 'resort_slugs', 'resort_aliases', 'default_geohash', 'corridors',
  'direction_semantics', 'default_resort', 'default_hub', 'default_hub_label', 'primary_corridor',
  'zip_ranges', 'zip_regex', 'state_codes', 'state_names', 'corridor_landmarks', 'corridor_meta',
  'operational_control_scheme',
];

export function hydrateBootRegion(rawBoot = null) {
  if (!rawBoot || typeof rawBoot !== 'object') return null;
  const nested = rawBoot.region && typeof rawBoot.region === 'object' ? rawBoot.region : null;
  const merged = nested ? { ...rawBoot, ...nested } : { ...rawBoot };
  for (const key of BOOT_REGION_KEYS) {
    if (merged[key] === undefined && rawBoot[key] !== undefined) merged[key] = rawBoot[key];
    else if (key === 'corridor_landmarks' && rawBoot[key] && typeof rawBoot[key] === 'object' && Object.keys(rawBoot[key]).length > 0 && (!merged[key] || Object.keys(merged[key]).length === 0)) {
      merged[key] = rawBoot[key];
    }
  }
  return setRegionConfig(merged, rawBoot.hubs || merged.hubs || null, rawBoot.resorts || merged.resorts || null);
}

if (typeof globalThis !== 'undefined' && globalThis.__dsRegion && typeof globalThis.__dsRegion === 'object') {
  hydrateBootRegion(globalThis.__dsRegion);
}
