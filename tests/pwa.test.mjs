import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_CO_REGION,
  KNOWN_REGIONS,
  flipDirection,
  getRegionConfig,
  getRegionCorridorMeta,
  hydrateBootRegion,
  inferCatchmentId,
  isFromMountain,
  isToMountain,
  normalizeRegionConfig,
  resetRegionConfig,
  resolveTripDirection,
  setRegionConfig,
} from '../js/core/region.js';
import {
  buildShortPath,
  normalizeDirection,
  parseRouteUrl,
} from '../js/geohash.js';
import { buildCorridorSegments } from '../js/sheets/corridor_ribbon.js';

const CA_REGION = {
  region_id: 'ca',
  name: 'California: Lake Tahoe & I-80 Donner Corridor',
  short_name: 'California · Tahoe',
  subdomain: 'ca.drive.ski',
  state_codes: ['CA', 'NV'],
  timezone: 'America/Los_Angeles',
  unit_system: 'imperial',
  coverage_bounds: { lat_min: 37.1, lat_max: 39.75, lon_min: -122.65, lon_max: -119.45 },
  zip_ranges: [[94000, 96199], [89400, 89799]],
  default_resort: 'palisades',
  default_hub: 'sacramento',
  primary_corridor: 'I-80',
  corridors: ['I-80', 'US-50', 'SR-89', 'SR-267', 'NV-431', 'NV-28', 'NV-50', 'NV-207'],
  resort_slugs: [
    'palisades', 'alpine', 'northstar', 'sugarbowl', 'boreal',
    'homewood', 'heavenly', 'sierra', 'mtrose', 'diamondpeak',
  ],
  resort_aliases: { 'palisades-tahoe': 'palisades', 'mt-rose': 'mtrose' },
  direction_semantics: {
    canonical_keys: ['to_mountain', 'from_mountain'],
    legacy_keys: {},
    default_catchment: 'west_slope',
    catchments: [
      { id: 'west_slope', label: 'Bay Area & Sacramento', default: true },
      { id: 'reno_carson', label: 'Reno & Carson City', default: false },
    ],
    corridors: {
      'I-80': {
        to_mountain: 'EB',
        from_mountain: 'WB',
        to_mountain_mp_descending: false,
        catchments: {
          west_slope: { to_mountain: 'EB', from_mountain: 'WB', to_mountain_mp_descending: false },
          reno_carson: { to_mountain: 'WB', from_mountain: 'EB', to_mountain_mp_descending: true },
        },
      },
      'US-50': {
        to_mountain: 'EB',
        from_mountain: 'WB',
        to_mountain_mp_descending: false,
        catchments: {
          west_slope: { to_mountain: 'EB', from_mountain: 'WB', to_mountain_mp_descending: false },
          reno_carson: { to_mountain: 'WB', from_mountain: 'EB', to_mountain_mp_descending: true },
        },
      },
      'SR-89': { to_mountain: 'SB', from_mountain: 'NB', to_mountain_mp_descending: true },
      'SR-267': { to_mountain: 'SB', from_mountain: 'NB', to_mountain_mp_descending: false },
      'NV-431': {
        to_mountain: 'WB',
        from_mountain: 'EB',
        to_mountain_mp_descending: true,
        catchments: {
          reno_carson: { to_mountain: 'WB', from_mountain: 'EB', to_mountain_mp_descending: true },
          west_slope: { to_mountain: 'EB', from_mountain: 'WB', to_mountain_mp_descending: false },
        },
      },
    },
  },
  corridor_landmarks: {
    'I-80': [
      { mp: 119, name: 'Auburn' },
      { mp: 148, name: 'Baxter', preferred_mid: true },
      { mp: 176, name: 'Donner Summit', preferred_mid: true },
      { mp: 185, name: 'Truckee' },
      { mp: 205, name: 'Stateline' },
    ],
    'US-50': [
      { mp: 46, name: 'Placerville' },
      { mp: 95, name: 'Echo Summit', preferred_mid: true },
      { mp: 107, name: 'South Lake Tahoe' },
    ],
  },
};

const CA_HUBS = [
  { id: 'sacramento', label: 'Sacramento', short: 'Sacramento', lat: 38.5816, lon: -121.4944, geohash: '9qce7r' },
  { id: 'san-francisco', label: 'San Francisco', short: 'SF', lat: 37.7749, lon: -122.4194, geohash: '9q8yyk' },
  { id: 'reno', label: 'Reno (RNO)', short: 'Reno', lat: 39.5296, lon: -119.8138, geohash: '9r4bcs' },
  { id: 'carson-city', label: 'Carson City', short: 'Carson City', lat: 39.1638, lon: -119.7674, geohash: '9qfyf9' },
  { id: 'truckee', label: 'Truckee', short: 'Truckee', lat: 39.3280, lon: -120.1833, geohash: '9qfx9p' },
];

test('Phase 3.5 C6: compass-direction polarity resolves per region, corridor, and catchment across region.js and geohash.js', () => {
  try {
    // 1. Colorado backward compatibility (I-70 WB = to_mountain, EB = from_mountain; US-285 SB = to_mountain)
    resetRegionConfig();
    assert.equal(resolveTripDirection('wb', DEFAULT_CO_REGION), 'wb');
    assert.equal(resolveTripDirection('west', DEFAULT_CO_REGION), 'wb');
    assert.equal(resolveTripDirection('westbound', DEFAULT_CO_REGION), 'wb');
    assert.equal(resolveTripDirection('eb', DEFAULT_CO_REGION), 'eb');
    assert.equal(resolveTripDirection('east', DEFAULT_CO_REGION), 'eb');
    assert.equal(resolveTripDirection('eastbound', DEFAULT_CO_REGION), 'eb');
    assert.equal(resolveTripDirection('sb', DEFAULT_CO_REGION, 'US-285'), 'wb');
    assert.equal(resolveTripDirection('nb', DEFAULT_CO_REGION, 'US-285'), 'eb');
    assert.equal(resolveTripDirection('to_mountain', DEFAULT_CO_REGION), 'wb');
    assert.equal(resolveTripDirection('up', DEFAULT_CO_REGION), 'wb');
    assert.equal(resolveTripDirection('going_up', DEFAULT_CO_REGION), 'wb');
    assert.equal(resolveTripDirection('inbound', DEFAULT_CO_REGION), 'wb');
    assert.equal(resolveTripDirection('to', DEFAULT_CO_REGION), 'wb');
    assert.equal(resolveTripDirection('from_mountain', DEFAULT_CO_REGION), 'eb');
    assert.equal(resolveTripDirection('home', DEFAULT_CO_REGION), 'eb');
    assert.equal(resolveTripDirection('going_home', DEFAULT_CO_REGION), 'eb');
    assert.equal(resolveTripDirection('return', DEFAULT_CO_REGION), 'eb');
    assert.equal(resolveTripDirection('outbound', DEFAULT_CO_REGION), 'eb');
    assert.equal(resolveTripDirection('from', DEFAULT_CO_REGION), 'eb');
    assert.equal(isToMountain(normalizeDirection('wb')), true);
    assert.equal(isFromMountain(normalizeDirection('eb')), true);
    assert.deepEqual(parseRouteUrl('?breck/wb/9xj64f'), {
      resort: 'breck', dir: 'wb', geohash: '9xj64f', date: null,
    });
    assert.deepEqual(parseRouteUrl('?breck/eastbound/9xj64f'), {
      resort: 'breck', dir: 'eb', geohash: '9xj64f', date: null,
    });

    // 2. California Tahoe (I-80 & US-50 west_slope: EB = to_mountain, WB = from_mountain)
    const caCfg = setRegionConfig(CA_REGION, CA_HUBS, null);
    for (const token of ['eb', 'east', 'eastbound', 'to_mountain', 'up', 'going_up', 'inbound', 'to']) {
      const resolved = resolveTripDirection(token, caCfg);
      assert.equal(resolved, 'to_mountain', `CA west_slope "${token}" must resolve to to_mountain`);
      assert.equal(isToMountain(resolved), true);
      assert.equal(normalizeDirection(token, caCfg), 'to_mountain');
    }
    for (const token of ['wb', 'west', 'westbound', 'from_mountain', 'home', 'going_home', 'return', 'outbound', 'from']) {
      const resolved = resolveTripDirection(token, caCfg);
      assert.equal(resolved, 'from_mountain', `CA west_slope "${token}" must resolve to from_mountain`);
      assert.equal(isFromMountain(resolved), true);
      assert.equal(normalizeDirection(token, caCfg), 'from_mountain');
    }
    assert.equal(resolveTripDirection('eb', caCfg, 'US-50'), 'to_mountain');
    assert.equal(resolveTripDirection('wb', caCfg, 'US-50'), 'from_mountain');
    assert.equal(resolveTripDirection('sb', caCfg, 'SR-89'), 'to_mountain');
    assert.equal(resolveTripDirection('nb', caCfg, 'SR-89'), 'from_mountain');
    assert.equal(resolveTripDirection('eb', caCfg, 'SR-89'), 'to_mountain', 'SR-89 spur falls back to I-80 trunk EB = to_mountain');
    assert.equal(resolveTripDirection('wb', caCfg, 'NV-431'), 'to_mountain');
    assert.equal(flipDirection('eb', caCfg), 'from_mountain');
    assert.equal(flipDirection('wb', caCfg), 'to_mountain');

    // 3. Reno catchment (I-80 & US-50 reno_carson: WB = to_mountain, EB = from_mountain)
    assert.equal(inferCatchmentId('9r4bcs', caCfg), 'reno_carson');
    assert.equal(inferCatchmentId('9qce7r', caCfg), 'west_slope');
    assert.equal(inferCatchmentId(null, caCfg, 'Reno, NV'), 'reno_carson');
    assert.equal(inferCatchmentId(null, caCfg, 'Carson City'), 'reno_carson');
    assert.equal(inferCatchmentId('9qfx9p', caCfg), 'west_slope', 'Truckee must not false-match reno_carson');

    assert.equal(resolveTripDirection('wb', caCfg, 'I-80', 'reno_carson'), 'to_mountain');
    assert.equal(resolveTripDirection('westbound', caCfg, 'I-80', 'reno'), 'to_mountain');
    assert.equal(resolveTripDirection('eb', caCfg, 'I-80', 'reno_carson'), 'from_mountain');
    assert.equal(resolveTripDirection('wb', caCfg, 'US-50', 'reno_carson'), 'to_mountain');
    assert.equal(resolveTripDirection('wb', caCfg, 'SR-89', 'reno_carson'), 'to_mountain');

    // 4. URL codec round-trip idempotency on CA (eb -> to_mountain, Reno wb -> to_mountain)
    const sacParsed = parseRouteUrl('?palisades/eb/9qce7r', '', '', caCfg);
    assert.deepEqual(sacParsed, { resort: 'palisades', dir: 'to_mountain', geohash: '9qce7r', date: null });
    const sacBuilt = buildShortPath({ resort: 'palisades', dir: 'eastbound', geohash: '9qce7r', region: caCfg });
    assert.equal(sacBuilt, '?palisades/to_mountain/9qce7r');
    assert.deepEqual(parseRouteUrl(sacBuilt, '', '', caCfg), sacParsed, 'CA short path must be round-trip idempotent');

    const sacHome = parseRouteUrl('?to=heavenly&dir=westbound&at=9qce7r', '', '', caCfg);
    assert.deepEqual(sacHome, { resort: 'heavenly', dir: 'from_mountain', geohash: '9qce7r', date: null });

    const renoParsed = parseRouteUrl('?palisades/wb/9r4bcs', '', '', caCfg);
    assert.deepEqual(renoParsed, { resort: 'palisades', dir: 'to_mountain', geohash: '9r4bcs', date: null });
    const renoQuery = parseRouteUrl('?to=palisades&dir=wb&at=9r4bcs', '', '', caCfg);
    assert.deepEqual(renoQuery, { resort: 'palisades', dir: 'to_mountain', geohash: '9r4bcs', date: null });
    const renoHybrid = parseRouteUrl('?palisades/9r4bcs&dir=wb', '', '', caCfg);
    assert.deepEqual(renoHybrid, { resort: 'palisades', dir: 'to_mountain', geohash: '9r4bcs', date: null });
  } finally {
    resetRegionConfig();
  }
});

test('Phase 3.5 H5: window.__dsRegion corridor_landmarks hydrate and survive index.json updates with zero I-70 landmark leaks', () => {
  const prevBoot = globalThis.__dsRegion;
  try {
    // 1. Hydrate CA from window.__dsRegion with lowercase landmark keys too
    globalThis.__dsRegion = {
      region: {
        region_id: 'ca',
        name: CA_REGION.name,
        short_name: CA_REGION.short_name,
        primary_corridor: 'I-80',
        corridors: CA_REGION.corridors,
        direction_semantics: CA_REGION.direction_semantics,
      },
      hubs: CA_HUBS,
      corridor_landmarks: {
        'i-80': CA_REGION.corridor_landmarks['I-80'],
        'us-50': CA_REGION.corridor_landmarks['US-50'],
      },
    };
    hydrateBootRegion(globalThis.__dsRegion);
    assert.equal(getRegionCorridorMeta('I-80').landmarks.length, 5);
    assert.equal(getRegionCorridorMeta('US-50').landmarks.length, 3);

    // 2. Subsequent api/v1/index.json call without corridor_landmarks must preserve CA boot landmarks
    setRegionConfig(
      {
        region_id: 'ca',
        name: CA_REGION.name,
        short_name: CA_REGION.short_name,
        primary_corridor: 'I-80',
        corridors: CA_REGION.corridors,
        direction_semantics: CA_REGION.direction_semantics,
      },
      CA_HUBS,
      null,
    );
    assert.equal(getRegionConfig().corridor_landmarks['I-80'].length, 5);
    assert.equal(normalizeRegionConfig({ region_id: 'ca', primary_corridor: 'I-80' }).corridor_landmarks['I-80'].length, 5);

    // 2b. Empty {} or null corridor_landmarks in index.json must never clobber boot landmarks
    setRegionConfig({ region_id: 'ca', primary_corridor: 'I-80', direction_semantics: CA_REGION.direction_semantics, corridor_landmarks: {} }, CA_HUBS, null);
    assert.equal(getRegionConfig().corridor_landmarks['I-80'].length, 5);
    setRegionConfig({ region_id: 'ca', primary_corridor: 'I-80', direction_semantics: CA_REGION.direction_semantics, corridor_landmarks: null }, CA_HUBS, null);
    assert.equal(getRegionConfig().corridor_landmarks['I-80'].length, 5);

    // 3. Corridor ribbon on CA I-80 uses Auburn / Donner Summit / Truckee, never CO I-70 landmarks
    const coLandmarkRe = /Floyd Hill|Eisenhower|Silverthorne|Idaho Springs|Georgetown|C-470|Vail Pass|Copper/i;
    const i80Seg = buildCorridorSegments(
      {
        status: 'SLOW',
        coverage_pct: 92,
        freshness_s: 45,
        worst_stretches: [
          { mp_from: 119, mp_to: 165, status: 'FLOWING', mean_speed_mph: 60, min_speed_mph: 55 },
          { mp_from: 165, mp_to: 185, status: 'SLOW', mean_speed_mph: 28, min_speed_mph: 18 },
        ],
      },
      { slug: 'sugarbowl', short: 'Sugar Bowl', corridorId: 'I-80' },
      'to_mountain',
    );
    assert.equal(i80Seg.unmeasured, false);
    assert.equal(i80Seg.corridorId, 'I-80');
    assert.equal(i80Seg.routeKey, 'corridor_i80');
    assert.match(i80Seg.leftLabel, /Auburn \(MP 119\)/);
    assert.match(i80Seg.rightLabel, /Truckee \(MP 185\)/);
    assert.equal(i80Seg.midLabel, 'Baxter');
    assert.doesNotMatch(JSON.stringify(i80Seg), coLandmarkRe);

    // 4. CA US-50 uses Placerville / Echo Summit / South Lake Tahoe
    const us50Seg = buildCorridorSegments(
      {
        status: 'SLOW',
        coverage_pct: 88,
        freshness_s: 60,
        worst_stretches: [
          { mp_from: 46, mp_to: 90, status: 'FLOWING', mean_speed_mph: 55, min_speed_mph: 50 },
          { mp_from: 90, mp_to: 107, status: 'SLOW', mean_speed_mph: 26, min_speed_mph: 16 },
        ],
      },
      { slug: 'heavenly', short: 'Heavenly', corridorId: 'US-50' },
      'to_mountain',
    );
    assert.match(us50Seg.leftLabel, /Placerville \(MP 46\)/);
    assert.match(us50Seg.rightLabel, /South Lake Tahoe \(MP 107\)/);
    assert.doesNotMatch(JSON.stringify(us50Seg), coLandmarkRe);

    // 5. CA corridor WITHOUT configured landmarks (SR-267) falls back to MP labels, NEVER CO I-70 landmarks
    const sr267Seg = buildCorridorSegments(
      {
        status: 'SLOW',
        coverage_pct: 80,
        freshness_s: 60,
        worst_stretches: [{ mp_from: 1, mp_to: 12, status: 'SLOW', mean_speed_mph: 25, min_speed_mph: 18 }],
      },
      { slug: 'northstar', short: 'Northstar', corridorId: 'SR-267' },
      'to_mountain',
    );
    assert.equal(sr267Seg.leftLabel, 'MP 1');
    assert.equal(sr267Seg.rightLabel, 'MP 12');
    assert.equal(sr267Seg.midLabel, '');
    assert.doesNotMatch(JSON.stringify(sr267Seg), coLandmarkRe);

    // 6. KNOWN_REGIONS registry includes CO + CA metadata cleanly
    assert.deepEqual(Object.keys(KNOWN_REGIONS), ['co', 'ca']);
    assert.equal(KNOWN_REGIONS.co.host, 'https://drive.ski');
    assert.equal(KNOWN_REGIONS.ca.host, 'https://ca.drive.ski');
    assert.equal(KNOWN_REGIONS.ca.resorts.length, 10);
  } finally {
    if (prevBoot === undefined) delete globalThis.__dsRegion;
    else globalThis.__dsRegion = prevBoot;
    resetRegionConfig();
  }
});
