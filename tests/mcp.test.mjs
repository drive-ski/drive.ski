import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildDepartureSummaryMcp,
  buildDriveBreakdownMcp,
  buildPastMissExplanationMcp,
} from '../mcp/summary.mjs';
import {
  buildShortUrl,
  inferMcpRegionFromArgs,
  inferRegionForCorridor,
  inferRegionForOrigin,
  inferRegionForResort,
  resolveMcpCorridor,
  resolveServerBaseUrl,
} from '../mcp/args.mjs';
import {
  protocolHeadersForPost,
  readBoundedText,
} from '../mcp/http.mjs';
import {
  MAX_MCP_BATCH,
  MAX_MCP_BYTES,
  TOOL_DEFINITIONS,
  handleMcpRequest,
  negotiateProtocolVersion,
  resolveMcpArriveBy,
  resolveMcpDate,
  resolveMcpDirection,
  resolveMcpResortSlug,
} from '../mcp/tools.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MANIFEST = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp', 'manifest.json'), 'utf8'));
const TOOL_SCHEMA_BY_NAME = Object.fromEntries(MANIFEST.tools.map((t) => [t.name, t.outputSchema]));
const TEXT_ENCODER = new TextEncoder();

function byteLen(obj) {
  return TEXT_ENCODER.encode(typeof obj === 'string' ? obj : JSON.stringify(obj)).byteLength;
}

/**
 * Lightweight recursive JSON Schema validator for 1-to-1 outputSchema parity.
 */
function validateJsonSchema(schema, value, p = '$') {
  assert.ok(schema && typeof schema === 'object', `${p}: missing schema`);

  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? schema.type : [schema.type];
    const matches = allowed.some((t) => {
      if (t === 'null') return value === null;
      if (t === 'array') return Array.isArray(value);
      if (t === 'object') return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
      if (t === 'integer') return typeof value === 'number' && Number.isInteger(value);
      if (t === 'number') return typeof value === 'number' && Number.isFinite(value);
      if (t === 'string') return typeof value === 'string';
      if (t === 'boolean') return typeof value === 'boolean';
      return false;
    });
    assert.ok(matches, `${p}: expected type ${allowed.join('|')}, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value} (${JSON.stringify(value)})`);
  }

  if (schema.enum !== undefined) {
    assert.ok(schema.enum.includes(value), `${p}: value ${JSON.stringify(value)} not in enum ${JSON.stringify(schema.enum)}`);
  }

  if (typeof value === 'number') {
    if (schema.minimum !== undefined) assert.ok(value >= schema.minimum, `${p}: ${value} < minimum ${schema.minimum}`);
    if (schema.maximum !== undefined) assert.ok(value <= schema.maximum, `${p}: ${value} > maximum ${schema.maximum}`);
  }

  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      validateJsonSchema(schema.items, value[i], `${p}[${i}]`);
    }
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const props = schema.properties || {};
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        assert.ok(Object.prototype.hasOwnProperty.call(value, reqKey), `${p}: missing required key "${reqKey}"`);
      }
    }
    for (const [k, v] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(props, k)) {
        validateJsonSchema(props[k], v, `${p}.${k}`);
      } else if (schema.additionalProperties === false) {
        assert.fail(`${p}: unexpected additional property "${k}"`);
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        validateJsonSchema(schema.additionalProperties, v, `${p}.${k}`);
      }
    }
  }
}

const CORRIDOR_KEY_RE = /^(I|US|CO|CA|SR|NV|UT|WA|OR|WY|MT)-\d+$/;

function assertPureSnakeCase(val, p = '$') {
  if (Array.isArray(val)) {
    val.forEach((v, i) => assertPureSnakeCase(v, `${p}[${i}]`));
    return;
  }
  if (val && typeof val === 'object') {
    for (const [k, v] of Object.entries(val)) {
      if (!CORRIDOR_KEY_RE.test(k)) {
        assert.match(k, /^[a-z0-9_]+$/, `${p}.${k}: key must be pure snake_case`);
      }
      assertPureSnakeCase(v, `${p}.${k}`);
    }
  }
}

function assertToolResultContract(toolName, rpcReply) {
  assert.equal(rpcReply.result.isError, false, `${toolName}: unexpected isError: ${rpcReply.result?.content?.[0]?.text}`);
  assert.ok(rpcReply.result.structuredContent, `${toolName}: missing structuredContent`);
  const text = rpcReply.result.content[0].text;
  const minified = JSON.stringify(rpcReply.result.structuredContent);
  assert.equal(text, minified, `${toolName}: content[0].text must be minified JSON matching structuredContent`);
  assertPureSnakeCase(rpcReply.result.structuredContent);
  validateJsonSchema(TOOL_SCHEMA_BY_NAME[toolName], rpcReply.result.structuredContent, toolName);
  return rpcReply.result.structuredContent;
}

function assertToolErrorContract(rpcReply, pattern) {
  assert.equal(rpcReply.result.isError, true);
  assert.equal(Object.prototype.hasOwnProperty.call(rpcReply.result, 'structuredContent'), false, 'isError: true must omit structuredContent');
  assert.match(rpcReply.result.content[0].text, pattern);
}

function buildCompareFixture() {
  const specs = [
    { slug: 'breck', name: 'Breckenridge', short: 'Breck', cid: 'I-70', passes: ['epic'], town: true, open: '08:55', close: '16:00', q: 'high', cav: '', baseS: 5100, d: 18, cf: 84, st: 'SLOW' },
    { slug: 'keystone', name: 'Keystone', short: 'Keystone', cid: 'I-70', passes: ['epic'], town: true, open: '08:30', close: '16:00', q: 'high', cav: '', baseS: 4500, d: 12, cf: 86, st: 'SLOW' },
    { slug: 'vail', name: 'Vail', short: 'Vail', cid: 'I-70', passes: ['epic'], town: true, open: '08:30', close: '16:00', q: 'high', cav: '', baseS: 6100, d: 22, cf: 83, st: 'SLOW' },
    { slug: 'bc', name: 'Beaver Creek', short: 'Beaver Creek', cid: 'I-70', passes: ['epic'], town: true, open: '08:30', close: '16:00', q: 'high', cav: '', baseS: 6600, d: 24, cf: 81, st: 'SLOW' },
    { slug: 'copper', name: 'Copper Mountain', short: 'Copper', cid: 'I-70', passes: ['ikon'], town: true, open: '09:00', close: '16:00', q: 'high', cav: '', baseS: 4650, d: 14, cf: 85, st: 'SLOW' },
    { slug: 'abasin', name: 'Arapahoe Basin', short: 'A-Basin', cid: 'US-6', passes: ['ikon'], town: false, open: '08:30', close: '16:00', q: 'high', cav: '', baseS: 4200, d: 10, cf: 82, st: 'SLOW' },
    { slug: 'wp', name: 'Winter Park', short: 'Winter Park', cid: 'US-40', passes: ['ikon'], town: true, open: '09:00', close: '16:00', q: 'high', cav: '', baseS: 4300, d: 8, cf: 80, st: 'FLOWING' },
    { slug: 'eldora', name: 'Eldora', short: 'Eldora', cid: 'CO-119', passes: ['ikon'], town: false, open: '09:00', close: '16:00', q: 'medium', cav: 'Secondary canyon estimated from cam CV and transit probes.', baseS: 2700, d: 4, cf: 68, st: 'FLOWING' },
    { slug: 'loveland', name: 'Loveland', short: 'Loveland', cid: 'I-70', passes: ['independent'], town: false, open: '09:00', close: '16:00', q: 'high', cav: '', baseS: 3400, d: 6, cf: 88, st: 'FLOWING' },
  ];
  const resorts = {};
  const day0Resorts = {};
  const day1Resorts = {};
  for (const s of specs) {
    resorts[s.slug] = {
      slug: s.slug,
      name: s.name,
      short: s.short,
      corridor_id: s.cid,
      passes: s.passes,
      resort_type: s.town ? 'destination_town' : 'day_area',
      has_evening_town: s.town,
      lift_open: s.open,
      lift_close: s.close,
      data_quality: s.q,
      caveat: s.cav,
      live_corridor_status: { wb: s.st, eb: 'FLOWING' },
      routes: {
        g_i70_morrison: 'I-70 Floyd Hill',
        g_us6_golden: 'US-6 Clear Creek',
      },
    };
    const mkSlots = (pastFlag) => ({
      wb: {
        g_i70_morrison: [
          [6, s.baseS + 300, s.baseS, s.baseS + 800, s.d + 6, 0, s.cf, pastFlag],
          [7, s.baseS, s.baseS - 200, s.baseS + 450, s.d, 0, s.cf, pastFlag],
          [8, s.baseS + 400, s.baseS + 100, s.baseS + 900, s.d + 8, 0, s.cf, pastFlag],
        ],
        g_us6_golden: [
          [6, s.baseS + 360, s.baseS + 60, s.baseS + 860, s.d + 6, 0, s.cf, pastFlag],
          [7, s.baseS + 60, s.baseS - 140, s.baseS + 510, s.d, 0, s.cf, pastFlag],
          [8, s.baseS + 460, s.baseS + 160, s.baseS + 960, s.d + 8, 0, s.cf, pastFlag],
        ],
      },
      eb: {
        g_i70_morrison: [
          [14, s.baseS, s.baseS - 200, s.baseS + 400, 8, 0, s.cf, 0],
          [16, s.baseS + 900, s.baseS + 400, s.baseS + 1500, 24, 0, s.cf, 0],
          ...(s.town ? [[18, s.baseS + 200, s.baseS, s.baseS + 500, 6, 0, s.cf, 0]] : []),
        ],
      },
    });
    day0Resorts[s.slug] = mkSlots(1);
    day1Resorts[s.slug] = mkSlots(0);
  }
  return {
    schema_version: '2.1',
    generated_at_utc: '2026-12-06T05:15:00Z',
    local_time: '2026-12-05 22:15 MST',
    timezone: 'America/Denver',
    pass_season: '2026-27',
    tuple_fields: ['h', 'm_s', 'lo_s', 'hi_s', 'd_m', 'cl', 'cf', 'past'],
    valid_dates: ['2026-12-05', '2026-12-06'],
    resorts,
    days: [
      { date: '2026-12-05', day_label: 'Sat Dec 05', day_kind: 'weekend', horizon_days: 0, is_holiday: false, resorts: day0Resorts },
      { date: '2026-12-06', day_label: 'Sun Dec 06', day_kind: 'weekend', horizon_days: 1, is_holiday: false, resorts: day1Resorts },
    ],
  };
}

function makeFixtureServer({ omitLive = false, liveStatus = 200 } = {}) {
  const requestsSeen = [];
  const fixtures = {
    '/api/v1/index.json': {
      schema_version: '2.1',
      generated_at_utc: '2026-12-06T05:15:00Z',
      local_time: '2026-12-05 22:15 MST',
      endpoints: {
        live: 'https://drive.ski/api/v1/live.json',
        compare: 'https://drive.ski/api/v1/compare.json',
      },
      hubs: [{ id: 'denver', label: 'Denver' }, { id: 'boulder', label: 'Boulder' }],
      resorts: [
        { slug: 'breck', name: 'Breckenridge', corridor_id: 'I-70', lift_open: '08:55', lift_close: '16:00', data_quality: 'high', resort_type: 'destination_town', passes: ['epic'], pass_season: '2026-27' },
        { slug: 'eldora', name: 'Eldora', corridor_id: 'CO-119', lift_open: '09:00', lift_close: '16:00', data_quality: 'low_unmeasured', resort_type: 'day_area', passes: ['ikon'], pass_season: '2026-27' },
      ],
      corridor_status_summary: { 'I-70': { wb_status: 'SLOW', wb_coverage_pct: 96.0 } },
    },
    '/api/v1/live.json': {
      schema_version: '2.1',
      generated_at_utc: '2026-12-06T05:15:00Z',
      local_time: '2026-12-05 22:15 MST',
      timezone: 'America/Denver',
      corridors: {
        'I-70': {
          wb: {
            status: 'SLOW',
            mean_mph: 44.0,
            coverage_pct: 96.0,
            traction_law_summary: 'Passenger Vehicle Traction Law (Code 15) active: AWD/4WD or winter tires with 3/16 in tread required.',
            chain_law_summary: null,
            mexl_status: 'MEXL Closed',
          },
          eb: { status: 'FLOWING', mean_mph: 58.0, coverage_pct: 92.0, traction_law_summary: null, chain_law_summary: null, mexl_status: 'MEXL Open' },
        },
        'CO-119': { wb: { status: 'NO_DATA', coverage_pct: 0.0 }, eb: { status: 'NO_DATA', coverage_pct: 0.0 } },
      },
      active_alerts: [{ event: 'Winter Storm Warning', headline: 'Warning until 11 AM' }],
    },
    '/api/v1/compare.json': buildCompareFixture(),
    '/api/v1/receipts.json': {
      schema_version: '2.1',
      generated_at_utc: '2026-12-06T05:15:00Z',
      local_time: '2026-12-05 22:15 MST',
      summary: { graded_count: 8, pending_count: 4, mae_min: 7.5, within_15m_pct: 100.0 },
      horizon_summary: { morning_of: { mae_min: 6.2, count: 5 } },
      closure_scorecard: { true_positives: 1, false_positives: 0 },
      baseline_benchmark: { is_underpowered: true, drive_ski_refinement_gain: '-4.2 min' },
      self_improvement: { model_rev: 'abc123' },
      daily_summaries: Array.from({ length: 8 }, (_, i) => ({
        date: `2026-12-0${(i % 6) + 1}`,
        label: `I-70 WB -> Breck #${i + 1}`,
        sentence: 'Called 1h20m, drove 1h15m (-5m)',
        horizon: 'morning_of',
        extra_verbose_blob: 'x'.repeat(200),
      })),
      pending_calls: Array.from({ length: 6 }, (_, i) => ({
        target_date: '2026-12-06',
        label: `Pending #${i + 1}`,
        horizon: 'night_before',
        best_window: '6:00 AM - 7:00 AM',
        predicted_trunk_human: '1h12m',
        confidence: 78,
        verdict: 'GO',
        extra_field: 'y'.repeat(120),
      })),
      graded_receipts: Array.from({ length: 8 }, (_, i) => ({
        target_date: '2026-12-05',
        label: `Graded #${i + 1}`,
        horizon: 'morning_of',
        best_window: '7:00 AM - 8:00 AM',
        predicted_trunk_s: 4800,
        predicted_trunk_human: '1h20m',
        actual_trunk_s: 4500,
        actual_trunk_human: '1h15m',
        error_min: -5.0,
        hit_within_15m: true,
        predicted_closed: false,
        actual_closed: false,
        confidence: 80,
        postmortem: {
          cause_code: 'ON_TARGET',
          explanation: 'Long detailed explanation '.repeat(20),
          tuning_action: 'Long tuning action '.repeat(15),
        },
      })),
      hourly_postmortems: Array.from({ length: 20 }, (_, i) => ({
        date: '2026-12-05',
        hour: 6 + (i % 10),
        corridor: 'I-70',
        explanation: 'Hourly diagnostic detail '.repeat(30),
      })),
    },
    '/api/v1/feeders.json': {
      schema_version: '2.0',
      bounds: { lat_min: 39.5, lat_max: 40.1, lon_min: -105.3, lon_max: -104.8, step_deg: 0.6, rows: 2, cols: 2 },
      gateways: [
        { id: 'g_i70_morrison', short: 'I-70 Floyd Hill' },
        { id: 'g_us6_golden', short: 'US-6 Clear Creek' },
      ],
      places: [
        { id: 'boulder', label: 'Boulder', lat: 40.015, lon: -105.2705 },
        { id: 'denver', label: 'Denver', lat: 39.7392, lon: -104.9903 },
      ],
      dur_min: [20, 26, 22, 28, 32, 22, 20, 26],
      dist_km: [24, 30, 26, 32, 36, 24, 24, 30],
    },
    '/api/v1/places.json': {
      schema_version: '2.0',
      count: 3,
      p: [
        ['Arvada', 'City', '9xj4x5'],
        ['Golden', 'City', '9xj4jt'],
        ['80302', 'Boulder ZIP', '9xj5sk'],
      ],
    },
    '/api/v1/resorts/breck.json': {
      schema_version: '2.1',
      generated_at_utc: '2026-12-06T05:15:00Z',
      local_time: '2026-12-05 22:15 MST',
      resort: {
        slug: 'breck',
        name: 'Breckenridge',
        short: 'Breck',
        corridor_id: 'I-70',
        lift_open: '08:55',
        lift_close: '16:00',
        has_evening_town: true,
        passes: ['epic'],
        pass_season: '2026-27',
        data_provenance: { data_quality: 'high', caveat: '' },
      },
      live_corridor: {
        wb: {
          status: 'SLOW',
          has_closure: false,
          mean_mph: 44.0,
          coverage_pct: 96.0,
          traction_law_summary: 'Code 15 Passenger Vehicle Traction Law active on I-70 WB.',
          chain_law_summary: null,
          mexl_status: 'MEXL Closed',
        },
        eb: {
          status: 'FLOWING',
          has_closure: false,
          mean_mph: 58.0,
          coverage_pct: 92.0,
          traction_law_summary: null,
          chain_law_summary: null,
          mexl_status: 'MEXL Open',
        },
      },
      active_alerts: [{ event: 'Winter Storm Warning', headline: 'Warning until 11 AM', severity: 'Severe', onset: '2026-12-06T04:00:00-07:00', ends: '2026-12-06T11:00:00-07:00' }],
      route_days: [
        {
          date: '2026-12-05',
          day_label: 'Sat Dec 05',
          horizon_days: 0,
          day_kind: 'weekend',
          is_holiday: false,
          wb: {
            g_i70_morrison: {
              route: 'I-70 Floyd Hill',
              dist_m: 100000,
              hours: [{ h: 6, m_s: 6000, lo_s: 5700, hi_s: 6400, d_m: 30, st: 'CONGESTED', cl: false, cf: 85, sn: 2, tc: -8, r: 'peak', past: true, act_s: 5820 }],
            },
          },
          eb: {},
        },
        {
          date: '2026-12-06',
          day_label: 'Sun Dec 06',
          horizon_days: 1,
          day_kind: 'weekend',
          is_holiday: false,
          wb: {
            g_i70_morrison: {
              route: 'I-70 Floyd Hill',
              dist_m: 100000,
              hours: [
                { h: 5, m_s: 4800, lo_s: 4500, hi_s: 5200, d_m: 6, st: 'OPEN', cl: false, cf: 84, sn: 1, tc: -10, r: 'early clear', attr: { t: 4, w: 2, l: 0 }, past: false },
                { h: 6, m_s: 6000, lo_s: 5600, hi_s: 6900, d_m: 30, st: 'CONGESTED', cl: false, cf: 82, sn: 3, tc: -9, r: 'snow', attr: { t: 18, w: 12, l: 0 }, past: false },
                { h: 7, m_s: 5400, lo_s: 5100, hi_s: 6000, d_m: 15, st: 'SLOW', cl: false, cf: 82, sn: 1, tc: -8, r: 'snow', attr: { t: 10, w: 5, l: 0 }, past: false },
                { h: 8, m_s: 5100, lo_s: 4800, hi_s: 5600, d_m: 10, st: 'SLOW', cl: false, cf: 83, sn: 0.5, tc: -7, r: 'easing', attr: { t: 8, w: 2, l: 0 }, past: false },
              ],
            },
            g_us6_golden: {
              route: 'US-6 Clear Creek',
              dist_m: 98000,
              hours: [
                { h: 5, m_s: 4860, lo_s: 4560, hi_s: 5260, d_m: 6, st: 'OPEN', cl: false, cf: 84, sn: 1, tc: -10, r: 'early clear', past: false },
                { h: 6, m_s: 6060, lo_s: 5660, hi_s: 6960, d_m: 29, st: 'CONGESTED', cl: false, cf: 82, sn: 3, tc: -9, r: 'snow', past: false },
                { h: 7, m_s: 5460, lo_s: 5160, hi_s: 6060, d_m: 14, st: 'SLOW', cl: false, cf: 82, sn: 1, tc: -8, r: 'snow', past: false },
                { h: 8, m_s: 5160, lo_s: 4860, hi_s: 5660, d_m: 10, st: 'SLOW', cl: false, cf: 83, sn: 0.5, tc: -7, r: 'easing', past: false },
              ],
            },
          },
          eb: {
            g_i70_morrison: {
              route: 'I-70 Floyd Hill',
              dist_m: 100000,
              hours: [
                { h: 14, m_s: 4800, lo_s: 4500, hi_s: 5300, d_m: 10, st: 'SLOW', cl: false, cf: 82, sn: 0, tc: -4, r: 'early exodus', past: false },
                { h: 16, m_s: 6600, lo_s: 6000, hi_s: 7400, d_m: 38, st: 'CONGESTED', cl: false, cf: 80, sn: 0, tc: -5, r: 'peak return', past: false },
                { h: 18, m_s: 5100, lo_s: 4800, hi_s: 5600, d_m: 14, st: 'SLOW', cl: false, cf: 82, sn: 0, tc: -7, r: 'easing', past: false },
              ],
            },
          },
        },
      ],
    },
  };

  if (omitLive) delete fixtures['/api/v1/live.json'];

  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const pathname = (req.url || '/').split('?')[0];
      requestsSeen.push(pathname);
      if (pathname === '/api/v1/live.json' && liveStatus !== 200) {
        res.statusCode = liveStatus;
        res.end('Upstream error');
        return;
      }
      const payload = fixtures[pathname];
      if (!payload) {
        res.statusCode = 404;
        res.end('Not Found');
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(payload));
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}`, requestsSeen });
    });
  });
}

test('stdio MCP server handles 2025-06-18 negotiation, tools/list, and all 5 tools with 1-to-1 outputSchema parity', async () => {
  const { server, baseUrl } = await makeFixtureServer();
  try {
    const child = spawn(process.execPath, [path.join(ROOT, 'mcp', 'server.mjs')], {
      env: { ...process.env, DRIVE_SKI_BASE_URL: baseUrl },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const lines = [];
    let buf = '';
    child.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const parts = buf.split('\n');
      buf = parts.pop();
      for (const l of parts) if (l.trim()) lines.push(JSON.parse(l));
    });

    const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'breck', origin: '80302' } } });
    send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'breck', origin: 'denver' } } });
    send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_corridor_status', arguments: { corridor: 'I-70' } } });
    send({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'list_resorts', arguments: {} } });
    send({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_accuracy_receipts', arguments: {} } });
    send({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'compare_resorts', arguments: { origin: 'denver' } } });
    child.stdin.end();

    await new Promise((resolve) => child.on('close', resolve));
    const byId = Object.fromEntries(lines.map((r) => [r.id, r]));

    assert.equal(byId[1].result.serverInfo.name, 'drive-ski');
    assert.equal(byId[1].result.serverInfo.version, '2.2.2');
    assert.equal(byId[1].result.protocolVersion, '2025-06-18');
    assert.equal(typeof byId[1].result.instructions, 'string');
    assert.ok(byId[1].result.instructions.length > 50);
    assert.deepEqual(byId[1].result.capabilities, { tools: {}, resources: {}, prompts: {} });
    assert.equal(byId[2].result.tools.length, 6);
    for (const tool of byId[2].result.tools) {
      assert.equal(typeof tool.title, 'string');
      assert.equal(typeof tool.annotations?.title, 'string');
      assert.ok(tool.annotations.title.length > 0);
      const isWriteFeedback = tool.name === 'submit_feedback';
      assert.equal(tool.annotations.readOnlyHint, !isWriteFeedback);
      assert.equal(tool.annotations.destructiveHint, false);
      assert.equal(tool.annotations.idempotentHint, !isWriteFeedback);
      assert.equal(tool.annotations.openWorldHint, true);
      assert.ok(Array.isArray(tool.inputSchema?.examples) && tool.inputSchema.examples.length > 0, `${tool.name} missing examples`);
      assert.equal(tool.outputSchema?.type, 'object', `${tool.name} missing outputSchema`);
    }
    // Resort input keeps string (NO enum) so aliases never fail pre-flight; unverified surfaces stripped
    const depTool = byId[2].result.tools.find((t) => t.name === 'get_ski_departure');
    assert.equal(depTool.inputSchema.properties.resort.enum, undefined);
    assert.equal(depTool.inputSchema.properties.time_of_day, undefined);
    assert.deepEqual(depTool.inputSchema.properties.confidence_level.enum, ['typical', 'conservative']);

    // 80302 resolves to Boulder ZIP (9xj5sk) -> picks US-6 Clear Creek with utm_source=mcp attribution
    const depZip = assertToolResultContract('get_ski_departure', byId[3]);
    assert.equal(depZip.origin.zone_geohash, '9xj5sk');
    assert.equal(depZip.recommended_route, 'US-6 Clear Creek');
    assert.equal(depZip.short_url, 'https://drive.ski/?to=breck&dir=wb&at=9xj5sk&utm_source=mcp');
    const depZipBestSlot = depZip.hourly.find((h) => h.hour === depZip.best_hour);
    assert.equal(depZip.best_duration_s, depZipBestSlot.duration_s, 'best_duration_s must match whole-hour best_hour slot');
    assert.equal(depZip.best_duration_human, depZipBestSlot.duration_human);
    assert.ok(
      Number.isFinite(depZip.optimal_depart_hour) &&
        Math.abs(depZip.optimal_depart_hour * 4 - Math.round(depZip.optimal_depart_hour * 4)) < 1e-6,
      'optimal_depart_hour must be on a :15 grid',
    );
    assert.equal(typeof depZip.optimal_depart_local, 'string');
    assert.ok(Number.isInteger(depZip.optimal_duration_s) && depZip.optimal_duration_s > 0);
    assert.equal(typeof depZip.optimal_duration_human, 'string');
    assert.equal(typeof depZip.summary, 'string');
    assert.ok(depZip.summary.includes(depZip.optimal_depart_local), 'summary must lead with optimal :15 leave clock');
    assert.equal(typeof depZip.estimated_arrival_local, 'string');
    assert.equal(typeof depZip.estimated_at_lift_local, 'string');
    assert.ok(depZip.drive_breakdown && depZip.drive_breakdown.clear_road_min > 0);
    assert.equal(
      depZip.drive_breakdown.clear_road_min + depZip.drive_breakdown.delay_min,
      Math.round(depZip.optimal_duration_s / 60),
      'drive_breakdown clear_road_min + delay_min must reconcile to optimal_duration_s',
    );
    assert.ok(Array.isArray(depZip.candidates_at_optimal_depart) && depZip.candidates_at_optimal_depart.length >= 2);
    assert.equal(depZip.candidates_at_optimal_depart[0].duration_human, depZip.optimal_duration_human);
    assert.equal('park_to_lift_note' in depZip.resort, false, 'must NOT expose resort-specific parking notes');
    assert.equal('segments' in (depZip.live_corridor || {}), false, 'must NOT expose zone-by-zone segments');
    assert.deepEqual(depZip.resort.passes, ['epic']);
    assert.equal(depZip.resort.pass_season, '2026-27');
    assert.match(depZip.traction_law_summary, /Code 15/);
    assert.equal('parking' in depZip, false);
    assert.equal('live_routes' in depZip, false);
    assert.equal('time_of_day' in depZip, false);

    // "denver" (6 valid Base32 chars!) MUST resolve to Denver (9xj64f), NOT a random geohash!
    const depDenver = assertToolResultContract('get_ski_departure', byId[4]);
    assert.equal(depDenver.origin.zone_geohash, '9xj64f');
    assert.equal(depDenver.recommended_route, 'I-70 Floyd Hill');
    assert.ok(byteLen(depDenver) <= 8192, `get_ski_departure exceeded 8 KB: ${byteLen(depDenver)} B`);

    const corr = assertToolResultContract('get_corridor_status', byId[5]);
    assert.deepEqual(Object.keys(corr.corridors), ['I-70']);
    assert.match(corr.corridors['I-70'].wb.traction_law_summary, /Code 15/);
    assert.equal('parking_vms' in corr, false);

    const list = assertToolResultContract('list_resorts', byId[6]);
    assert.equal(list.resorts.length, 2);
    assert.deepEqual(list.resorts[0].passes, ['epic']);
    assert.equal('parking_status' in list.resorts[0], false);

    const receipts = assertToolResultContract('get_accuracy_receipts', byId[7]);
    assert.equal(receipts.summary.mae_min, 7.5);
    assert.equal(receipts.detail, 'summary');
    assert.equal(receipts.graded_receipts.length, 5);
    assert.equal(Object.prototype.hasOwnProperty.call(receipts, 'hourly_postmortems'), false);
    assert.ok(byteLen(receipts) <= 5120, `get_accuracy_receipts summary exceeded 5 KB: ${byteLen(receipts)} B`);

    const cmp = assertToolResultContract('compare_resorts', byId[8]);
    assert.equal(cmp.resort_count, 9);
    assert.equal(cmp.resorts[0].rank, 1);
    assert.equal(typeof cmp.summary, 'string');
    assert.ok(cmp.summary.length > 20);
    assert.equal(typeof cmp.resorts[0].optimal_depart_local, 'string');
    assert.equal(typeof cmp.resorts[0].optimal_duration_human, 'string');
    assert.ok(byteLen(cmp) <= 7168, `compare_resorts (9 resorts) exceeded 7 KB: ${byteLen(cmp)} B`);
  } finally {
    server.close();
  }
});

test('MCP protocol handler negotiates MCP-Protocol-Version and solves live get_ski_departure cleanly', async () => {
  const { server, baseUrl } = await makeFixtureServer();
  try {
    const initLegacy = await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } },
      { baseUrl },
    );
    assert.equal(initLegacy.result.protocolVersion, '2025-03-26');

    const init2024 = await handleMcpRequest(
      { jsonrpc: '2.0', id: 2, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { baseUrl },
    );
    assert.equal(init2024.result.protocolVersion, '2024-11-05');

    const initUnknown = await handleMcpRequest(
      { jsonrpc: '2.0', id: 3, method: 'initialize', params: { protocolVersion: '2023-01-01' } },
      { baseUrl },
    );
    assert.equal(initUnknown.result.protocolVersion, '2025-11-25');

    const initLatest = await handleMcpRequest(
      { jsonrpc: '2.0', id: 4, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
      { baseUrl },
    );
    assert.equal(initLatest.result.protocolVersion, '2025-11-25');

    const init2026 = await handleMcpRequest(
      { jsonrpc: '2.0', id: 5, method: 'initialize', params: { protocolVersion: '2026-07-28' } },
      { baseUrl },
    );
    assert.equal(init2026.result.protocolVersion, '2026-07-28');

    const rpc = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'get_ski_departure', arguments: { resort: 'breck', origin: 'Golden' } },
      },
      { baseUrl },
    );
    const sc = assertToolResultContract('get_ski_departure', rpc);
    assert.equal(sc.origin.zone_geohash, '9xj4jt');
    assert.equal(sc.adaptive_mode, 'osrm_multi_gateway');
  } finally {
    server.close();
  }
});

test('Official MCP Registry server.json, root npm package, discovery manifests, license, security policy, and .well-known/mcp-registry-auth satisfy schema invariants', () => {
  const serverJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'server.json'), 'utf8'));
  const rootPkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const pkgJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp', 'package.json'), 'utf8'));
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp', 'manifest.json'), 'utf8'));
  const authProof = fs.readFileSync(path.join(ROOT, '.well-known', 'mcp-registry-auth'), 'utf8').trim();
  const serverCard = JSON.parse(fs.readFileSync(path.join(ROOT, '.well-known', 'mcp', 'server-card.json'), 'utf8'));
  const mcpWk = JSON.parse(fs.readFileSync(path.join(ROOT, '.well-known', 'mcp.json'), 'utf8'));
  const aiCatalog = JSON.parse(fs.readFileSync(path.join(ROOT, '.well-known', 'ai-catalog.json'), 'utf8'));
  const agentCard = JSON.parse(fs.readFileSync(path.join(ROOT, '.well-known', 'agent-card.json'), 'utf8'));
  const apiCatalog = JSON.parse(fs.readFileSync(path.join(ROOT, '.well-known', 'api-catalog'), 'utf8'));
  const securityTxt = fs.readFileSync(path.join(ROOT, '.well-known', 'security.txt'), 'utf8');
  const licenseTxt = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
  const securityMd = fs.readFileSync(path.join(ROOT, 'SECURITY.md'), 'utf8');

  assert.equal(serverJson.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
  assert.equal(serverJson.name, 'ski.drive/drive-ski');
  assert.equal(rootPkgJson.name, 'drive-ski-mcp');
  assert.equal(rootPkgJson.mcpName, serverJson.name);
  assert.equal(rootPkgJson.version, manifest.serverInfo.version);
  assert.equal(rootPkgJson.type, 'module');
  assert.equal(rootPkgJson.license, 'MIT');
  assert.equal(rootPkgJson.bin['drive-ski-mcp'], 'mcp/server.mjs');
  assert.equal(rootPkgJson.exports, undefined);
  assert.equal(rootPkgJson.dependencies, undefined);
  assert.equal(rootPkgJson.devDependencies, undefined);
  assert.deepEqual(rootPkgJson.scripts, { test: 'node --test tests/*.test.mjs' });
  assert.ok(Array.isArray(rootPkgJson.files) && rootPkgJson.files.length > 0);
  const packedSet = new Set(rootPkgJson.files);
  for (const rel of rootPkgJson.files) {
    assert.equal(fs.existsSync(path.join(ROOT, rel)), true, `Missing npm package file: ${rel}`);
  }
  const seen = new Set();
  const stack = ['mcp/server.mjs'];
  while (stack.length) {
    const rel = stack.pop();
    if (seen.has(rel)) continue;
    seen.add(rel);
    assert.equal(packedSet.has(rel), true, `Transitive runtime import missing from package.json files: ${rel}`);
    const src = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    for (const m of src.matchAll(/\bfrom\s+['"](\.[^'"]+)['"]/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]));
      if (!seen.has(target)) stack.push(target);
    }
  }
  assert.equal(pkgJson.private, true);
  assert.equal(pkgJson.mcpName, serverJson.name);
  assert.equal(serverJson.version, manifest.serverInfo.version);
  assert.equal(pkgJson.version, manifest.serverInfo.version);
  assert.equal(serverJson.version, '2.2.2');
  assert.ok(serverJson.title.length > 0 && serverJson.title.length <= 100);
  assert.ok(serverJson.description.length > 0 && serverJson.description.length <= 100);
  assert.equal(serverJson.websiteUrl, 'https://drive.ski');
  assert.deepEqual(serverJson.repository, {
    url: 'https://github.com/drive-ski/drive.ski',
    source: 'github',
    id: '1485291165',
  });
  assert.deepEqual(serverJson.packages, [
    {
      registryType: 'npm',
      registryBaseUrl: 'https://registry.npmjs.org',
      identifier: 'drive-ski-mcp',
      version: '2.2.2',
      runtimeHint: 'npx',
      transport: { type: 'stdio' },
    },
  ]);
  assert.deepEqual(serverJson.remotes, [{ type: 'streamable-http', url: 'https://drive.ski/mcp' }]);
  assert.match(authProof, /^v=MCPv1; k=ed25519; p=[A-Za-z0-9+/=]{43,44}$/);
  assert.equal(fs.existsSync(path.join(ROOT, 'glama.json')), false);
  assert.equal(fs.existsSync(path.join(ROOT, '.well-known', 'glama.json')), false);
  assert.equal(serverCard.version, '2.2.2');
  assert.equal(serverCard.serverInfo.version, '2.2.2');
  assert.equal(serverCard.protocolVersion, '2025-11-25');
  assert.equal(serverCard.transport.url, 'https://drive.ski/mcp');
  assert.equal(serverCard.tools.length, 6);
  assert.ok(serverCard.tools.some((t) => t.name === 'submit_feedback'));
  assert.ok(mcpWk.tools.includes('submit_feedback'));
  assert.equal(mcpWk.version, '2.2.2');
  assert.equal(mcpWk.endpoint, 'https://drive.ski/mcp');
  assert.equal(agentCard.version, '2.2.2');
  assert.ok(Array.isArray(aiCatalog.entries) && aiCatalog.entries.length >= 4);
  assert.ok(Array.isArray(apiCatalog.linkset) && apiCatalog.linkset.length >= 2);
  assert.match(securityTxt, /Contact: https:\/\/github\.com\/drive-ski\/drive\.ski\/security\/advisories\/new/);
  assert.match(securityTxt, /Contact: mailto:dan@drive\.ski/);
  assert.match(securityTxt, /Expires:/);
  assert.match(licenseTxt, /MIT License/);
  assert.match(securityMd, /Security Policy/);
});

test('get_ski_departure supports arrive_by (typical vs conservative upper range) and strict zero-silent fallbacks', async () => {
  const { server, baseUrl } = await makeFixtureServer();
  try {
    // 1. arrive_by typical vs conservative (upper forecast travel-time range, high_s)
    const typReply = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'get_ski_departure',
          arguments: { resort: 'breck', origin: 'denver', date: 'tomorrow', arrive_by: '8:30 AM', confidence_level: 'typical' },
        },
      },
      { baseUrl },
    );
    const typ = assertToolResultContract('get_ski_departure', typReply);
    assert.equal(typ.date, '2026-12-06');
    assert.equal(typ.date_fallback, false);
    assert.equal(typ.arrive_by_recommendation.feasible, true);
    assert.equal(typ.arrive_by_recommendation.target_arrival, '8:30 AM');
    assert.equal(typ.arrive_by_recommendation.confidence_level, 'typical');
    assert.equal(typeof typ.arrive_by_recommendation.upper_bound_arrival, 'string');
    assert.equal('p90_arrival' in typ.arrive_by_recommendation, false);

    const consReply = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'get_ski_departure',
          arguments: { resort: 'breck', origin: 'denver', date: '2026-12-06', arrive_by: '08:30', confidence_level: 'conservative' },
        },
      },
      { baseUrl },
    );
    const cons = assertToolResultContract('get_ski_departure', consReply);
    assert.equal(cons.arrive_by_recommendation.feasible, true);
    assert.equal(cons.arrive_by_recommendation.confidence_level, 'conservative');
    assert.equal(typeof cons.arrive_by_recommendation.upper_bound_arrival, 'string');
    assert.ok(
      cons.arrive_by_recommendation.leave_by_hour < typ.arrive_by_recommendation.leave_by_hour,
      'conservative leave_by_hour must leave strictly earlier when upper range spread exceeds 15m',
    );
    assert.ok(
      cons.arrive_by_recommendation.buffer_min >= 0 && cons.arrive_by_recommendation.buffer_min < 20,
      `conservative buffer_min must measure slack against upper_bound_arrival (got ${cons.arrive_by_recommendation.buffer_min})`,
    );
    assert.doesNotMatch(cons.arrive_by_recommendation.note, /p90|90%/i);

    // 2. Unreachable early arrive_by -> feasible: false with actionable note
    const earlyReply = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'get_ski_departure',
          arguments: { resort: 'breck', date: '2026-12-06', arrive_by: '05:30' },
        },
      },
      { baseUrl },
    );
    const early = assertToolResultContract('get_ski_departure', earlyReply);
    assert.equal(early.arrive_by_recommendation.feasible, false);
    assert.equal(early.arrive_by_recommendation.leave_by_hour, null);
    assert.match(early.arrive_by_recommendation.note, /unreachable/i);

    // 3. "today" resolves strictly to local_time date (2026-12-05)
    const todayReply = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: {
          name: 'get_ski_departure',
          arguments: { resort: 'breck', date: 'today' },
        },
      },
      { baseUrl },
    );
    const today = assertToolResultContract('get_ski_departure', todayReply);
    assert.equal(today.date, '2026-12-05');
    assert.equal(today.date_fallback, false);
    assert.equal(today.past_window, true);
    assert.equal(today.hourly[0].actual_s > 0, true);

    // 6. Out-of-window date + unrecognized direction + out-of-state origin -> ALL emit explicit fallback + notes!
    const fallbacksReply = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'get_ski_departure',
          arguments: { resort: 'Breckenridge, CO', origin: 'New York, NY', date: '2026-12-31', direction: 'sideways' },
        },
      },
      { baseUrl },
    );
    const fb = assertToolResultContract('get_ski_departure', fallbacksReply);
    assert.equal(fb.origin_fallback, true);
    assert.match(fb.origin_note, /outside Colorado coverage/i);
    assert.equal(fb.date_fallback, true);
    assert.match(fb.date_note, /outside the forecast window/i);
    assert.deepEqual(fb.valid_dates, ['2026-12-05', '2026-12-06']);
    assert.equal(fb.direction_fallback, true);
    assert.match(fb.direction_note, /Unrecognized direction/i);
    assert.equal(fb.direction, 'wb');

    // 7. Unit checks on date/direction/arrive_by parsers
    assert.equal(resolveMcpDate('next friday', '2026-12-05 22:15 MST', ['2026-12-05', '2026-12-06']).fallback, true);
    assert.equal(resolveMcpDate('2026-02-30', '2026-12-05 22:15 MST', ['2026-12-05']).fallback, true);
    assert.equal(resolveMcpDirection('going_home').dir, 'eb');
    assert.equal(resolveMcpDirection('going_home').fallback, false);
    assert.equal(resolveMcpArriveBy('8:30 AM'), 8.5);
    assert.equal(resolveMcpArriveBy('17:45'), 17.75);
    assert.throws(() => resolveMcpArriveBy('25:99'), { message: /^Invalid arrive_by:/ });
  } finally {
    server.close();
  }
});

test('compare_resorts supports pass filter, sorting, arrive_by, lazy places fetch, and <= 7 KB cap across all 9 resorts', async () => {
  const { server, baseUrl, requestsSeen } = await makeFixtureServer();
  try {
    // 1. Default origin ("Denver") makes strictly 2 fetches (compare.json + feeders.json) and ZERO places.json fetch
    requestsSeen.length = 0;
    const allReply = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'compare_resorts', arguments: { origin: 'Denver' } },
      },
      { baseUrl },
    );
    const all = assertToolResultContract('compare_resorts', allReply);
    assert.equal(requestsSeen.includes('/api/v1/places.json'), false, 'compare_resorts must skip places.json for canonical hubs');
    assert.deepEqual(requestsSeen.slice().sort(), ['/api/v1/compare.json', '/api/v1/feeders.json']);
    assert.equal(all.resort_count, 9);
    assert.equal(all.date, '2026-12-06'); // day 0 all past -> auto-advanced to day 1
    assert.equal(all.resorts[0].slug, 'eldora'); // fastest duration
    assert.ok(byteLen(all) <= 7168, `compare_resorts (9 resorts) exceeded 7 KB: ${byteLen(all)} B`);

    // 2. Pass filter (epic = 4, ikon = 4, independent = 1)
    const epicReply = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'compare_resorts', arguments: { pass: 'epic', sort_by: 'delay' } },
      },
      { baseUrl },
    );
    const epic = assertToolResultContract('compare_resorts', epicReply);
    assert.equal(epic.resort_count, 4);
    assert.equal(epic.pass_filter, 'epic');
    assert.ok(epic.resorts.every((r) => r.passes.includes('epic')));
    assert.equal(epic.resorts[0].slug, 'keystone'); // lowest delay among Epic resorts

    const ikonReply = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 20,
        method: 'tools/call',
        params: { name: 'compare_resorts', arguments: { pass: 'ikon' } },
      },
      { baseUrl },
    );
    const ikon = assertToolResultContract('compare_resorts', ikonReply);
    assert.equal(ikon.resort_count, 4);
    assert.equal(ikon.pass_filter, 'ikon');
    assert.ok(ikon.resorts.every((r) => r.passes.includes('ikon')));

    // 3. Resort subset with alias ("Mary Jane" -> "wp") + sort_by confidence + arrive_by + ZIP origin (triggers places.json)
    requestsSeen.length = 0;
    const subReply = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'compare_resorts',
          arguments: {
            origin: '80302',
            resorts: ['Breckenridge', 'Mary Jane', 'loveland'],
            sort_by: 'confidence',
            arrive_by: '9:00 AM',
            confidence_level: 'conservative',
          },
        },
      },
      { baseUrl },
    );
    const sub = assertToolResultContract('compare_resorts', subReply);
    assert.equal(requestsSeen.includes('/api/v1/places.json'), true, 'ZIP origin must fetch places.json');
    assert.equal(sub.origin.zone_geohash, '9xj5sk');
    assert.equal(sub.resort_count, 3);
    assert.equal(sub.resorts[0].slug, 'loveland'); // highest confidence (88)
    assert.ok(sub.resorts.every((r) => typeof r.arrive_by_leave_clock === 'string'));
    assert.ok(sub.resorts.every((r) => r.short_url.includes('utm_source=mcp')));
    assert.equal('time_of_day' in sub, false);
    assert.equal('parking_live_status' in sub.resorts[0], false);

    // 4. Eastbound ski-day comparison across town vs day-only resorts
    const cmpEb = assertToolResultContract(
      'compare_resorts',
      await handleMcpRequest(
        {
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'compare_resorts', arguments: { direction: 'eb', resorts: ['breck', 'eldora'] } },
        },
        { baseUrl },
      ),
    );
    assert.equal(cmpEb.direction, 'eb');
    assert.equal(cmpEb.resort_count, 2);
    assert.ok(cmpEb.resorts.every((r) => r.best_hour === 14 || r.best_hour === 16));
  } finally {
    server.close();
  }
});

test('get_corridor_status reads live.json directly without corridor.json fallback and surfaces HTTP errors', async () => {
  // 1. HTTP 404 on live.json returns upstream error directly without requesting retired corridor.json
  const missingSrv = await makeFixtureServer({ omitLive: true });
  try {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_corridor_status', arguments: { corridor: 'i70' } } },
      { baseUrl: missingSrv.baseUrl },
    );
    assertToolErrorContract(res, /^Upstream HTTP 404 for api\/v1\/live\.json$/);
    assert.deepEqual(missingSrv.requestsSeen, ['/api/v1/live.json']);
  } finally {
    missingSrv.server.close();
  }

  // 2. Non-404 error (500) on live.json surfaces cleanly
  const errSrv = await makeFixtureServer({ liveStatus: 500 });
  try {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_corridor_status', arguments: {} } },
      { baseUrl: errSrv.baseUrl },
    );
    assertToolErrorContract(res, /^Upstream HTTP 500 for api\/v1\/live\.json$/);
    assert.deepEqual(errSrv.requestsSeen, ['/api/v1/live.json']);
  } finally {
    errSrv.server.close();
  }
});

test('get_accuracy_receipts enforces summary (<= 5 KB) vs full mode, including against live api/v1/receipts.json & breck.json', async () => {
  const { server, baseUrl } = await makeFixtureServer();
  try {
    const fullReply = await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_accuracy_receipts', arguments: { detail: 'full', limit: 6 } } },
      { baseUrl },
    );
    const full = assertToolResultContract('get_accuracy_receipts', fullReply);
    assert.equal(full.detail, 'full');
    assert.equal(full.graded_receipts.length, 6);
    assert.equal(full.hourly_postmortems.length, 6);
    assert.ok(full.graded_receipts[0].postmortem.explanation.length > 20);
  } finally {
    server.close();
  }

  // Validate real checked-in api/v1/*.json feeds against hard byte budgets & outputSchema!
  const realFetch = async (url) => {
    const p = new URL(url).pathname.replace(/^\/+/, '');
    const fullPath = path.join(ROOT, p);
    if (!fs.existsSync(fullPath)) return new Response('Not Found', { status: 404 });
    return new Response(fs.readFileSync(fullPath, 'utf8'), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const realReceiptsReply = await handleMcpRequest(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_accuracy_receipts', arguments: {} } },
    { baseUrl: 'https://drive.ski', fetchImpl: realFetch },
  );
  const realReceipts = assertToolResultContract('get_accuracy_receipts', realReceiptsReply);
  assert.ok(byteLen(realReceipts) <= 5120, `Real receipts summary exceeded 5 KB: ${byteLen(realReceipts)} B`);

  const realDepReply = await handleMcpRequest(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'breck', origin: 'denver' } } },
    { baseUrl: 'https://drive.ski', fetchImpl: realFetch },
  );
  const realDep = assertToolResultContract('get_ski_departure', realDepReply);
  assert.ok(byteLen(realDep) <= 10240, `Real breck get_ski_departure exceeded 10 KB: ${byteLen(realDep)} B`);
});

test('MCP protocol handler returns clean JSON-RPC 2.0 errors, strict parameter validation errors without structuredContent, and resilient input parsing', async () => {
  const { server, baseUrl } = await makeFixtureServer();
  try {
    // 1. Prompts/resources list, read, and get endpoints return documented read-only contracts
    const promptsReply = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'prompts/list' }, { baseUrl });
    assert.equal(promptsReply.result.prompts.length, 3);
    for (const p of promptsReply.result.prompts) {
      assert.ok(typeof p.description === 'string' && p.description.length > 10);
    }
    const promptGetReply = await handleMcpRequest(
      { jsonrpc: '2.0', id: 101, method: 'prompts/get', params: { name: 'plan_ski_departure', arguments: { resort: 'breck', origin: 'Denver' } } },
      { baseUrl },
    );
    assert.equal(promptGetReply.result.messages.length, 1);
    assert.match(promptGetReply.result.messages[0].content.text, /get_ski_departure/);
    const badPrompt = await handleMcpRequest(
      { jsonrpc: '2.0', id: 102, method: 'prompts/get', params: { name: 'plan_ski_departure', arguments: {} } },
      { baseUrl },
    );
    assert.equal(badPrompt.error.code, -32602);

    const resourcesReply = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'resources/list' }, { baseUrl });
    assert.equal(resourcesReply.result.resources.length, 5);
    assert.ok(resourcesReply.result.resources.some((r) => r.uri === 'drive://regions'));
    for (const r of resourcesReply.result.resources) {
      assert.ok(typeof r.description === 'string' && r.description.length > 10);
    }
    const templatesReply = await handleMcpRequest({ jsonrpc: '2.0', id: 3, method: 'resources/templates/list' }, { baseUrl });
    assert.equal(templatesReply.result.resourceTemplates.length, 1);
    assert.equal(templatesReply.result.resourceTemplates[0].uriTemplate, 'drive://resorts/{slug}');

    const readRes = await handleMcpRequest({ jsonrpc: '2.0', id: 301, method: 'resources/read', params: { uri: 'drive://resorts' } }, { baseUrl });
    assert.equal(readRes.result.contents[0].uri, 'drive://resorts');
    assert.equal(readRes.result.contents[0].mimeType, 'application/json');
    assert.ok(Array.isArray(JSON.parse(readRes.result.contents[0].text).resorts));

    const readTemplateRes = await handleMcpRequest({ jsonrpc: '2.0', id: 302, method: 'resources/read', params: { uri: 'drive://resorts/breck' } }, { baseUrl });
    assert.equal(readTemplateRes.result.contents[0].uri, 'drive://resorts/breck');
    assert.equal(JSON.parse(readTemplateRes.result.contents[0].text).resort.slug, 'breck');

    const badReadRes = await handleMcpRequest({ jsonrpc: '2.0', id: 303, method: 'resources/read', params: { uri: 'drive://resorts/../../etc/passwd' } }, { baseUrl });
    assert.equal(badReadRes.error.code, -32602);
    const badPctRes = await handleMcpRequest({ jsonrpc: '2.0', id: 304, method: 'resources/read', params: { uri: 'drive://resorts/%E0' } }, { baseUrl });
    assert.equal(badPctRes.error.code, -32602);

    // 2. Genuine unknown methods return JSON-RPC -32601
    const unknownMethod = await handleMcpRequest({ jsonrpc: '2.0', id: 4, method: 'server/nonexistent_method' }, { baseUrl });
    assert.equal(unknownMethod.error.code, -32601);
    assert.match(unknownMethod.error.message, /Method not found: server\/nonexistent_method/);

    // 3. Unknown tool probes return clean JSON-RPC -32602
    const probeRes = await handleMcpRequest(
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: '__verifymcp_auth_probe_b68a0b1283cb6aa1__', arguments: {} } },
      { baseUrl },
    );
    assert.equal(probeRes.error.code, -32602);
    assert.match(probeRes.error.message, /^Unknown tool:/);

    // 4. Malformed JSON-RPC requests & params return -32600 / -32602
    assert.equal((await handleMcpRequest(null)).error.code, -32600);
    assert.equal((await handleMcpRequest([])).error.code, -32600);
    assert.equal((await handleMcpRequest({ jsonrpc: '1.0', id: 6, method: 'ping' })).error.code, -32600);
    assert.equal((await handleMcpRequest({ jsonrpc: '2.0', id: 7 })).error.code, -32600);
    assert.equal((await handleMcpRequest({ jsonrpc: '2.0', id: { bad: 1 }, method: 'ping' })).error.code, -32600);
    assert.equal((await handleMcpRequest({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: ['bad'] })).error.code, -32602);
    assert.equal((await handleMcpRequest({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_ski_departure', arguments: 'breck' } })).error.code, -32602);

    // 5. Notifications without id return null
    assert.equal(await handleMcpRequest({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
    assert.equal(await handleMcpRequest({ jsonrpc: '2.0', method: 'cancelled' }), null);

    // 6. Strict input validation errors -> isError: true and NO structuredContent
    const unknownResortRe = /^Unknown resort\. Valid slugs: breck, keystone, copper, vail, bc, abasin, loveland, wp, eldora\.$/;
    assertToolErrorContract(
      await handleMcpRequest({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'get_ski_departure', arguments: {} } }, { baseUrl }),
      unknownResortRe,
    );
    assertToolErrorContract(
      await handleMcpRequest({ jsonrpc: '2.0', id: 101, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'steamboat' } } }, { baseUrl }),
      unknownResortRe,
    );
    assertToolErrorContract(
      await handleMcpRequest({ jsonrpc: '2.0', id: 102, method: 'tools/call', params: { name: 'compare_resorts', arguments: { resorts: ['steamboat'] } } }, { baseUrl }),
      unknownResortRe,
    );
    assertToolErrorContract(
      await handleMcpRequest({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'get_corridor_status', arguments: { corridor: 'I-99' } } }, { baseUrl }),
      /^Unknown corridor\. Valid corridors: I-70, US-6, US-285, US-40, CO-119, CO-72, US-24\.$/,
    );
    assertToolErrorContract(
      await handleMcpRequest({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'breck', arrive_by: 'noonish' } } }, { baseUrl }),
      /^Invalid arrive_by:/,
    );
    assertToolErrorContract(
      await handleMcpRequest({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'breck', confidence_level: 'yolo' } } }, { baseUrl }),
      /^Invalid confidence_level:/,
    );
    assertToolErrorContract(
      await handleMcpRequest({ jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'compare_resorts', arguments: { pass: 'mountain_collective' } } }, { baseUrl }),
      /^Invalid pass:/,
    );
    assertToolErrorContract(
      await handleMcpRequest({ jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'compare_resorts', arguments: { sort_by: 'powder' } } }, { baseUrl }),
      /^Invalid sort_by:/,
    );
    assertToolErrorContract(
      await handleMcpRequest({ jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'get_accuracy_receipts', arguments: { detail: 'verbose' } } }, { baseUrl }),
      /^Invalid detail:/,
    );
    assertToolErrorContract(
      await handleMcpRequest({ jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: 'get_accuracy_receipts', arguments: { limit: 0 } } }, { baseUrl }),
      /^Invalid limit:/,
    );

    // 7. Formatted resort names & hub aliases
    assert.equal(resolveMcpResortSlug('Breckenridge, CO'), 'breck');
    assert.equal(resolveMcpResortSlug('Winter Park Ski Resort'), 'wp');
    assert.equal(resolveMcpResortSlug('Mary Jane'), 'wp');
    assert.equal(resolveMcpResortSlug('Arapahoe Basin Ski Area'), 'abasin');

    const coHubOrigin = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 19,
        method: 'tools/call',
        params: {
          name: 'get_ski_departure',
          arguments: { resort: 'breck', origin: 'Denver, CO', direction: 'going_up', date: '2026-12-06T08:00:00Z' },
        },
      },
      { baseUrl },
    );
    const scHub = assertToolResultContract('get_ski_departure', coHubOrigin);
    assert.equal(scHub.origin_fallback, false);
    assert.equal(scHub.origin_note, null);
    assert.equal(scHub.date_fallback, false);
    assert.equal(scHub.direction_fallback, false);
  } finally {
    server.close();
  }
});

test('MCP handles upstream timeouts, corrupt JSON, empty feeds, and HTTP transport guards gracefully', async () => {
  // 1. Upstream timeout returns clean isError message
  const slowFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });
  const timeoutReply = await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_resorts', arguments: {} } },
    { baseUrl: 'https://drive.ski', fetchImpl: slowFetch, timeoutMs: 25 },
  );
  assertToolErrorContract(timeoutReply, /^Upstream timeout for api\/v1\/index\.json$/);

  // 2. Upstream HTML 200 (invalid JSON) returns clean isError message
  const htmlFetch = async () => new Response('<html>502</html>', { status: 200 });
  const badJsonReply = await handleMcpRequest(
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_resorts', arguments: {} } },
    { baseUrl: 'https://drive.ski', fetchImpl: htmlFetch },
  );
  assertToolErrorContract(badJsonReply, /^Upstream invalid JSON for api\/v1\/index\.json$/);

  // 3. Empty route_days feed returns clean model_unavailable error
  const emptyFeedFetch = async () =>
    new Response(JSON.stringify({ resort: { slug: 'breck', name: 'Breckenridge' }, route_days: [] }), { status: 200 });
  const emptyFeedReply = await handleMcpRequest(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'breck' } } },
    { baseUrl: 'https://drive.ski', fetchImpl: emptyFeedFetch },
  );
  assertToolErrorContract(emptyFeedReply, /^Unable to build departure model for breck$/);

  assert.equal(MAX_MCP_BATCH, 10);
  assert.equal(MAX_MCP_BYTES, 64 * 1024);
  assert.equal(TOOL_DEFINITIONS.length, 6);

  // 4. Shared HTTP transport guards (readBoundedText + protocolHeadersForPost)
  const overHeaderReq = new Request('https://drive.ski/mcp', {
    method: 'POST',
    headers: { 'Content-Length': String(MAX_MCP_BYTES + 1) },
    body: '{}',
  });
  const overHeaderRes = await readBoundedText(overHeaderReq, MAX_MCP_BYTES);
  assert.equal(overHeaderRes.ok, false);
  assert.equal(overHeaderRes.status, 413);

  const bigChunk = new Uint8Array(64).fill(97);
  const chunkedReq = new Request('https://drive.ski/mcp', {
    method: 'POST',
    body: new ReadableStream({
      start(ctrl) {
        ctrl.enqueue(bigChunk);
        ctrl.enqueue(bigChunk);
        ctrl.close();
      },
    }),
    duplex: 'half',
  });
  const chunkedRes = await readBoundedText(chunkedReq, 100);
  assert.equal(chunkedRes.ok, false);
  assert.equal(chunkedRes.status, 413);

  const okReq = new Request('https://drive.ski/mcp', {
    method: 'POST',
    headers: { 'MCP-Protocol-Version': '2025-11-25' },
    body: '{"jsonrpc":"2.0"}',
  });
  const okBody = await readBoundedText(okReq, MAX_MCP_BYTES);
  assert.equal(okBody.ok, true);
  assert.equal(okBody.text, '{"jsonrpc":"2.0"}');
  assert.deepEqual(
    protocolHeadersForPost(okReq, { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-11-25' } }, negotiateProtocolVersion),
    { 'MCP-Protocol-Version': '2025-11-25' },
  );
  assert.deepEqual(
    protocolHeadersForPost(okReq, { jsonrpc: '2.0', id: 2, result: {} }, negotiateProtocolVersion),
    { 'MCP-Protocol-Version': '2025-11-25' },
  );

  // 5. Discovery & doc files must never point at retired corridor.json
  for (const relPath of [
    '.well-known/agent-card.json',
    '.well-known/api-catalog',
    'openapi.json',
    'llms.txt',
    'llms-full.txt',
    'README.md',
    'index.html',
    'agents.html',
    'mcp/tools.mjs',
  ]) {
    const content = fs.readFileSync(path.join(ROOT, relPath), 'utf8');
    assert.doesNotMatch(content, /corridor\.json/, `${relPath} must not reference retired corridor.json`);
  }
});

test('MCP plan_ski_return prompt and :15 summary/breakdown/miss_explanation contracts', async () => {
  // 1. Direct unit checks on mcp/summary.mjs: apportionment floor/top-up/trim, sub-5m suppression, miss diagnosis, & unattributed fallback
  const bdSplit = buildDriveBreakdownMcp(
    { durationS: 3600, delayMin: 17, attr: { t: 5, w: 3, l: 0.4 }, snowMmH: 0, tempC: -2, past: false, closed: false },
    { date: { key: 'today' }, liveCorridor: { road_condition: 'slushy' } },
  );
  assert.equal(bdSplit.clear_road_min, 43);
  assert.equal(bdSplit.delay_min, 17);
  assert.equal(bdSplit.traffic_min + bdSplit.weather_min + bdSplit.live_min, 17);
  assert.ok(bdSplit.live_min >= 1, 'non-zero live attribution must preserve 1-minute floor');
  assert.equal(bdSplit.road_condition, 'Slushy');

  const bdTrim = buildDriveBreakdownMcp(
    { durationS: 3600, delayMin: 5, attr: { t: 100, w: 1, l: 1 }, past: false, closed: false },
    { date: { key: 'tomorrow' }, liveCorridor: { road_condition: 'icy' } },
  );
  assert.equal(bdTrim.traffic_min + bdTrim.weather_min + bdTrim.live_min, 5);
  assert.equal(bdTrim.road_condition, null, 'live road_condition must not leak onto Tomorrow');

  const bdSmall = buildDriveBreakdownMcp(
    { durationS: 3600, delayMin: 4, attr: { t: 3, w: 1, l: 0 }, past: false, closed: false },
    { date: { key: 'tomorrow' } },
  );
  assert.equal(bdSmall.delay_min, 0);
  assert.equal(bdSmall.traffic_min, 0);
  assert.equal(bdSmall.weather_min, 0);
  assert.equal(bdSmall.live_min, 0);

  const bdUnattr = buildDriveBreakdownMcp(
    { durationS: 4200, delayMin: 12, attr: null, past: false, closed: false },
    { date: { key: 'tomorrow' } },
  );
  const sumUnattr = buildDepartureSummaryMcp({
    vm: {
      dir: 'wb',
      origin: { displayLabel: 'Denver' },
      resort: { short: 'Breck', corridorId: 'I-70', liftOpen: '08:55', liftClose: '16:00' },
      date: { key: 'tomorrow', shortLabel: 'Tomorrow' },
      liveCorridor: { traction_law_summary: 'Code 15 active today' },
    },
    optHour: 6.75,
    optPt: { durationS: 4200, durationHuman: '1h10m', route: 'I-70 Floyd Hill', closed: false },
    breakdown: bdUnattr,
    estArrival: '7:55 AM',
    estAtLift: '8:25 AM',
    detour: null,
    candidatesAtOpt: [],
  });
  assert.match(sumUnattr, /\(\+12m delay\)/, 'unattributed delay must use (+Nm delay) fallback');
  assert.doesNotMatch(sumUnattr, /Traction law active/, 'Today live traction law must not leak onto Tomorrow summary');

  const missSlow = buildPastMissExplanationMcp({
    past: true,
    durationS: 3600,
    actualS: 4560,
    actualHuman: '1h16m',
    actualState: 'settled',
    actualReason: 'heavy snow, traction law code 15',
  });
  assert.match(missSlow, /^Ran \+16m slower than forecast/);
  assert.match(missSlow, /winter tire rules/);
  assert.equal(
    buildPastMissExplanationMcp({ past: true, durationS: 3600, actualS: 4440, actualState: 'settled' }),
    null,
    '+14m difference (< 15m threshold) must return null',
  );
  const missInflight = buildPastMissExplanationMcp({
    past: true,
    durationS: 3600,
    actualS: 4800,
    actualState: 'inflight',
    actualMeanMph: 28,
  });
  assert.match(missInflight, /^Tracking \+20m slower than forecast \(28 mph observed\)/);

  // 2. Prompts/list + plan_ski_return prompt contract
  const listRes = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'prompts/list' });
  assert.ok(listRes.result.prompts.some((p) => p.name === 'plan_ski_return'));
  const retRes = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 2,
    method: 'prompts/get',
    params: { name: 'plan_ski_return', arguments: { resort: 'abasin', origin: 'Boulder' } },
  });
  assert.match(retRes.result.messages[0].content.text, /direction="eb"/);
  assert.match(retRes.result.messages[0].content.text, /abasin/);

  // 3. Full get_ski_departure contract: :15 candidates parity, <= 8 KB cap, zero resort/zone leakage
  const { server, baseUrl } = await makeFixtureServer();
  try {
    const res = await handleMcpRequest(
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'breck', origin: 'Denver', date: '2026-12-06' } } },
      { baseUrl },
    );
    const sc = assertToolResultContract('get_ski_departure', res);
    assert.ok(sc.summary.includes('Leave Denver'), `expected decision-ready summary, got: ${sc.summary}`);
    assert.ok(sc.candidates_at_optimal_depart.length >= 2);
    assert.equal(sc.candidates_at_optimal_depart[0].duration_human, sc.optimal_duration_human);
    assert.equal('park_to_lift_note' in sc.resort, false);
    assert.equal('live_routes' in sc, false);
    assert.ok(byteLen(sc) <= 8192, `get_ski_departure exceeded 8 KB: ${byteLen(sc)} B`);
  } finally {
    server.close();
  }
});

test('multi-region MCP supports --region CLI/env resolution, subdomain short_url, widened corridors, and California Tahoe feeds', async () => {
  // 1. CLI --region and DRIVE_SKI_REGION env resolution
  assert.equal(resolveServerBaseUrl([], {}), 'https://drive.ski');
  assert.equal(resolveServerBaseUrl(['--region', 'co'], {}), 'https://drive.ski');
  assert.equal(resolveServerBaseUrl(['--region=ca'], {}), 'https://ca.drive.ski');
  assert.equal(resolveServerBaseUrl([], { DRIVE_SKI_REGION: 'ca' }), 'https://ca.drive.ski');
  assert.equal(
    resolveServerBaseUrl(['--region', 'ca'], { DRIVE_SKI_BASE_URL: 'http://127.0.0.1:9999' }),
    'http://127.0.0.1:9999',
  );

  // 2. Canonical subdomain short URLs vs local fixture URLs
  assert.equal(
    buildShortUrl('breck', 'wb', '9xj64f', null, false, 'https://co.drive.ski'),
    'https://co.drive.ski/?to=breck&dir=wb&at=9xj64f&utm_source=mcp',
  );
  assert.equal(
    buildShortUrl('palisades', 'to_mountain', '9qce2x', null, false, 'https://ca.drive.ski'),
    'https://ca.drive.ski/?to=palisades&dir=to_mountain&at=9qce2x&utm_source=mcp',
  );
  assert.equal(
    buildShortUrl('breck', 'wb', '9xj64f', null, false, 'http://127.0.0.1:8787'),
    'https://drive.ski/?to=breck&dir=wb&at=9xj64f&utm_source=mcp',
  );

  // 3. Widened corridor normalization across western states
  const caCorrs = ['I-80', 'US-50', 'SR-89', 'SR-267', 'CA-88', 'NV-431'];
  assert.equal(resolveMcpCorridor('i80', caCorrs), 'I-80');
  assert.equal(resolveMcpCorridor('sr89', caCorrs), 'SR-89');
  assert.equal(resolveMcpCorridor('nv 431', caCorrs), 'NV-431');
  assert.equal(resolveMcpCorridor('ca-88', caCorrs), 'CA-88');
  assert.throws(() => resolveMcpCorridor('I-99', caCorrs), /Unknown corridor/);

  // 4. End-to-end California Tahoe tool calls via region="ca" (with concurrency safety alongside CO!)
  const caIndex = {
    generated_at_utc: '2026-12-16T14:00:00Z',
    local_time: '2026-12-16 06:00 PST',
    region: {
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
      direction_semantics: {
        canonical_keys: ['to_mountain', 'from_mountain'],
        legacy_keys: {},
        corridors: {
          'I-80': { to_mountain: 'EB', from_mountain: 'WB' },
          'SR-89': { to_mountain: 'SB', from_mountain: 'NB' },
        },
      },
    },
    hubs: [
      { id: 'sacramento', label: 'Sacramento', short: 'Sacramento', lat: 38.5816, lon: -121.4944 },
      { id: 'reno', label: 'Reno', short: 'Reno', lat: 39.5296, lon: -119.8138 },
    ],
    resorts: [
      { slug: 'palisades', name: 'Palisades Tahoe', corridor_id: 'I-80', resort_type: 'destination_town', passes: ['ikon'], lift_open: '09:00', lift_close: '16:00', data_quality: 'high' },
    ],
    corridor_status_summary: { 'I-80': { status: 'SLOW' } },
  };
  const caFeeders = {
    bounds: { lat_min: 38.5, lat_max: 39.6, lon_min: -121.6, lon_max: -119.7, step_deg: 1.1, rows: 2, cols: 2 },
    gateways: [{ id: 'g_i80_applegate', short: 'I-80 Donner EB' }],
    places: caIndex.hubs,
    dur_min: [45, 90, 60, 140],
    dist_km: [70, 130, 90, 210],
  };
  const caPalisades = {
    schema_version: '2.0',
    generated_at_utc: '2026-12-16T14:00:00Z',
    local_time: '2026-12-16 06:00 PST',
    resort: {
      slug: 'palisades',
      name: 'Palisades Tahoe',
      short: 'Palisades',
      corridor_id: 'I-80',
      passes: ['ikon'],
      pass_season: '2026-27',
      lift_open: '09:00',
      lift_close: '16:00',
      park_to_lift_min: 15,
      data_provenance: { data_quality: 'high' },
    },
    active_alerts: [],
    live_corridor: {
      wb: { status: 'SLOW', has_closure: false, coverage_pct: 90, mean_mph: 38, freshness_s: 60 },
      eb: { status: 'FLOWING', has_closure: false, coverage_pct: 88, mean_mph: 62, freshness_s: 60 },
      trip_directions: {
        to_mountain: { key: 'wb', compass: 'EB', status: 'SLOW' },
        from_mountain: { key: 'eb', compass: 'WB', status: 'FLOWING' },
      },
    },
    route_days: [
      {
        date: '2026-12-16',
        day_label: 'Wed Dec 16',
        horizon_days: 0,
        day_kind: 'weekday',
        to_mountain: {
          g_i80_applegate: {
            route: 'I-80 Donner EB',
            compass: 'eb',
            dist_m: 120000,
            hours: [
              { h: 5, m_s: 4800, lo_s: 4500, hi_s: 5200, d_m: 5, st: 'OPEN', cl: false, cf: 82, sn: 0, tc: -2, r: 'early', past: true, act_s: 4950, act_st: 'settled', act_scope: 'trunk', act_cov: 88, act_mph: 54 },
              { h: 6, m_s: 5100, lo_s: 4800, hi_s: 5700, d_m: 12, st: 'SLOW', cl: false, cf: 80, sn: 4, tc: -3, r: 'R-2 chain control', past: false },
              { h: 7, m_s: 5700, lo_s: 5200, hi_s: 6500, d_m: 22, st: 'SLOW', cl: false, cf: 78, sn: 4, tc: -3, r: 'R-2 chain control', past: false },
            ],
          },
        },
      },
    ],
  };
  const caCompare = {
    schema_version: '2.0',
    generated_at_utc: '2026-12-16T14:00:00Z',
    local_time: '2026-12-16 06:00 PST',
    pass_season: '2026-27',
    valid_dates: ['2026-12-16'],
    resorts: {
      palisades: {
        name: 'Palisades Tahoe',
        short: 'Palisades',
        corridor_id: 'I-80',
        passes: ['ikon'],
        lift_open: '09:00',
        lift_close: '16:00',
        data_quality: 'high',
        live_corridor_status: { wb: 'SLOW', eb: 'FLOWING' },
        trip_directions: {
          to_mountain: { key: 'wb', compass: 'EB', status: 'SLOW' },
          from_mountain: { key: 'eb', compass: 'WB', status: 'FLOWING' },
        },
        routes: { g_i80_applegate: 'I-80 Donner EB' },
      },
    },
    days: [
      {
        date: '2026-12-16',
        day_label: 'Wed Dec 16',
        day_kind: 'weekday',
        horizon_days: 0,
        is_holiday: false,
        resorts: {
          palisades: {
            to_mountain: {
              g_i80_applegate: { compass: 'eb', h: [[6, 5100, 4800, 5700, 12, 0, 80, 0], [7, 5700, 5200, 6500, 22, 0, 78, 0]] },
            },
          },
        },
      },
    ],
  };
  const caLive = {
    generated_at_utc: '2026-12-16T14:00:00Z',
    local_time: '2026-12-16 06:00 PST',
    corridors: {
      'I-80': { eb: { status: 'SLOW', mean_mph: 38 } },
      'SR-89': { sb: { status: 'FLOWING', mean_mph: 44 } },
    },
    active_alerts: [],
  };

  const seenUrls = [];
  const caFetch = async (url) => {
    const s = String(url);
    seenUrls.push(s);
    if (s.endsWith('/api/v1/index.json')) return new Response(JSON.stringify(caIndex), { status: 200 });
    if (s.endsWith('/api/v1/feeders.json')) return new Response(JSON.stringify(caFeeders), { status: 200 });
    if (s.endsWith('/api/v1/resorts/palisades.json')) return new Response(JSON.stringify(caPalisades), { status: 200 });
    if (s.endsWith('/api/v1/compare.json')) return new Response(JSON.stringify(caCompare), { status: 200 });
    if (s.endsWith('/api/v1/live.json')) return new Response(JSON.stringify(caLive), { status: 200 });
    return new Response('Not Found', { status: 404 });
  };

  const listCa = assertToolResultContract(
    'list_resorts',
    await handleMcpRequest(
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_resorts', arguments: { region: 'ca' } } },
      { baseUrl: 'https://drive.ski', fetchImpl: caFetch },
    ),
  );
  assert.equal(listCa.live_endpoint, 'https://ca.drive.ski/api/v1/live.json');
  assert.equal(listCa.resorts[0].endpoint, 'https://ca.drive.ski/api/v1/resorts/palisades.json');

  const corrCa = assertToolResultContract(
    'get_corridor_status',
    await handleMcpRequest(
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_corridor_status', arguments: { region: 'ca', corridor: 'sr89' } } },
      { baseUrl: 'https://drive.ski', fetchImpl: caFetch },
    ),
  );
  assert.deepEqual(Object.keys(corrCa.corridors), ['SR-89']);

  const depCa = assertToolResultContract(
    'get_ski_departure',
    await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_ski_departure', arguments: { region: 'ca', resort: 'Palisades Tahoe', origin: 'Sacramento', direction: 'to_mountain' } },
      },
      { baseUrl: 'https://drive.ski', fetchImpl: caFetch },
    ),
  );
  assert.equal(depCa.direction, 'to_mountain');
  assert.equal(depCa.origin.hub_id, 'sacramento');
  assert.equal(depCa.live_corridor.status, 'SLOW');
  assert.equal(depCa.hourly[0].actual_scope, 'trunk');
  assert.match(depCa.short_url, /^https:\/\/ca\.drive\.ski\/\?to=palisades&dir=to_mountain&/);
  assert.ok(seenUrls.every((u) => u.startsWith('https://ca.drive.ski/')), 'region="ca" must route fetches to ca.drive.ski');
  assert.ok(byteLen(depCa) <= 8192);

  const cmpCa = assertToolResultContract(
    'compare_resorts',
    await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'compare_resorts', arguments: { region: 'ca', origin: 'Sacramento', direction: 'to_mountain' } },
      },
      { baseUrl: 'https://drive.ski', fetchImpl: caFetch },
    ),
  );
  assert.equal(cmpCa.direction, 'to_mountain');
  assert.equal(cmpCa.resorts[0].slug, 'palisades');
  assert.equal(cmpCa.resorts[0].corridor_status, 'SLOW');
  assert.match(cmpCa.resorts[0].short_url, /^https:\/\/ca\.drive\.ski\/\?to=palisades&dir=to_mountain&/);
  assert.ok(byteLen(cmpCa) <= 7168);

  // 5. Explicit region="co" on apex drive.ski keeps bare apex URL; reserved subdomains rejected; failed non-CO catalog fails closed
  const { server: coSrv, baseUrl: coBaseUrl } = await makeFixtureServer();
  try {
    const coExplicit = assertToolResultContract(
      'get_ski_departure',
      await handleMcpRequest(
        { jsonrpc: '2.0', id: 50, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { region: 'co', resort: 'breck', origin: 'Denver' } } },
        { baseUrl: coBaseUrl },
      ),
    );
    assert.match(coExplicit.short_url, /^https:\/\/drive\.ski\/\?to=breck&dir=wb&/);

    const reservedErr = await handleMcpRequest(
      { jsonrpc: '2.0', id: 51, method: 'tools/call', params: { name: 'list_resorts', arguments: { region: 'mcp' } } },
      { baseUrl: coBaseUrl },
    );
    assertToolErrorContract(reservedErr, /^Invalid region:/);

    const failClosedCa = await handleMcpRequest(
      { jsonrpc: '2.0', id: 52, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { region: 'ca', resort: 'palisades', origin: 'Sacramento' } } },
      { baseUrl: 'https://drive.ski', fetchImpl: async () => new Response('Unavailable', { status: 503 }) },
    );
    assertToolErrorContract(failClosedCa, /^Region "ca" catalog unavailable\.$/);

    // 6. Concurrent CO + CA calls in the same isolate never cross-contaminate region state
    const [coRep, caRep] = await Promise.all([
      handleMcpRequest(
        { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'breck', origin: 'Denver' } } },
        { baseUrl: coBaseUrl },
      ),
      handleMcpRequest(
        { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { region: 'ca', resort: 'palisades', origin: 'Sacramento', direction: 'to_mountain' } } },
        { baseUrl: 'https://drive.ski', fetchImpl: caFetch },
      ),
    ]);
    const coSc = assertToolResultContract('get_ski_departure', coRep);
    const caSc = assertToolResultContract('get_ski_departure', caRep);
    assert.equal(coSc.resort.slug, 'breck');
    assert.equal(coSc.origin.hub_id, 'denver');
    assert.equal(caSc.resort.slug, 'palisades');
    assert.equal(caSc.origin.hub_id, 'sacramento');
  } finally {
    coSrv.close();
  }
});

test('submit_feedback uses direct callback when provided and relays via JSON-RPC POST /mcp otherwise', async () => {
  const seenCallback = [];
  const cbReply = await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'submit_feedback',
        arguments: {
          category: 'tool_bug',
          summary: 'Arrive-by rejected 7:45 AM format.',
          tool_name: 'get_ski_departure',
        },
      },
    },
    {
      baseUrl: 'https://drive.ski',
      onSubmitFeedback: async (args) => {
        seenCallback.push(args);
        return { ok: true, feedback_id: 'fb_cb_1', status: 'recorded', delivery: 'queued', note: 'Recorded.' };
      },
    },
  );
  const cbSc = assertToolResultContract('submit_feedback', cbReply);
  assert.equal(cbSc.feedback_id, 'fb_cb_1');
  assert.equal(seenCallback.length, 1);

  const seenRelay = [];
  const relayReply = await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'submit_feedback',
        arguments: {
          category: 'wrong_prediction',
          summary: 'Breck WB took 110m instead of 80m.',
          observed_vs_expected: { predicted_drive_min: 80, actual_drive_min: 110 },
        },
      },
    },
    {
      baseUrl: 'https://drive.ski',
      fetchImpl: async (url, init) => {
        seenRelay.push({ url: String(url), method: init.method, body: JSON.parse(init.body) });
        return new Response(
          JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            result: {
              isError: false,
              content: [{ type: 'text', text: '{}' }],
              structuredContent: { ok: true, feedback_id: 'fb_relay_1', status: 'recorded', delivery: 'queued', note: 'Relayed.' },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      },
    },
  );
  const relaySc = assertToolResultContract('submit_feedback', relayReply);
  assert.equal(relaySc.feedback_id, 'fb_relay_1');
  assert.equal(seenRelay.length, 1);
  assert.equal(seenRelay[0].url, 'https://drive.ski/mcp');
  assert.equal(seenRelay[0].body.method, 'tools/call');
  assert.equal(seenRelay[0].body.params.name, 'submit_feedback');

  const badCatReply = await handleMcpRequest(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'submit_feedback', arguments: { category: 'bogus', summary: 'x' } } },
    { baseUrl: 'https://drive.ski' },
  );
  assert.equal(badCatReply.result.isError, true);
  assert.equal(badCatReply.result.structuredContent, undefined);
});

test('compare_resorts at 1:15 PM midday state: both Boulder->Eldora and Boulder->Vail stay live while only Eldora gets afternoon_laps golden window', async () => {
  const { solveCompareResortOnDay } = await import('../mcp/compare.mjs');
  const turnover = {
    wkdy: { 10: 0.96, 11: 1.0, 12: 0.95, 13: 0.82, 14: 0.59, 15: 0.27, 16: 0.1 },
    wknd: { 10: 0.94, 11: 0.99, 12: 1.0, 13: 0.94, 14: 0.82, 15: 0.61, 16: 0.39 },
    peak_hr_wkdy: 11,
    peak_hr_wknd: 12,
    reopen_rel_occ: 0.92,
    clear_rel_occ: 0.80,
    corral_relief_max_min: 4,
    boot_floor_min: 8,
    source: 'cdot_otis',
  };
  const dayObj = { date: '2026-12-18', horizon_days: 0, day_kind: 'weekday', is_holiday: false };
  const mkTuples = (durS) => [5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map((h) => [h, durS, durS - 180, durS + 300, 0, 0, 75, h < 13 ? 1 : 0]);
  const eldoraRes = solveCompareResortOnDay(
    'eldora',
    {
      slug: 'eldora', name: 'Eldora', lift_open: '09:00', lift_close: '16:00', resort_type: 'day_area',
      park_to_lift_min: 17, has_evening_town: false, routes: { g_co119_boulder: 'CO-119 Boulder Cyn' },
      access_profile: { quiet_weekday_min: 17, parking_turnover: turnover },
    },
    dayObj,
    { wb: { g_co119_boulder: mkTuples(1800) } },
    { g_co119_boulder: { feederS: 300, feederM: 4000 } },
    '2026-12-18 13:15 MST',
    { dir: 'wb', arriveByHour: null, confidenceLevel: 'typical' },
  );
  const vailRes = solveCompareResortOnDay(
    'vail',
    {
      slug: 'vail', name: 'Vail', lift_open: '09:00', lift_close: '15:30', resort_type: 'destination_town',
      park_to_lift_min: 30, has_evening_town: true, routes: { g_i70_morrison: 'I-70 Floyd Hill' },
      access_profile: { quiet_weekday_min: 30, parking_turnover: turnover },
    },
    dayObj,
    { wb: { g_i70_morrison: mkTuples(5700) } },
    { g_i70_morrison: { feederS: 1200, feederM: 24000 } },
    '2026-12-18 13:15 MST',
    { dir: 'wb', arriveByHour: null, confidenceLevel: 'typical' },
  );
  assert.equal(eldoraRes.pastWindow, false, 'Boulder->Eldora at 1:15 PM (35m drive) must remain live for afternoon laps');
  assert.equal(eldoraRes.goldenWindows.length, 1);
  assert.equal(eldoraRes.goldenWindows[0].subkind, 'afternoon_laps');
  assert.ok(eldoraRes.optHour >= 13.25);
  assert.equal(vailRes.pastWindow, false, 'Boulder->Vail at 1:15 PM stays live without judging departure time');
  assert.equal(vailRes.goldenWindows.length, 0, 'Boulder->Vail past closing-laps threshold gets no golden badge');
  assert.ok(vailRes.optHour >= 13.25);
});

test('Phase 3.5 C6 & H1: CA compass polarity, cross-region MCP auto-inference, and drive://regions resource', async () => {
  // 1. Unit checks for cross-region inference helpers
  for (const slug of [
    'palisades', 'palisades-tahoe', 'Palisades Tahoe, CA', 'heavenly', 'northstar',
    'sugarbowl', 'boreal', 'alpine', 'sierra', 'homewood', 'mtrose', 'Mt. Rose', 'diamondpeak',
  ]) {
    assert.equal(inferRegionForResort(slug), 'ca', `Expected resort "${slug}" to infer ca`);
  }
  assert.equal(inferRegionForResort('breck'), 'co');
  assert.equal(inferRegionForResort('steamboat'), null);
  assert.equal(inferRegionForResort('../../etc/passwd'), null);

  for (const corr of ['I-80', 'i80', 'US-50', 'SR-89', 'SR-267', 'NV-431', 'NV-28', 'NV-50', 'NV-207']) {
    assert.equal(inferRegionForCorridor(corr), 'ca', `Expected corridor "${corr}" to infer ca`);
  }
  assert.equal(inferRegionForCorridor('I-70'), 'co');
  assert.equal(inferRegionForCorridor('I-99'), null);

  for (const orig of [
    'Sacramento', 'Sacramento, CA', 'San Francisco', 'SF', 'Oakland', 'San Jose',
    'Roseville', 'Reno', 'Reno, NV', 'Carson City', 'Truckee', 'South Lake Tahoe',
    '95814', '89501', '9q8yyk', '37.7749, -122.4194',
  ]) {
    assert.equal(inferRegionForOrigin(orig), 'ca', `Expected origin "${orig}" to infer ca`);
  }
  assert.equal(inferRegionForOrigin('Denver'), 'co');
  assert.equal(inferRegionForOrigin('New York, NY'), null);

  // Explicit region or non-apex host disables auto-inference override
  assert.equal(inferMcpRegionFromArgs({ region: 'co', resort: 'palisades' }, 'https://drive.ski'), null);
  assert.equal(inferMcpRegionFromArgs({ resort: 'palisades' }, 'https://co.drive.ski'), null);
  assert.equal(inferMcpRegionFromArgs({ resort: 'palisades' }, 'https://drive.ski'), 'ca');
  assert.equal(inferMcpRegionFromArgs({ corridor: 'I-80' }, 'https://drive.ski'), 'ca');
  assert.equal(inferMcpRegionFromArgs({ origin: 'San Francisco' }, 'https://drive.ski'), 'ca');

  // 2. Unit checks for resolveMcpDirection polarity on CA vs Reno catchment vs CO
  const caReg = {
    region_id: 'ca',
    primary_corridor: 'I-80',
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
          catchments: {
            west_slope: { to_mountain: 'EB', from_mountain: 'WB' },
            reno_carson: { to_mountain: 'WB', from_mountain: 'EB' },
          },
        },
        'US-50': { to_mountain: 'EB', from_mountain: 'WB' },
        'SR-89': { to_mountain: 'SB', from_mountain: 'NB' },
      },
    },
  };
  assert.equal(resolveMcpDirection('eb', caReg).dir, 'to_mountain');
  assert.equal(resolveMcpDirection('eastbound', caReg).dir, 'to_mountain');
  assert.equal(resolveMcpDirection('wb', caReg).dir, 'from_mountain');
  assert.equal(resolveMcpDirection('westbound', caReg).dir, 'from_mountain');
  assert.equal(resolveMcpDirection('inbound', caReg).dir, 'to_mountain');
  assert.equal(resolveMcpDirection('outbound', caReg).dir, 'from_mountain');
  assert.equal(resolveMcpDirection('wb', caReg, { corridorId: 'I-80', catchmentId: 'reno_carson' }).dir, 'to_mountain');
  assert.equal(resolveMcpDirection('eb', caReg, { corridorId: 'I-80', catchmentId: 'reno_carson' }).dir, 'from_mountain');
  assert.equal(resolveMcpDirection('wb').dir, 'wb');
  assert.equal(resolveMcpDirection('eb').dir, 'eb');
  assert.equal(resolveMcpDirection('inbound').dir, 'wb');
  assert.equal(resolveMcpDirection('outbound').dir, 'eb');

  // 3. End-to-end apex https://drive.ski/mcp auto-inference + polarity inversion fix
  const caIndex = {
    generated_at_utc: '2026-12-16T14:00:00Z',
    local_time: '2026-12-16 06:00 PST',
    region: {
      ...caReg,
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
      corridors: ['I-80', 'US-50', 'SR-89', 'SR-267', 'NV-431', 'NV-28', 'NV-50', 'NV-207'],
    },
    hubs: [
      { id: 'sacramento', label: 'Sacramento', short: 'Sacramento', lat: 38.5816, lon: -121.4944, geohash: '9qce7r' },
      { id: 'san-francisco', label: 'San Francisco', short: 'SF', lat: 37.7749, lon: -122.4194, geohash: '9q8yyk' },
      { id: 'reno', label: 'Reno (RNO)', short: 'Reno', lat: 39.5296, lon: -119.8138, geohash: '9r4bcs' },
    ],
    resorts: [
      { slug: 'palisades', name: 'Palisades Tahoe', corridor_id: 'SR-89', resort_type: 'destination_town', passes: ['ikon'], lift_open: '09:00', lift_close: '16:00', data_quality: 'high' },
      { slug: 'heavenly', name: 'Heavenly', corridor_id: 'US-50', resort_type: 'destination_town', passes: ['epic'], lift_open: '09:00', lift_close: '16:00', data_quality: 'high' },
    ],
  };
  const caFeeders = {
    bounds: { lat_min: 37.5, lat_max: 39.6, lon_min: -122.5, lon_max: -119.7, step_deg: 2.1, rows: 2, cols: 2 },
    gateways: [{ id: 'g_i80_applegate', short: 'I-80 Donner EB' }],
    places: caIndex.hubs,
    dur_min: [45, 90, 60, 140],
    dist_km: [70, 130, 90, 210],
  };
  const caPalisades = {
    schema_version: '2.0',
    generated_at_utc: '2026-12-16T14:00:00Z',
    local_time: '2026-12-16 06:00 PST',
    resort: {
      slug: 'palisades',
      name: 'Palisades Tahoe',
      short: 'Palisades',
      corridor_id: 'SR-89',
      passes: ['ikon'],
      pass_season: '2026-27',
      lift_open: '09:00',
      lift_close: '16:00',
      park_to_lift_min: 15,
      data_provenance: { data_quality: 'high' },
    },
    active_alerts: [],
    live_corridor: {
      wb: { status: 'SLOW', has_closure: false, coverage_pct: 90, mean_mph: 34, freshness_s: 60 },
      eb: { status: 'FLOWING', has_closure: false, coverage_pct: 88, mean_mph: 62, freshness_s: 60 },
      trip_directions: {
        to_mountain: { key: 'wb', compass: 'EB', status: 'SLOW' },
        from_mountain: { key: 'eb', compass: 'WB', status: 'FLOWING' },
      },
    },
    route_days: [
      {
        date: '2026-12-16',
        day_label: 'Wed Dec 16',
        horizon_days: 0,
        day_kind: 'weekday',
        to_mountain: {
          g_i80_applegate: {
            route: 'I-80 Donner EB',
            compass: 'eb',
            dist_m: 120000,
            hours: [
              { h: 6, m_s: 5100, lo_s: 4800, hi_s: 5700, d_m: 12, st: 'SLOW', cl: false, cf: 80, past: false },
              { h: 7, m_s: 5700, lo_s: 5200, hi_s: 6500, d_m: 22, st: 'SLOW', cl: false, cf: 78, past: false },
            ],
          },
        },
        from_mountain: {
          g_i80_applegate: {
            route: 'I-80 Donner WB',
            compass: 'wb',
            dist_m: 120000,
            hours: [
              { h: 15, m_s: 4800, lo_s: 4500, hi_s: 5300, d_m: 8, st: 'OPEN', cl: false, cf: 82, past: false },
              { h: 16, m_s: 5400, lo_s: 5000, hi_s: 6100, d_m: 18, st: 'SLOW', cl: false, cf: 80, past: false },
            ],
          },
        },
      },
    ],
  };
  const caCompare = {
    schema_version: '2.0',
    generated_at_utc: '2026-12-16T14:00:00Z',
    local_time: '2026-12-16 06:00 PST',
    pass_season: '2026-27',
    valid_dates: ['2026-12-16'],
    resorts: {
      palisades: {
        name: 'Palisades Tahoe', short: 'Palisades', corridor_id: 'SR-89', passes: ['ikon'],
        lift_open: '09:00', lift_close: '16:00', data_quality: 'high',
        live_corridor_status: { wb: 'SLOW', eb: 'FLOWING' },
        trip_directions: { to_mountain: { key: 'wb', compass: 'EB' }, from_mountain: { key: 'eb', compass: 'WB' } },
        routes: { g_i80_applegate: 'I-80 Donner EB' },
      },
    },
    days: [{
      date: '2026-12-16', day_label: 'Wed Dec 16', day_kind: 'weekday', horizon_days: 0, is_holiday: false,
      resorts: {
        palisades: {
          to_mountain: { g_i80_applegate: { compass: 'eb', h: [[6, 5100, 4800, 5700, 12, 0, 80, 0]] } },
          from_mountain: { g_i80_applegate: { compass: 'wb', h: [[15, 4800, 4500, 5300, 8, 0, 82, 0]] } },
        },
      },
    }],
  };
  const caLive = {
    generated_at_utc: '2026-12-16T14:00:00Z',
    local_time: '2026-12-16 06:00 PST',
    corridors: {
      'I-80': { eb: { status: 'SLOW', mean_mph: 34 }, wb: { status: 'FLOWING', mean_mph: 62 } },
      'US-50': { eb: { status: 'FLOWING', mean_mph: 52 } },
    },
    active_alerts: [],
  };

  const caPlaces = {
    p: [
      ['89501', 'Reno', '9r4bcs'],
      ['Reno', 'City', '9r4bcs'],
      ['Sparks', 'City', '9r4bcu'],
      ['95814', 'Sacramento', '9qce7r'],
    ],
  };

  const fetchedUrls = [];
  const multiFetch = async (url) => {
    const s = String(url);
    fetchedUrls.push(s);
    if (s.endsWith('/api/v1/index.json')) return new Response(JSON.stringify(caIndex), { status: 200 });
    if (s.endsWith('/api/v1/feeders.json')) return new Response(JSON.stringify(caFeeders), { status: 200 });
    if (s.endsWith('/api/v1/places.json')) return new Response(JSON.stringify(caPlaces), { status: 200 });
    if (s.endsWith('/api/v1/resorts/palisades.json')) return new Response(JSON.stringify(caPalisades), { status: 200 });
    if (s.endsWith('/api/v1/compare.json')) return new Response(JSON.stringify(caCompare), { status: 200 });
    if (s.endsWith('/api/v1/live.json')) return new Response(JSON.stringify(caLive), { status: 200 });
    return new Response('Not Found', { status: 404 });
  };

  // 3a. get_ski_departure({ resort: "palisades", direction: "eastbound" }) WITHOUT region -> infers CA & Going Up!
  const depEb = assertToolResultContract(
    'get_ski_departure',
    await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_ski_departure', arguments: { resort: 'palisades', origin: 'Sacramento', direction: 'eastbound' } },
      },
      { baseUrl: 'https://drive.ski', fetchImpl: multiFetch },
    ),
  );
  assert.equal(depEb.direction, 'to_mountain');
  assert.equal(depEb.direction_fallback, false);
  assert.equal(depEb.hourly[0].hour, 6, 'CA eastbound must return morning to_mountain curve, not afternoon return');
  assert.equal(depEb.live_corridor.status, 'SLOW');
  assert.match(depEb.short_url, /^https:\/\/ca\.drive\.ski\/\?to=palisades&dir=to_mountain&/);

  // 3b. get_ski_departure({ resort: "palisades", origin: "Sacramento", direction: "wb" }) -> Going Home afternoon curve!
  const depWb = assertToolResultContract(
    'get_ski_departure',
    await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'get_ski_departure', arguments: { resort: 'palisades', origin: 'Sacramento', direction: 'wb' } },
      },
      { baseUrl: 'https://drive.ski', fetchImpl: multiFetch },
    ),
  );
  assert.equal(depWb.direction, 'from_mountain');
  assert.equal(depWb.hourly[0].hour, 15, 'CA westbound from Sacramento must return afternoon from_mountain curve');
  assert.equal(depWb.live_corridor.status, 'FLOWING');

  // 3c. Reno catchment: direction="wb" from Reno -> Going Up morning curve!
  const depRenoWb = assertToolResultContract(
    'get_ski_departure',
    await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_ski_departure', arguments: { resort: 'palisades', origin: 'Reno', direction: 'wb' } },
      },
      { baseUrl: 'https://drive.ski', fetchImpl: multiFetch },
    ),
  );
  assert.equal(depRenoWb.direction, 'to_mountain');
  assert.equal(depRenoWb.origin.hub_id, 'reno');
  assert.equal(depRenoWb.hourly[0].hour, 6);

  // 3d. get_corridor_status({ corridor: "I-80" }) WITHOUT region -> infers CA!
  const corrI80 = assertToolResultContract(
    'get_corridor_status',
    await handleMcpRequest(
      { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'get_corridor_status', arguments: { corridor: 'I-80' } } },
      { baseUrl: 'https://drive.ski', fetchImpl: multiFetch },
    ),
  );
  assert.deepEqual(Object.keys(corrI80.corridors), ['I-80']);

  // 3e. compare_resorts({ origin: "San Francisco" }) WITHOUT region -> infers CA!
  const cmpSf = assertToolResultContract(
    'compare_resorts',
    await handleMcpRequest(
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'compare_resorts', arguments: { origin: 'San Francisco', direction: 'eb' } } },
      { baseUrl: 'https://drive.ski', fetchImpl: multiFetch },
    ),
  );
  assert.equal(cmpSf.direction, 'to_mountain');
  assert.equal(cmpSf.origin.hub_id, 'san-francisco');
  assert.equal(cmpSf.resorts[0].slug, 'palisades');

  // 3e2. compare_resorts({ origin: "89501", direction: "wb" }) resolves Reno ZIP via places.json -> reno_carson -> to_mountain!
  const cmpRenoZip = assertToolResultContract(
    'compare_resorts',
    await handleMcpRequest(
      { jsonrpc: '2.0', id: 502, method: 'tools/call', params: { name: 'compare_resorts', arguments: { origin: '89501', direction: 'wb' } } },
      { baseUrl: 'https://drive.ski', fetchImpl: multiFetch },
    ),
  );
  assert.equal(cmpRenoZip.direction, 'to_mountain', 'Reno ZIP 89501 westbound must resolve to to_mountain, not from_mountain');
  assert.equal(cmpRenoZip.origin.hub_id, 'reno');

  // 3e3. Apex drive.ski with defaultRegion="co" (SkiLLM/edge/worker.mjs dispatch) still auto-infers CA
  const depEdgeApex = assertToolResultContract(
    'get_ski_departure',
    await handleMcpRequest(
      { jsonrpc: '2.0', id: 503, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'palisades', origin: 'Sacramento', direction: 'eb' } } },
      { baseUrl: 'https://drive.ski', defaultRegion: 'co', fetchImpl: multiFetch },
    ),
  );
  assert.equal(depEdgeApex.direction, 'to_mountain');
  assert.equal(depEdgeApex.resort.slug, 'palisades');

  // 3f. prompts/get & resources/read infer CA cleanly without explicit region!
  const prDep = await handleMcpRequest(
    { jsonrpc: '2.0', id: 6, method: 'prompts/get', params: { name: 'plan_ski_departure', arguments: { resort: 'palisades' } } },
    { baseUrl: 'https://drive.ski', fetchImpl: multiFetch },
  );
  assert.match(prDep.result.description, /California · Tahoe/);
  assert.match(prDep.result.messages[0].content.text, /origin="Sacramento"/);
  assert.match(prDep.result.messages[0].content.text, /region="ca"/);

  const prCmp = await handleMcpRequest(
    { jsonrpc: '2.0', id: 7, method: 'prompts/get', params: { name: 'pick_fastest_resort', arguments: { origin: 'San Francisco' } } },
    { baseUrl: 'https://drive.ski', fetchImpl: multiFetch },
  );
  assert.match(prCmp.result.messages[0].content.text, /California · Tahoe/);
  assert.match(prCmp.result.messages[0].content.text, /region="ca"/);

  const resPalisades = await handleMcpRequest(
    { jsonrpc: '2.0', id: 8, method: 'resources/read', params: { uri: 'drive://resorts/palisades-tahoe' } },
    { baseUrl: 'https://drive.ski', fetchImpl: multiFetch },
  );
  assert.equal(resPalisades.error, undefined);
  assert.equal(JSON.parse(resPalisades.result.contents[0].text).resort.slug, 'palisades');

  // 3g. Explicit region="co" takes strict precedence over CA resort/corridor
  const explicitCoResortErr = await handleMcpRequest(
    { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { region: 'co', resort: 'palisades' } } },
    { baseUrl: 'https://drive.ski', fetchImpl: multiFetch },
  );
  assertToolErrorContract(explicitCoResortErr, /^Unknown resort\./);

  const explicitCoCorrErr = await handleMcpRequest(
    { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'get_corridor_status', arguments: { region: 'co', corridor: 'I-80' } } },
    { baseUrl: 'https://drive.ski', fetchImpl: multiFetch },
  );
  assertToolErrorContract(explicitCoCorrErr, /^Unknown corridor\./);

  // 4. drive://regions resource works on apex, subdomain, and GET /mcp worker discovery
  const regApex = await handleMcpRequest(
    { jsonrpc: '2.0', id: 11, method: 'resources/read', params: { uri: 'drive://regions' } },
    { baseUrl: 'https://drive.ski' },
  );
  assert.equal(regApex.error, undefined);
  const regApexData = JSON.parse(regApex.result.contents[0].text);
  assert.equal(regApexData.active_region, 'co');
  assert.equal(regApexData.default_region, 'co');
  assert.equal(regApexData.auto_inference, true);
  assert.deepEqual(regApexData.regions.map((r) => r.region_id), ['co', 'ca']);
  assert.equal(regApexData.regions[1].host, 'https://ca.drive.ski');
  assert.ok(regApexData.regions[1].resorts.includes('palisades'));
  assert.ok(regApexData.regions[1].corridors.includes('I-80'));

  const regCa = await handleMcpRequest(
    { jsonrpc: '2.0', id: 12, method: 'resources/read', params: { uri: 'drive://regions' } },
    { baseUrl: 'https://ca.drive.ski' },
  );
  assert.equal(JSON.parse(regCa.result.contents[0].text).active_region, 'ca');

  assert.ok(fetchedUrls.every((u) => u.startsWith('https://ca.drive.ski/')));

  // 5. Non-subdomain baseUrl + defaultRegion="ca" honors CA uniformly across tools, prompts, and resources
  const localBase = 'http://127.0.0.1:18787';
  const localCmp = assertToolResultContract(
    'compare_resorts',
    await handleMcpRequest(
      { jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'compare_resorts', arguments: { direction: 'eb' } } },
      { baseUrl: localBase, defaultRegion: 'ca', fetchImpl: multiFetch },
    ),
  );
  assert.equal(localCmp.direction, 'to_mountain');
  assert.match(localCmp.resorts[0].short_url, /^https:\/\/ca\.drive\.ski\//);

  const localCorr = assertToolResultContract(
    'get_corridor_status',
    await handleMcpRequest(
      { jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'get_corridor_status', arguments: {} } },
      { baseUrl: localBase, defaultRegion: 'ca', fetchImpl: multiFetch },
    ),
  );
  assert.ok('I-80' in localCorr.corridors);

  const localPrompt = await handleMcpRequest(
    { jsonrpc: '2.0', id: 15, method: 'prompts/get', params: { name: 'pick_fastest_resort', arguments: {} } },
    { baseUrl: localBase, defaultRegion: 'ca', fetchImpl: multiFetch },
  );
  assert.match(localPrompt.result.messages[0].content.text, /origin="Sacramento"/);
  assert.match(localPrompt.result.messages[0].content.text, /California · Tahoe/);

  const localRes = await handleMcpRequest(
    { jsonrpc: '2.0', id: 16, method: 'resources/read', params: { uri: 'drive://resorts/palisades' } },
    { baseUrl: localBase, defaultRegion: 'ca', fetchImpl: multiFetch },
  );
  assert.equal(localRes.error, undefined);
  assert.equal(JSON.parse(localRes.result.contents[0].text).resort.slug, 'palisades');

  const localRegions = await handleMcpRequest(
    { jsonrpc: '2.0', id: 17, method: 'resources/read', params: { uri: 'drive://regions' } },
    { baseUrl: localBase, defaultRegion: 'ca' },
  );
  assert.equal(JSON.parse(localRegions.result.contents[0].text).active_region, 'ca');
});

test('MCP read-only profile (/mcp/readonly & ?mode=readonly), canonical top-level url, summary links, aliases, and CO/CA byte caps', async () => {
  const { READONLY_TOOL_DEFINITIONS, isReadOnlyMcpUrl, resolveMcpResortSlug } = await import('../mcp/tools.mjs');

  assert.equal(READONLY_TOOL_DEFINITIONS.length, 5);
  assert.ok(READONLY_TOOL_DEFINITIONS.every((t) => t.annotations?.readOnlyHint === true));
  // Ratchet: JSON Schema `required` arrays across every tool inputSchema/outputSchema must have uniqueItems (no duplicate keys)
  const checkUniqueRequired = (node, label) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node.required)) {
      assert.equal(new Set(node.required).size, node.required.length, `Duplicate required keys in ${label}: ${node.required.join(',')}`);
    }
    for (const [k, v] of Object.entries(node)) {
      if (v && typeof v === 'object') checkUniqueRequired(v, `${label}.${k}`);
    }
  };
  for (const t of TOOL_DEFINITIONS) {
    checkUniqueRequired(t.inputSchema, `${t.name}.inputSchema`);
    checkUniqueRequired(t.outputSchema, `${t.name}.outputSchema`);
  }
  assert.equal(isReadOnlyMcpUrl('https://drive.ski/mcp/readonly'), true);
  assert.equal(isReadOnlyMcpUrl('https://drive.ski/mcp?mode=readonly'), true);
  assert.equal(isReadOnlyMcpUrl('https://drive.ski/mcp?readonly=1'), true);
  assert.equal(isReadOnlyMcpUrl('https://drive.ski/mcp'), false);

  // Expanded natural-language resort aliases
  for (const [alias, expected] of [
    ['a-basin', 'abasin'],
    ['arapahoe', 'abasin'],
    ['winterpark', 'wp'],
    ['beaver', 'bc'],
    ['eldora mountain', 'eldora'],
    ['loveland ski area', 'loveland'],
    ['vail mountain', 'vail'],
    ['keystone resort', 'keystone'],
  ]) {
    assert.equal(resolveMcpResortSlug(alias), expected, `Alias "${alias}" should resolve to ${expected}`);
  }

  // Read-only handleMcpRequest exposes 5 read-only tools and rejects submit_feedback with -32602
  const roInit = await handleMcpRequest(
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } },
    { readOnly: true },
  );
  const roTools = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { readOnly: true });
  const roBlocked = await handleMcpRequest(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'submit_feedback', arguments: { category: 'other', summary: 'Blocked in readonly' } } },
    { readOnly: true },
  );
  assert.equal(/submit_feedback/i.test(roInit.result.instructions), false);
  assert.equal(roTools.result.tools.length, 5);
  assert.ok(roTools.result.tools.every((t) => t.annotations?.readOnlyHint === true));
  assert.equal(roBlocked.error.code, -32602);
  assert.match(roBlocked.error.message, /read-only/i);

  // Live local fixtures: verify top-level `url`, embedded `summary` link, and strict byte bounds
  const coFetch = async (u) => {
    const rel = new URL(String(u)).pathname.replace(/^\/+/, '');
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    return new Response(text, { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const [depReply, cmpReply, corReply, listReply, recReply] = await Promise.all([
    handleMcpRequest({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'breck', origin: 'Denver' } } }, { fetchImpl: coFetch }),
    handleMcpRequest({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'compare_resorts', arguments: { origin: 'Denver' } } }, { fetchImpl: coFetch }),
    handleMcpRequest({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'get_corridor_status', arguments: { corridor: 'I-70' } } }, { fetchImpl: coFetch }),
    handleMcpRequest({ jsonrpc: '2.0', id: 13, method: 'tools/call', params: { name: 'list_resorts', arguments: {} } }, { fetchImpl: coFetch }),
    handleMcpRequest({ jsonrpc: '2.0', id: 14, method: 'tools/call', params: { name: 'get_accuracy_receipts', arguments: { detail: 'summary' } } }, { fetchImpl: coFetch }),
  ]);

  const depSc = assertToolResultContract('get_ski_departure', depReply);
  assert.equal(depSc.url, depSc.short_url);
  assert.ok(depSc.summary.includes(depSc.short_url), 'get_ski_departure summary must include live short_url');
  assert.ok(Buffer.byteLength(JSON.stringify(depSc), 'utf8') <= 8192, `get_ski_departure bytes=${Buffer.byteLength(JSON.stringify(depSc), 'utf8')} exceeds 8192`);

  const cmpSc = assertToolResultContract('compare_resorts', cmpReply);
  assert.equal(cmpSc.url, cmpSc.resorts[0].short_url);
  assert.equal('url' in cmpSc.resorts[0], false, 'compare_resorts items keep short_url only to stay within 7168 B budget');
  assert.ok(cmpSc.summary.includes(cmpSc.url), 'compare_resorts summary must include top live url');
  assert.ok(Buffer.byteLength(JSON.stringify(cmpSc), 'utf8') <= 7168, `compare_resorts CO bytes=${Buffer.byteLength(JSON.stringify(cmpSc), 'utf8')} exceeds 7168`);

  const corSc = assertToolResultContract('get_corridor_status', corReply);
  assert.equal(corSc.url, 'https://drive.ski/corridors/i-70/?utm_source=mcp');

  const listSc = assertToolResultContract('list_resorts', listReply);
  assert.equal(listSc.url, 'https://drive.ski/?utm_source=mcp');

  const recSc = assertToolResultContract('get_accuracy_receipts', recReply);
  assert.equal(recSc.url, 'https://drive.ski/?utm_source=mcp');

  // Verify manifest resort list matches region registry slugs (no drifted slugs like kirkwood)
  const depTool = MANIFEST.tools.find((t) => t.name === 'get_ski_departure');
  const resortDesc = String(depTool?.inputSchema?.properties?.resort?.description || '');
  assert.equal(/\bkirkwood\b/i.test(resortDesc), false, 'manifest must not list non-catalog slug kirkwood');
  const caMatch = resortDesc.match(/CA:\s*([^)]+)\)/);
  assert.ok(caMatch, 'manifest resort description must list CA slugs');
  const caManifestSlugs = caMatch[1].split(',').map((s) => s.trim()).filter(Boolean);
  assert.equal(caManifestSlugs.length, 10, 'manifest must list all 10 CA resorts');
  for (const slug of caManifestSlugs) {
    assert.equal(inferRegionForResort(slug), 'ca', `manifest CA slug ${slug} must resolve to ca`);
  }

  // Verify real 10-resort CA Tahoe compare_resorts payload stays <= 7168 B
  const caResorts = ['palisades', 'alpine', 'northstar', 'heavenly', 'sugarbowl', 'boreal', 'sierra', 'mtrose', 'diamondpeak', 'homewood'];
  const caFeed = {
    schema_version: '2.1',
    generated_at_utc: '2026-12-20T14:00:00Z',
    local_time: '2026-12-20 06:00 PST',
    pass_season: '2026-27',
    tuple_fields: ['h', 's', 'lo', 'hi', 'd', 'w', 'c', 'x'],
    valid_dates: ['2026-12-20'],
    resorts: Object.fromEntries(
      caResorts.map((slug) => [
        slug,
        {
          name: slug.charAt(0).toUpperCase() + slug.slice(1),
          corridor_id: 'I-80',
          passes: ['ikon'],
          lift_open: '09:00',
          lift_close: '16:00',
          resort_type: 'destination',
          data_quality: 'high',
          corridor_status: 'OPEN',
          routes: { i80: 'I-80 Donner' },
        },
      ]),
    ),
    days: [
      {
        date: '2026-12-20',
        day_label: 'Sun Dec 20',
        day_kind: 'weekend',
        horizon_days: 0,
        resorts: Object.fromEntries(
          caResorts.map((slug) => [
            slug,
            { to_mountain: { i80: { compass: 'eb', h: [[6, 7200, 6800, 7900, 12, 0, 82, 0], [7, 7800, 7200, 8600, 22, 0, 78, 0]] } } },
          ]),
        ),
      },
    ],
  };
  const caIdx = {
    region: {
      region_id: 'ca', name: 'California · Tahoe', short_name: 'Tahoe',
      origin: 'https://ca.drive.ski', timezone: 'America/Los_Angeles',
      corridors: ['I-80', 'US-50', 'SR-89', 'SR-267', 'NV-431'],
      bounds: { lat_min: 37.0, lat_max: 40.5, lon_min: -123.0, lon_max: -119.0 },
      default_geohash: '9qce8m', default_hub_label: 'Sacramento',
      direction_semantics: { to_mountain_key: 'to_mountain', from_mountain_key: 'from_mountain' },
    },
    hubs: [{ id: 'sacramento', label: 'Sacramento', geohash: '9qce8m', lat: 38.58, lon: -121.49 }],
    resorts: caResorts.map((slug) => ({ slug, name: slug, corridor_id: 'I-80' })),
  };
  const caFeeders = {
    schema_version: '2.1',
    bounds: { lat_min: 37.0, lat_max: 40.5, lon_min: -123.0, lon_max: -119.0, step_deg: 3.5, rows: 2, cols: 2 },
    gateways: [{ id: 'i80', short: 'I-80 Donner' }],
    places: caIdx.hubs,
    dur_min: [10, 10, 10, 10],
    dist_km: [15, 15, 15, 15],
  };
  const caFetch = async (u) => {
    const s = String(u);
    const payload = s.includes('compare.json') ? caFeed : s.includes('feeders.json') ? caFeeders : caIdx;
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
  };
  const caCmpReply = await handleMcpRequest(
    { jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'compare_resorts', arguments: { origin: 'Sacramento', region: 'ca' } } },
    { baseUrl: 'https://ca.drive.ski', defaultRegion: 'ca', fetchImpl: caFetch },
  );
  const caCmpSc = assertToolResultContract('compare_resorts', caCmpReply);
  assert.ok(caCmpSc.url.startsWith('https://ca.drive.ski/'));
  assert.ok(Buffer.byteLength(JSON.stringify(caCmpSc), 'utf8') <= 7168, `compare_resorts CA 11-resort bytes=${Buffer.byteLength(JSON.stringify(caCmpSc), 'utf8')} exceeds 7168`);

  // Worst-case 4 advisories + 3 events payload stays <= 8192 B and passes strict manifest outputSchema
  const eldoraFeed = JSON.parse(fs.readFileSync(path.join(ROOT, 'api/v1/resorts/eldora.json'), 'utf8'));
  const targetDate = eldoraFeed.route_days?.[1]?.date || eldoraFeed.route_days?.[0]?.date || '2026-12-21';
  eldoraFeed.resort.ops_context = {
    ...(eldoraFeed.resort.ops_context || {}),
    daily_events: [
      { title: 'Demo Fest', category: 'festival', impact: 'moderate', note: 'Busy base area', start_date: targetDate, end_date: targetDate },
      { title: 'Yule Fest', category: 'festival', impact: 'moderate', note: 'Solstice gathering', start_date: targetDate, end_date: targetDate },
      { title: 'Corona Opening', category: 'terrain_opening', impact: 'low', note: 'New terrain', start_date: targetDate, end_date: targetDate },
    ],
    operational_advisories: [
      { category: 'limited_operations', severity: 'disrupted', scopes: ['all_operations', 'lifts', 'base_services'], start_date: targetDate, end_date: targetDate },
      { category: 'power_outage', severity: 'disrupted', scopes: ['all_operations', 'base_services'], start_date: targetDate, end_date: targetDate },
      { category: 'high_wind', severity: 'advisory', scopes: ['upper_mountain', 'lifts'], start_date: targetDate, end_date: targetDate },
      { category: 'uphill_closed', severity: 'closed', scopes: ['uphill', 'nordic'], start_date: targetDate, end_date: targetDate },
    ],
  };
  const advFetch = async (u) => {
    const rel = new URL(String(u)).pathname.replace(/^\/+/, '');
    if (rel === 'api/v1/resorts/eldora.json') {
      return new Response(JSON.stringify(eldoraFeed), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    return new Response(text, { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const advDepReply = await handleMcpRequest(
    { jsonrpc: '2.0', id: 16, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'eldora', origin: 'Boulder', date: targetDate } } },
    { fetchImpl: advFetch },
  );
  const advDepSc = assertToolResultContract('get_ski_departure', advDepReply);
  assert.equal(advDepSc.resort_ops.advisories.length, 3);
  assert.equal(advDepSc.resort_ops.advisories[0].category, 'limited_operations');
  assert.match(advDepSc.summary, /Resort ops: Limited ops · power & wind\./, 'get_ski_departure summary must surface active disruption');
  assert.ok(Buffer.byteLength(JSON.stringify(advDepSc), 'utf8') <= 8192, `worst-case advisory get_ski_departure bytes=${Buffer.byteLength(JSON.stringify(advDepSc), 'utf8')} exceeds 8192`);

  // Full resort closure (no_operations) triggers DONT_GO in get_ski_departure for wb, stays open for eb
  const closedEldora = structuredClone(eldoraFeed);
  closedEldora.resort.ops_context.operational_advisories = [
    { category: 'no_operations', severity: 'closed', scopes: ['all_operations'], start_date: targetDate, end_date: targetDate },
  ];
  const closedFetch = async (u) => {
    const rel = new URL(String(u)).pathname.replace(/^\/+/, '');
    if (rel === 'api/v1/resorts/eldora.json') {
      return new Response(JSON.stringify(closedEldora), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(fs.readFileSync(path.join(ROOT, rel), 'utf8'), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const closedUpSc = assertToolResultContract(
    'get_ski_departure',
    await handleMcpRequest(
      { jsonrpc: '2.0', id: 161, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'eldora', origin: 'Boulder', date: targetDate, direction: 'wb', arrive_by: '09:00' } } },
      { fetchImpl: closedFetch },
    ),
  );
  assert.equal(closedUpSc.verdict, 'DONT_GO');
  assert.equal(closedUpSc.estimated_at_lift_local, null);
  assert.equal(closedUpSc.golden_window_status, 'none');
  assert.match(closedUpSc.golden_window_summary, /is closed \(no alpine operations\)/);
  assert.equal(closedUpSc.alert_tone, 'danger');
  assert.match(closedUpSc.alert_headline, /Closed · No Operations/);
  assert.equal(closedUpSc.arrive_by_recommendation.feasible, false);
  assert.match(closedUpSc.arrive_by_recommendation.note, /is closed/);
  assert.match(closedUpSc.summary, /^Do not go: Eldora.*closed/);

  const closedHomeSc = assertToolResultContract(
    'get_ski_departure',
    await handleMcpRequest(
      { jsonrpc: '2.0', id: 162, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'eldora', origin: 'Boulder', date: targetDate, direction: 'eb' } } },
      { fetchImpl: closedFetch },
    ),
  );
  assert.notEqual(closedHomeSc.verdict, 'DONT_GO');
  assert.equal(closedHomeSc.golden_window_status, 'none');
  assert.equal(closedHomeSc.golden_windows.length, 0);
  assert.doesNotMatch(closedHomeSc.summary, /last chair/i);

  // Worst-case storm + 6 alerts + 4 live stretches/incidents + 10 past observed actuals + miss_explanation + 3 events + 3 advisories + arrive_by stays <= 8192 B
  const stormFeed = structuredClone(eldoraFeed);
  stormFeed.resort.data_provenance = {
    ...(stormFeed.resort.data_provenance || {}),
    caveat: 'Long storm coverage caveat explaining mixed sensor availability across mountain canyon zones during winter advisories and high-wind weather events.',
  };
  stormFeed.resort.escape_note = 'Check US-6 Clear Creek and CO-72 Coal Creek alternates before committing into upper canyon climbs during heavy winter storms.';
  stormFeed.resort.ops_context = {
    ...(eldoraFeed.resort.ops_context || {}),
    vms_parking_alert: 'FULL: ELDORA BASE LOTS FULL - TURN AROUND AT SHELF ROAD INTERSECTION',
  };
  stormFeed.active_alerts = Array.from({ length: 6 }, (_, i) => ({
    event: `Winter Storm Warning #${i + 1}`,
    severity: 'Severe',
    headline: `Heavy snow and 70 mph ridge winds expected across Front Range mountain corridors and passes through Tuesday morning (#${i + 1})`,
    onset: `${targetDate}T04:00:00-07:00`,
    ends: `${targetDate}T22:00:00-07:00`,
  }));
  stormFeed.live_corridor = {
    wb: {
      status: 'CONGESTED',
      mean_mph: 18,
      coverage_pct: 85,
      has_closure: false,
      freshness_s: 60,
      traction_law_summary: 'Passenger Vehicle Traction Law Active MP 210-259',
      chain_law_summary: 'Commercial Chain Law Active MP 210-259',
      road_condition: 'snow_packed',
      worst_stretches: Array.from({ length: 4 }, (_, i) => ({ label: `Stretch ${i} Heavy Congestion Segment`, mp_range: `MP ${210 + i * 5}-${214 + i * 5}`, mean_mph: 14 + i, status: 'CONGESTED' })),
      blocked_stretches: Array.from({ length: 4 }, (_, i) => ({ label: `Blocked Zone ${i} Snowslide`, mp_range: `MP ${220 + i * 2}-${221 + i * 2}`, mean_mph: 0, status: 'CLOSED' })),
      incidents: Array.from({ length: 4 }, (_, i) => ({ type: `Multi-vehicle spinout blocking right lane (#${i})`, severity: 'MAJOR', mp: 215 + i, is_closure: false })),
    },
  };
  const targetDayObj = stormFeed.route_days.find((d) => d.date === targetDate) || stormFeed.route_days[0];
  for (const gw of Object.values(targetDayObj.wb || {})) {
    for (const h of (gw.hours || [])) {
      h.r = 'Heavy snowpacked climb with severe blowing snow and slow commercial vehicles along canyon grades';
      h.attr = { t: 22, w: 18, l: 12 };
      h.sn = 6.5;
      h.tc = -9;
      h.past = true;
      h.act_s = (h.m_s || 3600) + 1800;
      h.act_st = 'settled';
      h.act_scope = 'trunk';
      h.act_mph = 21;
      h.act_r = 'Active blizzard slowdown and spinouts';
    }
  }
  const stormFetch = async (u) => {
    const rel = new URL(String(u)).pathname.replace(/^\/+/, '');
    if (rel === 'api/v1/resorts/eldora.json') {
      return new Response(JSON.stringify(stormFeed), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(fs.readFileSync(path.join(ROOT, rel), 'utf8'), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const stormDepSc = assertToolResultContract(
    'get_ski_departure',
    await handleMcpRequest(
      { jsonrpc: '2.0', id: 163, method: 'tools/call', params: { name: 'get_ski_departure', arguments: { resort: 'eldora', origin: 'Boulder', date: targetDate, arrive_by: '09:00' } } },
      { fetchImpl: stormFetch },
    ),
  );
  assert.ok(Buffer.byteLength(JSON.stringify(stormDepSc), 'utf8') <= 8192, `worst-case storm get_ski_departure bytes=${Buffer.byteLength(JSON.stringify(stormDepSc), 'utf8')} exceeds 8192`);

  // Verify compare_resorts sorts/validates unsorted + malformed advisories via resolveOpsCueForDate
  const caFeedWithAdvs = structuredClone(caFeed);
  caFeedWithAdvs.resorts[caResorts[0]].passes = ['epic'];
  caFeedWithAdvs.resorts[caResorts[0]].ops_summary = {
    daily_events: [{ title: 'Base Event', start_date: '2026-12-20', end_date: '2026-12-20' }],
    operational_advisories: [
      { category: 'major_event', severity: 'info', scopes: ['base_services'], start_date: '2026-12-20', end_date: '2026-12-20' },
      { category: 'bogus_cat', severity: 'EXTREME', scopes: ['all_operations'], start_date: '2026-12-20', end_date: '2026-12-20' },
      { category: 'power_outage', severity: 'DISRUPTED', scopes: ['all_operations'], start_date: '2026-12-20', end_date: '2026-12-20' },
      { category: 'no_operations', severity: 'closed', scopes: ['all_operations'], start_date: '2026-12-20', end_date: '2026-12-20' },
    ],
    wind_hold_risk: 'HIGH',
  };
  const caAdvFetch = async (u) => {
    const s = String(u);
    const payload = s.includes('compare.json') ? caFeedWithAdvs : s.includes('feeders.json') ? caFeeders : caIdx;
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
  };
  const caAdvCmpReply = await handleMcpRequest(
    { jsonrpc: '2.0', id: 17, method: 'tools/call', params: { name: 'compare_resorts', arguments: { origin: 'Sacramento', region: 'ca', pass: 'epic' } } },
    { baseUrl: 'https://ca.drive.ski', defaultRegion: 'ca', fetchImpl: caAdvFetch },
  );
  const caAdvCmpSc = assertToolResultContract('compare_resorts', caAdvCmpReply);
  assert.equal(caAdvCmpSc.resorts[0].verdict, 'DONT_GO');
  assert.equal(caAdvCmpSc.resorts[0].golden_window_clock, null);
  assert.deepEqual(caAdvCmpSc.resorts[0].advisories, [
    { category: 'no_operations', severity: 'closed' },
    { category: 'power_outage', severity: 'disrupted' },
  ]);
  assert.ok(Buffer.byteLength(JSON.stringify(caAdvCmpSc), 'utf8') <= 7168, `compare_resorts CA advisories bytes=${Buffer.byteLength(JSON.stringify(caAdvCmpSc), 'utf8')} exceeds 7168`);

  // compare_resorts demotes closed resort below open resorts and tags disrupted open resorts in summary
  const caRankFeed = structuredClone(caFeed);
  caRankFeed.days[0].resorts[caResorts[0]].to_mountain.i80 = { compass: 'eb', h: [[6, 3600, 3400, 3900, 0, 0, 90, 0]] }; // fastest drive but closed
  caRankFeed.resorts[caResorts[0]].ops_summary = {
    operational_advisories: [{ category: 'no_operations', severity: 'closed', scopes: ['all_operations'], start_date: '2026-12-20', end_date: '2026-12-20' }],
  };
  caRankFeed.days[0].resorts[caResorts[1]].to_mountain.i80 = { compass: 'eb', h: [[6, 4800, 4500, 5200, 5, 0, 88, 0]] }; // fastest open, disrupted
  caRankFeed.resorts[caResorts[1]].ops_summary = {
    operational_advisories: [
      { category: 'limited_operations', severity: 'disrupted', scopes: ['lifts'], start_date: '2026-12-20', end_date: '2026-12-20' },
      { category: 'power_outage', severity: 'disrupted', scopes: ['all_operations'], start_date: '2026-12-20', end_date: '2026-12-20' },
    ],
  };
  const caRankReply = await handleMcpRequest(
    { jsonrpc: '2.0', id: 171, method: 'tools/call', params: { name: 'compare_resorts', arguments: { origin: 'Sacramento', region: 'ca' } } },
    {
      baseUrl: 'https://ca.drive.ski',
      defaultRegion: 'ca',
      fetchImpl: async (u) => {
        const s = String(u);
        const payload = s.includes('compare.json') ? caRankFeed : s.includes('feeders.json') ? caFeeders : caIdx;
        return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
      },
    },
  );
  const caRankSc = assertToolResultContract('compare_resorts', caRankReply);
  assert.equal(caRankSc.resorts[0].slug, caResorts[1], 'Fastest open resort must rank #1 ahead of closed resort');
  const closedRow = caRankSc.resorts[caRankSc.resorts.length - 1];
  assert.equal(closedRow.slug, caResorts[0], 'Closed resort must be demoted to bottom');
  assert.equal(closedRow.optimal_depart_hour, closedRow.best_hour, 'Closed resort optimal_depart_hour must match best_hour (not wiped golden window)');
  assert.match(caRankSc.summary, /Limited ops · power outage/, 'compare_resorts summary must flag top-3 disruption');

  // Pathological storm-wide budget test: all 10 resorts with 185-char caveats + 4 advisories + events + wind holds stay <= 7168 B and shed caveats before advisories
  const caStormFeed = structuredClone(caFeed);
  const longCaveat = 'Telemetry coverage along canyon approaches is partial during winter weather events; mountain segments rely on historical probe blends and NWS forecasts with elevated uncertainty bounds.';
  for (const slug of caResorts) {
    caStormFeed.resorts[slug].caveat = longCaveat;
    caStormFeed.resorts[slug].ops_summary = structuredClone(caFeedWithAdvs.resorts[caResorts[0]].ops_summary);
  }
  const caStormFetch = async (u) => {
    const s = String(u);
    const payload = s.includes('compare.json') ? caStormFeed : s.includes('feeders.json') ? caFeeders : caIdx;
    return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
  };
  const caStormReply = await handleMcpRequest(
    { jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: 'compare_resorts', arguments: { origin: 'Sacramento', region: 'ca' } } },
    { baseUrl: 'https://ca.drive.ski', defaultRegion: 'ca', fetchImpl: caStormFetch },
  );
  const caStormSc = assertToolResultContract('compare_resorts', caStormReply);
  assert.equal(caStormSc.resorts[0].advisories[0].category, 'no_operations');
  assert.ok(Buffer.byteLength(JSON.stringify(caStormSc), 'utf8') <= 7168, `compare_resorts CA storm bytes=${Buffer.byteLength(JSON.stringify(caStormSc), 'utf8')} exceeds 7168`);

  // All-open 10-resort disrupted storm (full golden windows + top-3 tags + 185-char caveats) stays <= 7168 B
  const caOpenStormFeed = structuredClone(caFeed);
  for (const slug of caResorts) {
    caOpenStormFeed.resorts[slug].caveat = longCaveat;
    caOpenStormFeed.resorts[slug].ops_summary = {
      daily_events: [{ title: 'Storm Demo Event', start_date: '2026-12-20', end_date: '2026-12-20' }],
      operational_advisories: [
        { category: 'limited_operations', severity: 'disrupted', scopes: ['lifts'], start_date: '2026-12-20', end_date: '2026-12-20' },
        { category: 'power_outage', severity: 'disrupted', scopes: ['all_operations'], start_date: '2026-12-20', end_date: '2026-12-20' },
      ],
      wind_hold_risk: 'HIGH',
    };
  }
  const caOpenStormReply = await handleMcpRequest(
    { jsonrpc: '2.0', id: 19, method: 'tools/call', params: { name: 'compare_resorts', arguments: { origin: 'Sacramento', region: 'ca' } } },
    {
      baseUrl: 'https://ca.drive.ski',
      defaultRegion: 'ca',
      fetchImpl: async (u) => {
        const s = String(u);
        const payload = s.includes('compare.json') ? caOpenStormFeed : s.includes('feeders.json') ? caFeeders : caIdx;
        return { ok: true, status: 200, json: async () => payload, text: async () => JSON.stringify(payload) };
      },
    },
  );
  const caOpenStormSc = assertToolResultContract('compare_resorts', caOpenStormReply);
  assert.equal(caOpenStormSc.resorts[0].verdict, 'LEAVE_NOW');
  assert.equal(caOpenStormSc.resorts[0].advisories?.[0]?.category, 'limited_operations');
  assert.ok(Buffer.byteLength(JSON.stringify(caOpenStormSc), 'utf8') <= 7168, `compare_resorts CA open-storm bytes=${Buffer.byteLength(JSON.stringify(caOpenStormSc), 'utf8')} exceeds 7168`);
});

test('MCP summary and alert_headline mirror web UI cues: weather peak driver, upcoming alert onset, wind holds, afternoon timing, and non-judgmental post-curve copy', () => {
  const ebVm = {
    dir: 'eb',
    origin: { displayLabel: 'Denver' },
    resort: { short: 'Beaver Creek', name: 'Beaver Creek', corridorId: 'I-70', liftOpen: '09:00', liftClose: '16:00' },
    date: { key: 'today', date: '2026-12-21', shortLabel: 'Today' },
    verdict: 'GO',
    pastWindow: false,
    recommendedRoute: 'I-70 Floyd Hill',
    activeAlerts: [
      { event: 'Winter Weather Advisory', onset: '2026-12-21T17:00:00-07:00', ends: '2026-12-22T17:00:00-07:00' },
    ],
    hourly: [
      { hour: 16, label: '4:00 PM', durationS: 7382, durationHuman: '2h03m', delayMin: 9, past: false, closed: false, attr: { t: 0, w: 10, l: 0 }, snowMmH: 0.8, reason: 'high winds' },
      { hour: 17, label: '5:00 PM', durationS: 8436, durationHuman: '2h21m', delayMin: 26, past: false, closed: false, attr: { t: 5, w: 25, l: 0 }, snowMmH: 8.5, reason: 'snow showers, high winds' },
      { hour: 19, label: '7:00 PM', durationS: 8712, durationHuman: '2h25m', delayMin: 31, past: false, closed: false, attr: { t: 5, w: 25, l: 0 }, snowMmH: 8.5, reason: 'snow showers, high winds' },
    ],
  };
  const ebSummary = buildDepartureSummaryMcp({
    vm: ebVm,
    optHour: 16,
    optPt: ebVm.hourly[0],
    breakdown: { clear_road_min: 114, delay_min: 9, traffic_min: 0, weather_min: 9, live_min: 0 },
    estArrival: '6:03 PM',
    estAtLift: null,
    detour: null,
    candidatesAtOpt: [],
    opsInfo: { advisories: [], windRisk: 'HIGH', maxGustMph: 44 },
  });
  assert.match(ebSummary, /Wind hold risk \(44 mph gusts\)/);
  assert.match(ebSummary, /Later peak 2h25m at 7:00 PM driven by snow \(\+25m weather vs \+5m traffic\)/);
  assert.match(ebSummary, /Winter Weather Advisory from 5p/);

  // Midday WB at 12:30 PM shows afternoon time-to-close instead of "(first chair 09:00)" or "Golden window has passed"
  const wbVm = {
    ...ebVm,
    dir: 'wb',
    goldenWindowStatus: 'passed',
    goldenWindows: [],
    hourly: [{ hour: 12.5, label: '12:30 PM', durationS: 6960, durationHuman: '1h56m', delayMin: 2, past: false, closed: false }],
  };
  const wbSummary = buildDepartureSummaryMcp({
    vm: wbVm,
    optHour: 12.5,
    optPt: wbVm.hourly[0],
    breakdown: { clear_road_min: 116, delay_min: 0, traffic_min: 0, weather_min: 0, live_min: 0 },
    estArrival: '2:26 PM',
    estAtLift: '2:56 PM',
    effAccessMin: 30,
    detour: null,
    candidatesAtOpt: [],
    opsInfo: { advisories: [], windRisk: 'HIGH', maxGustMph: 44 },
  });
  assert.match(wbSummary, /before 4:00 PM close/);
  assert.doesNotMatch(wbSummary, /first chair 09:00|has passed/i);

  // Post-curve state gives actionable live duration without "window has passed"
  const postCurveSummary = buildDepartureSummaryMcp({
    vm: { ...wbVm, pastWindow: true, hourly: [{ hour: 14, label: '2:00 PM', durationS: 7140, durationHuman: '1h59m', route: 'I-70 Floyd Hill', past: true, closed: false }] },
    optHour: null,
    optPt: null,
  });
  assert.match(postCurveSummary, /Live right now.*~1h59m/);
  assert.doesNotMatch(postCurveSummary, /window has passed/i);
});

test('MCP 2026-07-28 stateless server/discover returns complete cached metadata for full and readonly profiles', async () => {
  const { SERVER_INFO, SERVER_INSTRUCTIONS, READONLY_SERVER_INSTRUCTIONS } = await import('../mcp/tools.mjs');
  assert.ok(SERVER_INSTRUCTIONS.length >= 450 && SERVER_INSTRUCTIONS.length <= 700, `instructions len=${SERVER_INSTRUCTIONS.length}`);
  assert.ok(READONLY_SERVER_INSTRUCTIONS.length >= 450 && READONLY_SERVER_INSTRUCTIONS.length <= 650, `ro instructions len=${READONLY_SERVER_INSTRUCTIONS.length}`);
  assert.equal(/submit_feedback|402|\u2014/i.test(READONLY_SERVER_INSTRUCTIONS), false);

  const full = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: {} });
  assert.equal(full.error, undefined);
  assert.equal(full.result.resultType, 'complete');
  assert.deepEqual(full.result.supportedVersions, ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
  assert.deepEqual(full.result.capabilities, { tools: {}, resources: {}, prompts: {} });
  assert.deepEqual(full.result._meta['io.modelcontextprotocol/serverInfo'], SERVER_INFO);
  assert.equal(full.result.instructions, SERVER_INSTRUCTIONS);
  assert.equal(full.result.ttlMs, 3600000);
  assert.equal(full.result.cacheScope, 'public');

  const ro = await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'server/discover',
      params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' } },
    },
    { readOnly: true },
  );
  assert.equal(ro.error, undefined);
  assert.equal(ro.result.resultType, 'complete');
  assert.equal(ro.result._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
  assert.deepEqual(ro.result._meta['io.modelcontextprotocol/serverInfo'], SERVER_INFO);
  assert.equal(ro.result.instructions, READONLY_SERVER_INSTRUCTIONS);
  assert.equal(/submit_feedback|402/i.test(ro.result.instructions), false);
  assert.equal(ro.result.ttlMs, 3600000);
  assert.equal(ro.result.cacheScope, 'public');

  const fallbackMeta = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 3,
    method: 'server/discover',
    params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '1999-01-01' } },
  });
  assert.equal(fallbackMeta.result._meta['io.modelcontextprotocol/protocolVersion'], '2025-11-25');

  const noHdrReq = new Request('https://drive.ski/mcp/readonly', { method: 'POST', body: '{}' });
  assert.deepEqual(protocolHeadersForPost(noHdrReq, full, negotiateProtocolVersion), { 'MCP-Protocol-Version': '2026-07-28' });
  assert.deepEqual(protocolHeadersForPost(noHdrReq, ro, negotiateProtocolVersion), { 'MCP-Protocol-Version': '2026-07-28' });
  assert.deepEqual(protocolHeadersForPost(noHdrReq, fallbackMeta, negotiateProtocolVersion), { 'MCP-Protocol-Version': '2025-11-25' });
});

test('MCP forgiving resort suffixes, property-level examples, and clickable Markdown summaries', async () => {
  const { resolveMcpResortSlug, inferRegionForResort } = await import('../mcp/args.mjs');
  const { SERVER_INSTRUCTIONS, TOOL_DEFINITIONS, executeTool } = await import('../mcp/tools.mjs');
  const { KNOWN_REGIONS, normalizeRegionConfig } = await import('../js/core/region.js');
  const caCfg = normalizeRegionConfig({ ...KNOWN_REGIONS.ca, resort_slugs: KNOWN_REGIONS.ca.resorts });

  assert.equal(resolveMcpResortSlug('Winter Park Resort'), 'wp');
  assert.equal(resolveMcpResortSlug('A-Basin Resort'), 'abasin');
  assert.equal(resolveMcpResortSlug('Breckenridge Ski Resort'), 'breck');
  assert.equal(resolveMcpResortSlug('Heavenly Mountain Resort', caCfg), 'heavenly');
  assert.equal(inferRegionForResort('Heavenly Mountain Resort'), 'ca');
  assert.equal(inferRegionForResort('Winter Park Resort'), 'co');

  const depDef = TOOL_DEFINITIONS.find((t) => t.name === 'get_ski_departure');
  assert.deepEqual(depDef.inputSchema.properties.resort.examples, ['breck']);
  assert.deepEqual(depDef.inputSchema.properties.origin.examples, ['Denver']);
  assert.match(SERVER_INSTRUCTIONS, /\[Live curve on drive\.ski\]\(<url>\)/);

  const fetchImpl = async (url) => {
    const s = String(url);
    if (s.includes('index.json')) {
      return new Response(JSON.stringify({
        generated_at_utc: '2026-12-29T20:00:00Z',
        local_time: '2026-12-29 13:00 MST',
        resorts: [{ slug: 'breck', name: 'Breckenridge', corridor_id: 'I-70', passes: ['epic'] }],
        hubs: [],
        corridor_status_summary: { 'I-70': { status: 'FLOWING' } },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      generated_at_utc: '2026-12-29T20:00:00Z',
      local_time: '2026-12-29 13:00 MST',
      corridors: { 'I-70': { status: 'FLOWING', has_closure: false } },
      active_alerts: [],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const lrRes = await executeTool('list_resorts', {}, { baseUrl: 'https://drive.ski', fetchImpl });
  assert.match(lrRes.summary, /Live curves: https:\/\/drive\.ski\/\?utm_source=mcp/);
  const corRes = await executeTool('get_corridor_status', { corridor: 'I-70' }, { baseUrl: 'https://drive.ski', fetchImpl });
  assert.match(corRes.summary, /Live corridor radar: https:\/\/drive\.ski\/corridors\/i-70\/\?utm_source=mcp/);
});
