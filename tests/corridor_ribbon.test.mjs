import test from 'node:test';
import assert from 'node:assert/strict';

import { buildCorridorSegments, formatRoadCondition } from '../js/why_sheet.js';

test('corridor ribbon filters outlier stations and renders inferred speeds, still pass cams, and patchy surface labels', () => {
  // 1. Patchy road condition formatting preserves warning tone and readable labels
  assert.deepEqual(formatRoadCondition('icy_spots'), { text: 'Icy spots', tone: 'warn' });
  assert.deepEqual(formatRoadCondition('snow_packed_spots'), { text: 'Snow packed spots', tone: 'warn' });
  assert.deepEqual(formatRoadCondition('snow_packed'), { text: 'Snow packed', tone: 'warn' });

  // 2. Rejected single-station outlier (outlier: true) must NOT paint a red STOPPED bar or hijack top highlight
  const breckResort = { slug: 'breck', short: 'Breck', corridorId: 'I-70' };
  const us285Segs = buildCorridorSegments(null, breckResort, 'wb', {
    activePt: { gateway: 'g_us285_morrison', route: 'US-285 Hoosier' },
    liveRoutes: {
      g_us285_morrison: {
        measured: true,
        status: 'FLOWING',
        mean_mph: 55,
        source_tiers: ['live_cam_cv'],
        freshness_s: 90,
        stations: [
          { label: 'US-285 Parmalee', mp: 245.9, mph: 54, status: 'FLOWING' },
          { label: 'US-285 Twin Forks', mp: 245.2, mph: 1, status: 'STOPPED', outlier: true },
          { label: 'US-285 Turkey Creek', mp: 243.2, mph: 56, status: 'FLOWING' },
        ],
      },
    },
  });
  assert.equal(us285Segs.unmeasured, false);
  assert.equal(us285Segs.ribbon.some((s) => s.status === 'STOPPED'), false);
  assert.equal(us285Segs.highlights[0].status, 'FLOWING');

  // 2b. Even if the ONLY station is flagged outlier: true, it must never paint a red STOPPED bar
  const singleOutlierSegs = buildCorridorSegments(null, breckResort, 'wb', {
    activePt: { gateway: 'g_us285_morrison', route: 'US-285 Hoosier' },
    liveRoutes: {
      g_us285_morrison: {
        measured: true,
        status: 'FLOWING',
        mean_mph: 55,
        source_tiers: ['live_cam_cv'],
        freshness_s: 90,
        stations: [{ label: 'US-285 Twin Forks', mp: 245.2, mph: 1, status: 'STOPPED', outlier: true }],
      },
    },
  });
  assert.equal(singleOutlierSegs.ribbon.some((s) => s.status === 'STOPPED'), false);
  assert.equal(singleOutlierSegs.highlights[0].status, 'FLOWING');

  // 3. Unmeasured US-40 EB with inferred_mph renders an honest Inferred live bar instead of falling back to unmeasured
  const wpResort = { slug: 'wp', short: 'Winter Park', corridorId: 'US-40' };
  const us40Inferred = buildCorridorSegments(null, wpResort, 'eb', {
    activePt: { gateway: 'g_us40_berthoud', route: 'US-40 Berthoud' },
    liveRoutes: {
      corridor_us40: {
        measured: false,
        status: 'FLOWING',
        inferred_mph: 41.6,
        source: 'inferred',
        source_tiers: ['inferred'],
        freshness_s: 120,
      },
    },
  });
  assert.equal(us40Inferred.unmeasured, false);
  assert.match(us40Inferred.freshLabel, /Inferred/);
  assert.equal(us40Inferred.highlights[0].speedText, '~42 mph est. flowing');

  // 4. Flowing plow-only US-40 WB with inferred_mph renders Car-Mode inferred pace instead of slow snowplow pace
  const us40PlowInferred = buildCorridorSegments(null, wpResort, 'wb', {
    activePt: { gateway: 'g_us40_berthoud', route: 'US-40 Berthoud' },
    liveRoutes: {
      corridor_us40: {
        measured: true,
        status: 'FLOWING',
        mean_mph: 22,
        inferred_mph: 41.5,
        source: 'plow_probe+still_cam_cv+inferred',
        source_tiers: ['plow_probe', 'still_cam_cv', 'inferred'],
        freshness_s: 95,
        stations: [{ label: 'CDOT Plow (WB)', mp: 234.0, mph: 22, status: 'FLOWING' }],
      },
    },
  });
  assert.equal(us40PlowInferred.unmeasured, false);
  assert.equal(us40PlowInferred.highlights[0].speedText, '~42 mph est. flowing');
  assert.equal(us40PlowInferred.ribbon[0].meanMph, 42);

  // 5. Pass still camera condition renders Pass Cam badge and derives status honestly even if status is omitted
  const us40Still = buildCorridorSegments(null, wpResort, 'wb', {
    activePt: { gateway: 'g_us40_berthoud', route: 'US-40 Berthoud' },
    liveRoutes: {
      corridor_us40: {
        measured: false,
        status: 'SLOW',
        source: 'still_cam_cv',
        source_tiers: ['still_cam_cv'],
        freshness_s: 180,
        still_conditions: [{ label: 'US-40 Berthoud Falls', mp: 240.5, reasons: ['snow_packed'] }],
      },
    },
  });
  assert.equal(us40Still.unmeasured, false);
  assert.match(us40Still.freshLabel, /Pass Cam/);
  assert.equal(us40Still.highlights[0].speedText, 'Snow-packed road');

  const us40StillNoStatus = buildCorridorSegments(null, wpResort, 'wb', {
    activePt: { gateway: 'g_us40_berthoud', route: 'US-40 Berthoud' },
    liveRoutes: {
      corridor_us40: {
        measured: false,
        source: 'still_cam_cv',
        source_tiers: ['still_cam_cv'],
        freshness_s: 180,
        still_conditions: [{ label: 'US-40 Berthoud Falls', mp: 240.5, reasons: ['stopped_queue'] }],
      },
    },
  });
  assert.equal(us40StillNoStatus.ribbon[0].status, 'STOPPED');
  assert.equal(us40StillNoStatus.highlights[0].speedText, 'Stopped queue visible');

  // 6. Plow-only + inferred SLOW never pairs a green ribbon or fast plow speed with "slow" text
  const us40PlowSlowInferred = buildCorridorSegments(null, wpResort, 'eb', {
    activePt: { gateway: 'g_us40_berthoud', route: 'US-40 Berthoud' },
    liveRoutes: {
      corridor_us40: {
        measured: true,
        status: 'SLOW',
        mean_mph: 47,
        inferred_mph: 34.5,
        source: 'plow_probe+still_cam_cv+inferred',
        source_tiers: ['plow_probe', 'still_cam_cv', 'inferred'],
        freshness_s: 780,
        stations: [{ label: 'CDOT Plow (EB)', mp: 243.0, mph: 47, status: 'FLOWING' }],
      },
    },
  });
  assert.equal(us40PlowSlowInferred.ribbon[0].status, 'SLOW');
  assert.equal(us40PlowSlowInferred.ribbon[0].meanMph, 35);
  assert.equal(us40PlowSlowInferred.highlights[0].status, 'SLOW');
  assert.equal(us40PlowSlowInferred.highlights[0].speedText, '~35 mph est. slow');
  assert.doesNotMatch(us40PlowSlowInferred.highlights[0].speedText, /47 mph slow/i);
});
