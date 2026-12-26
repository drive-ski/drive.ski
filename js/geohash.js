/**
 * drive.ski - Pure Base32 Geohash & Anonymous Short-URL Codec
 *
 * Privacy invariant: 6-character geohashes represent an anonymous ~0.4 mi zone.
 * Street addresses never enter URLs or storage.
 */

import {
  decodeGeohashBits,
  encodeGeohashBits,
  getRegionDefaultGeohash,
  getRegionDefaultResort,
  getRegionResortAliases,
  getRegionResortSlugs,
  inferCatchmentId,
  isInRegionBounds,
  resolveDirectionSemantics,
  resolveTripDirection,
} from './core/region.js';

const BASE32 = '0123456789bcdefghjkmnpqrstuvwxyz';
const BASE32_MAP = Object.fromEntries(
  BASE32.split('').map((ch, idx) => [ch, idx]),
);

export const COLORADO_BOUNDS = Object.freeze({
  latMin: 36.5,
  latMax: 41.5,
  lonMin: -109.5,
  lonMax: -102.0,
});

export { isInRegionBounds, resolveTripDirection };

export function isValidGeohash(hash) {
  if (typeof hash !== 'string' || hash.length < 4 || hash.length > 9) return false;
  const low = hash.toLowerCase();
  for (let i = 0; i < low.length; i += 1) {
    if (BASE32_MAP[low[i]] === undefined) return false;
  }
  return true;
}

export function isInRegionGeohash(hash, region = null) {
  const pt = decodeGeohash(hash);
  return Boolean(pt && isInRegionBounds(pt.lat, pt.lon, region));
}

export function isInColoradoBounds(lat, lon) {
  return isInRegionBounds(lat, lon);
}

export function isInColoradoGeohash(hash) {
  return isInRegionGeohash(hash);
}

export function encodeGeohash(lat, lon, precision = 6) {
  return encodeGeohashBits(lat, lon, precision) || getRegionDefaultGeohash();
}

export function decodeGeohash(hash) {
  return decodeGeohashBits(hash);
}

export function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = Math.PI / 180;
  const dLat = (lat2 - lat1) * toRad;
  const dLon = (lon2 - lon1) * toRad;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
  return 6371.0 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

export function normalizeResortSlug(raw, validSlugs = null, region = null) {
  if (typeof raw !== 'string') return null;
  const slugs = validSlugs || getRegionResortSlugs(region);
  const aliases = getRegionResortAliases(region);
  const clean = raw.trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-');
  const mapped = aliases[clean] || clean;
  return slugs.has(mapped) ? mapped : null;
}

export function normalizeDirection(raw, region = null, corridorId = null, catchmentId = null) {
  return resolveTripDirection(raw, region, corridorId, catchmentId);
}

export function isValidIsoDate(raw) {
  if (typeof raw !== 'string') return false;
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

export function parseLatLonString(raw, region = null) {
  if (typeof raw !== 'string') return null;
  const m = raw.trim().match(/^(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)$/);
  if (!m) return null;
  const lat = Number(m[1]);
  const lon = Number(m[2]);
  if (!isInRegionBounds(lat, lon, region)) return null;
  return { lat, lon };
}

export function parseRouteUrl(search = '', hash = '', pathname = '', region = null) {
  const result = { resort: null, dir: null, geohash: null, date: null };

  const rawSearch = (search || '').replace(/^\?/, '').trim();
  if (rawSearch) {
    // Support positional short links even when attribution query parameters are
    // appended (e.g., `?breck/wb/9xj62t&utm_source=chatgpt.com` or
    // `?breck/wb/9xj62t/2026-12-07&utm_source=mcp`).
    const ampIdx = rawSearch.indexOf('&');
    const head = ampIdx === -1 ? rawSearch : rawSearch.slice(0, ampIdx).trim();
    if (head && !head.includes('=')) {
      assignPositional(head.split('/').filter(Boolean), result, region);
    }

    if (rawSearch.includes('=')) {
      const paramStr = head && !head.includes('=') && ampIdx !== -1
        ? rawSearch.slice(ampIdx + 1)
        : rawSearch;
      const params = new URLSearchParams(paramStr);
      const r = normalizeResortSlug(params.get('to') || params.get('resort') || params.get('r'), null, region);
      const g = (params.get('at') || params.get('z') || params.get('gh') || params.get('g') || '').toLowerCase();
      const validGeo = isInRegionGeohash(g, region) ? g.slice(0, 6) : null;
      const effectiveGeo = validGeo || result.geohash;
      const catchmentId = effectiveGeo ? inferCatchmentId(effectiveGeo, region) : null;
      const d = normalizeDirection(params.get('dir') || params.get('d'), region, null, catchmentId);
      const dt = params.get('date') || params.get('day') || '';
      if (r) result.resort = r;
      if (d) result.dir = d;
      if (validGeo) result.geohash = validGeo;
      if (isValidIsoDate(dt)) result.date = dt;
    }

    if (result.resort || result.dir || result.geohash || result.date) return result;
  }

  const rawHash = (hash || '').replace(/^#\/?/, '').trim();
  if (rawHash) {
    assignPositional(rawHash.split('/').filter(Boolean), result, region);
    if (result.resort || result.dir || result.geohash) return result;
  }

  const cleanPath = (pathname || '').replace(/^\/+|\/+$/g, '');
  if (cleanPath && !cleanPath.endsWith('.html')) {
    assignPositional(cleanPath.split('/').filter(Boolean), result, region);
  }
  return result;
}

function assignPositional(parts, out, region = null) {
  let rawDir = null;
  for (const part of parts) {
    if (!out.resort) {
      const slug = normalizeResortSlug(part, null, region);
      if (slug) {
        out.resort = slug;
        continue;
      }
    }
    if (!out.dir && !rawDir) {
      const dir = normalizeDirection(part, region);
      if (dir) {
        rawDir = part;
        out.dir = dir;
        continue;
      }
    }
    if (!out.date && isValidIsoDate(part)) {
      out.date = part;
      continue;
    }
    const low = part.toLowerCase();
    if (!out.geohash && isInRegionGeohash(low, region)) {
      out.geohash = low.slice(0, 6);
    }
  }
  if (rawDir && out.geohash) {
    const catchmentId = inferCatchmentId(out.geohash, region);
    const refined = normalizeDirection(rawDir, region, null, catchmentId);
    if (refined) out.dir = refined;
  }
}

export function hasOutOfRangeGeohashParam(search = '', hash = '', pathname = '', region = null) {
  const candidates = [];
  const rawSearch = (search || '').replace(/^\?/, '').trim();
  if (rawSearch) {
    const ampIdx = rawSearch.indexOf('&');
    const head = ampIdx === -1 ? rawSearch : rawSearch.slice(0, ampIdx).trim();
    if (head && !head.includes('=')) {
      for (const part of head.split('/').filter(Boolean)) {
        if (/\d/.test(part) && !isValidIsoDate(part)) candidates.push(part.toLowerCase());
      }
    }
    if (rawSearch.includes('=')) {
      const paramStr = head && !head.includes('=') && ampIdx !== -1
        ? rawSearch.slice(ampIdx + 1)
        : rawSearch;
      const params = new URLSearchParams(paramStr);
      const explicit = params.get('at') || params.get('z') || params.get('gh') || params.get('g') || '';
      if (explicit) candidates.push(explicit.trim().toLowerCase());
    }
  }
  const rawHash = (hash || '').replace(/^#\/?/, '').trim();
  if (rawHash) {
    for (const part of rawHash.split('/').filter(Boolean)) {
      if (/\d/.test(part) && !isValidIsoDate(part)) candidates.push(part.toLowerCase());
    }
  }
  const cleanPath = (pathname || '').replace(/^\/+|\/+$/g, '');
  if (cleanPath && !cleanPath.endsWith('.html')) {
    for (const part of cleanPath.split('/').filter(Boolean)) {
      if (/\d/.test(part) && !isValidIsoDate(part)) candidates.push(part.toLowerCase());
    }
  }
  return candidates.some((c) => isValidGeohash(c) && !isInRegionGeohash(c, region));
}

export function buildShortPath({ resort, dir, geohash, date = null, includeDate = false, region = null }) {
  const slug = normalizeResortSlug(resort, null, region) || getRegionDefaultResort(region);
  const sem = resolveDirectionSemantics(region);
  const zone = isInRegionGeohash(geohash, region) ? geohash.toLowerCase().slice(0, 6) : getRegionDefaultGeohash(region);
  const catchmentId = zone ? inferCatchmentId(zone, region) : null;
  const direction = normalizeDirection(dir, region, null, catchmentId) || sem.toMountainKey;
  const base = `?${slug}/${direction}/${zone}`;
  if (includeDate && isValidIsoDate(date)) {
    return `${base}/${date}`;
  }
  return base;
}
