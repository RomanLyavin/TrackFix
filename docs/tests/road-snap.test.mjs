import test from 'node:test';
import assert from 'node:assert/strict';

import { decodePolyline, simplifyTrace, snapTrackToRoads, RoadSnapError } from '../js/core/road-snap.js';
import { ROAD_SNAP_DEFAULTS } from '../js/road-snap-config.js';

function makePoints(coords, { startMs = 1700000000000, stepMs = 1000, segmentIndex = 0 } = {}) {
  return coords.map((c, i) => ({
    lat: c[0],
    lon: c[1],
    ele: c[2] ?? null,
    timeMs: startMs + i * stepMs,
    speed: null,
    distance: null,
    cadence: null,
    hr: null,
    power: null,
    segmentIndex
  }));
}

function okJsonResponse(body) {
  return {
    ok: true,
    status: 200,
    async text() { return JSON.stringify(body); }
  };
}

function errorResponse(status, body = { error: 'boom' }) {
  return {
    ok: false,
    status,
    async text() { return JSON.stringify(body); }
  };
}

function withMockFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve()
    .then(fn)
    .finally(() => { globalThis.fetch = original; });
}

test('decodePolyline decodes Valhalla precision-6 polyline', () => {
  // Valhalla docs example shape for a short line (precision 6).
  const pts = decodePolyline('_p~iF~ps|U_ulLnnqC_mqNvxq`@', 6);
  assert.ok(pts.length >= 2);
  for (const p of pts) {
    assert.equal(typeof p.lat, 'number');
    assert.equal(typeof p.lon, 'number');
    assert.ok(Number.isFinite(p.lat));
    assert.ok(Number.isFinite(p.lon));
    assert.ok(p.lat >= -90 && p.lat <= 90);
    assert.ok(p.lon >= -180 && p.lon <= 180);
  }
  // Consecutive points should differ (it is a line, not a single point).
  assert.ok(pts[0].lat !== pts[1].lat || pts[0].lon !== pts[1].lon);
});

test('snapTrackToRoads snaps deviating points and keeps close points', async () => {
  // 5 points along a roughly straight line; middle points are offset ~20m.
  const base = [55.750000, 37.620000];
  const points = makePoints([
    [base[0], base[1]],
    [base[0] + 0.00010, base[1] + 0.00020], // deviates
    [base[0] + 0.00020, base[1] - 0.00020], // deviates other side
    [base[0] + 0.00030, base[1]],
    [base[0] + 0.00040, base[1]]
  ]);

  // Matched points are on the straight road line (lon = base[1]).
  const matchedPoints = [
    { lat: base[0], lon: base[1], type: 'matched', edge_index: 0, distance_from_trace_point: 0 },
    { lat: base[0] + 0.00010, lon: base[1], type: 'matched', edge_index: 0, distance_from_trace_point: 15 },
    { lat: base[0] + 0.00020, lon: base[1], type: 'matched', edge_index: 0, distance_from_trace_point: 15 },
    { lat: base[0] + 0.00030, lon: base[1], type: 'matched', edge_index: 0, distance_from_trace_point: 0 },
    { lat: base[0] + 0.00040, lon: base[1], type: 'matched', edge_index: 0, distance_from_trace_point: 0 }
  ];
  // No shape: code falls back to matched-point line as road reference.

  await withMockFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.costing, 'pedestrian');
    assert.equal(body.shape_match, 'map_snap');
    assert.equal(body.shape.length, 5);
    return okJsonResponse({ matched_points: matchedPoints, shape: '' });
  }, async () => {
    const res = await snapTrackToRoads(points, {
      profile: 'pedestrian',
      maxDeviationMeters: 10,
      serviceUrl: 'https://example.test/trace_attributes',
      minRequestIntervalMs: 0,
      timeoutMs: 1000
    });

    assert.equal(res.profile, 'pedestrian');
    assert.ok(res.snap);
    assert.equal(res.snap.matchedCount, 5);
    assert.ok(res.snap.averageDeviationBefore > 1);
    // Points 0,3,4 were on the road already (deviation 0) so should be kept.
    assert.equal(res.result.coordinateChanged[0], false);
    assert.equal(res.result.coordinateChanged[3], false);
    assert.equal(res.result.coordinateChanged[4], false);
    // Middle deviating points should be changed.
    assert.equal(res.result.coordinateChanged[1], true);
    assert.equal(res.result.coordinateChanged[2], true);
    // Changed coordinates should be on the road (lon near base[1]).
    assert.ok(Math.abs(res.result.lon[1] - base[1]) < 0.00005);
    assert.ok(Math.abs(res.result.lon[2] - base[1]) < 0.00005);
  });
});

test('snapTrackToRoads keeps original points when service returns no matches', async () => {
  const points = makePoints([[55.75, 37.62], [55.751, 37.62], [55.752, 37.62]]);
  await withMockFetch(async () => okJsonResponse({
    matched_points: [
      { type: 'unmatched' },
      { type: 'unmatched' },
      { type: 'unmatched' }
    ],
    shape: ''
  }), async () => {
    const res = await snapTrackToRoads(points, {
      profile: 'pedestrian',
      maxDeviationMeters: 10,
      serviceUrl: 'https://example.test/trace_attributes',
      minRequestIntervalMs: 0,
      timeoutMs: 1000
    });
    assert.ok(res.warnings.includes('no_road_match'));
    assert.equal(res.result.coordinateChanged.some(Boolean), false);
    assert.deepEqual(res.result.lat[0], points[0].lat);
  });
});

test('snapTrackToRoads throws on 429 rate limit', async () => {
  const points = makePoints([[55.75, 37.62], [55.751, 37.62], [55.752, 37.62]]);
  await withMockFetch(async () => errorResponse(429, { error: 'rate limit' }), async () => {
    await assert.rejects(
      () => snapTrackToRoads(points, { serviceUrl: 'https://example.test', minRequestIntervalMs: 0, timeoutMs: 1000 }),
      (err) => err instanceof RoadSnapError && err.code === 'rate_limited'
    );
  });
});

test('snapTrackToRoads throws on timeout/network abort', async () => {
  const points = makePoints([[55.75, 37.62], [55.751, 37.62], [55.752, 37.62]]);
  await withMockFetch(async (_url, init) => {
    // Simulate a hanging request that respects abort.
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        const e = new Error('aborted');
        e.name = 'AbortError';
        reject(e);
      }, { once: true });
    });
  }, async () => {
    await assert.rejects(
      () => snapTrackToRoads(points, { serviceUrl: 'https://example.test', minRequestIntervalMs: 0, timeoutMs: 30 }),
      (err) => err instanceof RoadSnapError && (err.code === 'timeout' || err.code === 'cancelled')
    );
  });
});

test('snapTrackToRoads rejects too-short track', async () => {
  await assert.rejects(
    () => snapTrackToRoads(makePoints([[55.75, 37.62]]), { serviceUrl: 'https://example.test' }),
    (err) => err instanceof RoadSnapError && err.code === 'not_enough_points'
  );
});

test('snapTrackToRoads chunks long tracks and merges results', async () => {
  // 12 points -> with maxShapePoints 5 and overlap 2 produces multiple chunks.
  const coords = [];
  for (let i = 0; i < 12; i++) coords.push([55.75 + i * 0.0001, 37.62]);
  const points = makePoints(coords);
  let calls = 0;
  await withMockFetch(async (_url, init) => {
    calls++;
    const body = JSON.parse(init.body);
    const matched_points = body.shape.map((p) => ({ lat: p.lat, lon: p.lon, type: 'matched', edge_index: 0, distance_from_trace_point: 0 }));
    return okJsonResponse({ matched_points, shape: '' });
  }, async () => {
    const res = await snapTrackToRoads(points, {
      profile: 'foot',
      maxDeviationMeters: 10,
      serviceUrl: 'https://example.test',
      minRequestIntervalMs: 0,
      timeoutMs: 1000,
      maxShapePoints: 5,
      chunkOverlap: 2,
      // Disable simplification so the test checks chunking itself.
      simplifyToleranceMeters: 0
    });
    assert.ok(calls >= 3, 'expected multiple chunk requests');
    assert.equal(res.snap.chunks, calls);
    assert.equal(res.snap.matchedCount, 12);
  });
});

test('snapTrackToRoads normalizes bike profile and reports partial matches', async () => {
  const points = makePoints([[55.75, 37.62], [55.751, 37.62], [55.752, 37.62], [55.753, 37.62]]);
  await withMockFetch(async (_url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.costing, 'bicycle');
    return okJsonResponse({
      matched_points: [
        { lat: 55.75, lon: 37.62, type: 'matched', edge_index: 0, distance_from_trace_point: 0 },
        { type: 'unmatched' },
        { lat: 55.752, lon: 37.62, type: 'matched', edge_index: 0, distance_from_trace_point: 0 },
        { lat: 55.753, lon: 37.62, type: 'matched', edge_index: 0, distance_from_trace_point: 0 }
      ],
      shape: ''
    });
  }, async () => {
    const res = await snapTrackToRoads(points, {
      profile: 'auto',
      activityType: 'cycling',
      maxDeviationMeters: 10,
      serviceUrl: 'https://example.test',
      minRequestIntervalMs: 0,
      timeoutMs: 1000,
      simplifyToleranceMeters: 0
    });
    assert.equal(res.profile, 'bicycle');
    assert.ok(res.warnings.includes('partial_road_match'));
    assert.equal(res.snap.matchedCount, 3);
  });
});

test('simplifyTrace keeps endpoints and stays within the tolerance', () => {
  // Straight line with a 5 m bump in the middle: RDP must keep the bump.
  const points = [];
  for (let i = 0; i < 21; i++) {
    points.push({ lat: 55.75 + i * 0.00002, lon: 37.62 });
  }
  points[10] = { lat: points[10].lat, lon: 37.62006 }; // ~3.8 m to the east
  const all = points.map((_, i) => i);
  const kept = simplifyTrace(points, all, 1.5);
  assert.equal(kept[0], 0);
  assert.equal(kept[kept.length - 1], 20);
  assert.ok(kept.includes(10), 'bump must be kept');
  assert.ok(kept.length < points.length, 'straight parts must be dropped');
});

test('snapTrackToRoads uses the configured proxy URL by default', async () => {
  const points = makePoints([[55.75, 37.62], [55.751, 37.62], [55.752, 37.62]]);
  let seenUrl = null;
  await withMockFetch(async (url) => {
    seenUrl = url;
    return okJsonResponse({ matched_points: [], shape: '' });
  }, async () => {
    await snapTrackToRoads(points, {
      profile: 'pedestrian',
      serviceUrl: undefined,
      minRequestIntervalMs: 0,
      timeoutMs: 1000
    });
  });
  assert.equal(seenUrl, ROAD_SNAP_DEFAULTS.proxyUrl);
  assert.match(seenUrl, /^https:\/\/trackfix-road-snap\.vercel\.app\/snap$/);
});

test('snapTrackToRoads uses the direct Valhalla service when proxy is empty', async () => {
  const points = makePoints([[55.75, 37.62], [55.751, 37.62], [55.752, 37.62]]);
  let seenUrl = null;
  await withMockFetch(async (url) => {
    seenUrl = url;
    return okJsonResponse({ matched_points: [], shape: '' });
  }, async () => {
    await snapTrackToRoads(points, {
      profile: 'pedestrian',
      serviceUrl: undefined,
      proxyUrl: '',
      minRequestIntervalMs: 0,
      timeoutMs: 1000
    });
  });
  assert.match(seenUrl, /valhalla1\.openstreetmap\.de\/trace_attributes$/);
});

test('snapTrackToRoads fails fast on network error without splitting chunks', async () => {
  // 60 points would previously be split down to 10-point leaves, turning one
  // refused connection into a dozen requests.  A network failure is service-wide.
  const coords = [];
  for (let i = 0; i < 60; i++) coords.push([55.75 + i * 0.0001, 37.62]);
  const points = makePoints(coords);
  let calls = 0;
  await withMockFetch(async () => {
    calls++;
    throw new TypeError('Failed to fetch');
  }, async () => {
    const started = Date.now();
    await assert.rejects(
      () => snapTrackToRoads(points, {
        serviceUrl: 'https://example.test',
        minRequestIntervalMs: 0,
        timeoutMs: 1000,
        simplifyToleranceMeters: 0
      }),
      (err) => err instanceof RoadSnapError && err.code === 'network'
    );
    const elapsed = Date.now() - started;
    assert.equal(calls, 2, 'one retry, no chunk splitting');
    assert.ok(elapsed < 4000, `must fail fast, took ${elapsed} ms`);
  });
});

test('snapTrackToRoads sends simplified trace and reports the simplification', async () => {
  const coords = [];
  for (let i = 0; i < 101; i++) coords.push([55.75 + i * 0.00001, 37.62]);
  const points = makePoints(coords);
  let traceLength = -1;
  await withMockFetch(async (_url, init) => {
    traceLength = JSON.parse(init.body).shape.length;
    return okJsonResponse({ matched_points: [], shape: '' });
  }, async () => {
    const res = await snapTrackToRoads(points, {
      profile: 'pedestrian',
      serviceUrl: 'https://example.test',
      minRequestIntervalMs: 0,
      timeoutMs: 1000,
      simplifyToleranceMeters: 1.5
    });
    assert.equal(res.simplify.tracePoints, 101);
    assert.ok(res.simplify.simplifiedPoints < 101);
    assert.equal(traceLength, res.simplify.simplifiedPoints);
  });
});
