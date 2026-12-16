import test from 'node:test';
import assert from 'node:assert/strict';

import worker from '../index.js';
import {
  RoadSnapError,
  chunkIndices,
  decodePolyline,
  simplifyTrace,
  snapGeometry,
  stitchShapes
} from '../road-snap.js';

function encodeSigned(value) {
  let number = value < 0 ? ~(value << 1) : (value << 1);
  let out = '';
  while (number >= 0x20) {
    out += String.fromCharCode((0x20 | (number & 0x1f)) + 63);
    number >>= 5;
  }
  out += String.fromCharCode(number + 63);
  return out;
}

function encodePolyline(points, precision = 6) {
  const factor = 10 ** precision;
  let lastLat = 0;
  let lastLon = 0;
  let out = '';
  for (const point of points) {
    const lat = Math.round(point.lat * factor);
    const lon = Math.round(point.lon * factor);
    out += encodeSigned(lat - lastLat) + encodeSigned(lon - lastLon);
    lastLat = lat;
    lastLon = lon;
  }
  return out;
}

function zigzagPoints(count, { startLat = 55.75, startLon = 37.62, stepLat = 0.0001 } = {}) {
  const points = [];
  for (let i = 0; i < count; i++) {
    points.push({
      lat: startLat + i * stepLat,
      lon: startLon + (i % 2 === 0 ? 0 : 0.0002),
      timeMs: 1700000000000 + i * 1000
    });
  }
  return points;
}

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' }
  });
}

function withMockFetch(handler, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = handler;
  return Promise.resolve()
    .then(fn)
    .finally(() => { globalThis.fetch = original; });
}

test('simplifyTrace keeps endpoints and drops points inside the tolerance', () => {
  const points = [];
  for (let i = 0; i <= 20; i++) {
    points.push({ lat: 55.75 + i * 0.0001, lon: 37.62 + (i % 2 ? 0.000001 : 0) });
  }
  const indices = points.map((_, index) => index);
  const kept = simplifyTrace(points, indices, 1.5);
  assert.deepEqual(kept, [0, 20]);

  const sharp = points.map((point, index) => ({
    ...point,
    lon: index === 10 ? 37.63 : point.lon
  }));
  const keptSharp = simplifyTrace(sharp, indices, 1.5);
  assert.ok(keptSharp.includes(10));
  assert.equal(keptSharp[0], 0);
  assert.equal(keptSharp[keptSharp.length - 1], 20);
});

test('chunkIndices splits long traces into <=200 points with overlap', () => {
  const indices = Array.from({ length: 450 }, (_, index) => index);
  const chunks = chunkIndices(indices, 200, 5);
  assert.equal(chunks.length, 3);
  for (const chunk of chunks) assert.ok(chunk.length <= 200);
  assert.deepEqual(chunks[0].slice(-5), chunks[1].slice(0, 5));
  assert.deepEqual(chunks[1].slice(-5), chunks[2].slice(0, 5));
  assert.equal(chunks[2][chunks[2].length - 1], 449);
});

test('decodePolyline round-trips precision-6 coordinates', () => {
  const source = [
    { lat: 55.751234, lon: 37.621234 },
    { lat: 55.752345, lon: 37.622345 },
    { lat: 55.753456, lon: 37.623456 }
  ];
  const decoded = decodePolyline(encodePolyline(source), 6);
  assert.equal(decoded.length, source.length);
  for (let i = 0; i < source.length; i++) {
    assert.ok(Math.abs(decoded[i].lat - source[i].lat) < 1e-6);
    assert.ok(Math.abs(decoded[i].lon - source[i].lon) < 1e-6);
  }
});

test('stitchShapes joins overlapping shapes and splits large gaps', () => {
  const first = [
    { lat: 55.75, lon: 37.62 },
    { lat: 55.751, lon: 37.62 },
    { lat: 55.752, lon: 37.62 }
  ];
  const second = [
    { lat: 55.751, lon: 37.62 },
    { lat: 55.752, lon: 37.62 },
    { lat: 55.753, lon: 37.62 }
  ];
  const paths = stitchShapes([first, second]);
  assert.equal(paths.length, 1);
  assert.equal(paths[0].length, 4);
  assert.ok(Math.abs(paths[0][3].lat - 55.753) < 1e-9);

  const far = [
    { lat: 56.0, lon: 37.62 },
    { lat: 56.001, lon: 37.62 }
  ];
  const split = stitchShapes([first, far]);
  assert.equal(split.length, 2);
});

test('snapGeometry splits into chunks, requests Valhalla and stitches road shapes', async () => {
  const points = zigzagPoints(450);
  const calls = [];
  await withMockFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url: String(url), body, headers: init.headers });
    assert.ok(body.shape.length <= 200);
    assert.equal(body.costing, 'pedestrian');
    assert.equal(body.shape_match, 'map_snap');
    assert.equal(typeof body.shape[0].time, 'number');
    const road = body.shape.map((point) => ({ lat: point.lat, lon: 37.6205 }));
    return jsonResponse({
      matched_points: body.shape.map((point) => ({ lat: point.lat, lon: 37.6205, type: 'matched' })),
      shape: encodePolyline(road)
    });
  }, async () => {
    const result = await snapGeometry(points, {
      minRequestIntervalMs: 0,
      timeoutMs: 2000
    });
    assert.equal(result.profile, 'pedestrian');
    assert.equal(result.stats.inputPoints, 450);
    assert.equal(result.stats.chunks, 3);
    assert.equal(result.stats.requests, 3);
    assert.equal(result.paths.length, 1);
    assert.ok(result.paths[0].length >= 2);
    assert.deepEqual(result.warnings, []);
  });
  assert.equal(calls.length, 3);
  assert.match(calls[0].url, /valhalla1\.openstreetmap\.de/);
  assert.ok(String(calls[0].headers['User-Agent']).includes('TrackFix-RoadSnap'));
});

test('snapGeometry calls global fetch with the globalThis receiver (Workers-safe)', async () => {
  const points = zigzagPoints(3);
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = function fetchChecked(url) {
    if (this !== globalThis) {
      throw new TypeError('Illegal invocation: function called with incorrect this reference.');
    }
    calls++;
    assert.match(String(url), /valhalla1\.openstreetmap\.de/);
    return Promise.resolve(jsonResponse({
      shape: encodePolyline([{ lat: 55.75, lon: 37.62 }, { lat: 55.751, lon: 37.62 }])
    }));
  };
  try {
    const result = await snapGeometry(points, { minRequestIntervalMs: 0, timeoutMs: 2000 });
    assert.equal(result.profile, 'pedestrian');
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = original;
  }
});

test('snapGeometry resolves profile auto from activityType', async () => {
  await withMockFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    assert.equal(body.costing, 'bicycle');
    return jsonResponse({
      shape: encodePolyline([{ lat: 55.75, lon: 37.62 }, { lat: 55.751, lon: 37.62 }])
    });
  }, async () => {
    const result = await snapGeometry(zigzagPoints(3), {
      profile: 'auto',
      activityType: 'Cycling',
      minRequestIntervalMs: 0,
      timeoutMs: 2000
    });
    assert.equal(result.profile, 'bicycle');
  });
});

test('snapGeometry fails fast on timeout without splitting chunks', async () => {
  const points = zigzagPoints(60);
  let calls = 0;
  await withMockFetch((url, init) => {
    calls++;
    return new Promise((resolve, reject) => {
      const signal = init && init.signal;
      const fail = () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      };
      if (signal) {
        if (signal.aborted) fail();
        else signal.addEventListener('abort', fail, { once: true });
      }
    });
  }, async () => {
    await assert.rejects(
      () => snapGeometry(points, { minRequestIntervalMs: 0, timeoutMs: 50 }),
      (error) => error instanceof RoadSnapError && error.code === 'timeout'
    );
    assert.equal(calls, 2, 'one retry, no chunk splitting');
  });
});

test('snapGeometry fails fast on network errors without splitting chunks', async () => {
  const points = zigzagPoints(60);
  let calls = 0;
  await withMockFetch(async () => {
    calls++;
    throw new TypeError('fetch failed');
  }, async () => {
    const started = Date.now();
    await assert.rejects(
      () => snapGeometry(points, { minRequestIntervalMs: 0, timeoutMs: 1000 }),
      (error) => error instanceof RoadSnapError && error.code === 'network'
    );
    const elapsed = Date.now() - started;
    assert.equal(calls, 2, 'one retry, no chunk splitting');
    assert.ok(elapsed < 4000, `must fail fast, took ${elapsed} ms`);
  });
});

test('snapGeometry splits a bad chunk and falls back to OSRM for small leaves', async () => {
  const points = zigzagPoints(12);
  let valhallaCalls = 0;
  let osrmCalls = 0;
  await withMockFetch(async (url) => {
    if (String(url).includes('routing.openstreetmap.de')) {
      osrmCalls++;
      return jsonResponse({
        code: 'Ok',
        tracepoints: [{ location: [37.62, 55.75] }, { location: [37.62, 55.7501] }],
        matchings: [{
          geometry: {
            type: 'LineString',
            coordinates: [[37.6205, 55.75], [37.6205, 55.751]]
          }
        }]
      });
    }
    valhallaCalls++;
    return jsonResponse({ error: 'bad segment' }, 400);
  }, async () => {
    const result = await snapGeometry(points, {
      minRequestIntervalMs: 0,
      timeoutMs: 2000
    });
    assert.ok(valhallaCalls >= 3, `expected split attempts, got ${valhallaCalls}`);
    assert.ok(osrmCalls >= 1, 'expected OSRM fallback');
    assert.ok(result.paths.length >= 1);
    assert.ok(result.stats.requests === valhallaCalls + osrmCalls);
  });
});

test('worker health and CORS preflight', async () => {
  const health = await worker.fetch(new Request('https://worker.test/health'), {});
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('Access-Control-Allow-Origin'), '*');
  const payload = await health.json();
  assert.equal(payload.ok, true);
  assert.equal(payload.service, 'trackfix-road-snap');

  const preflight = await worker.fetch(
    new Request('https://worker.test/road-snap', { method: 'OPTIONS' }),
    {}
  );
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('Access-Control-Allow-Methods'), 'GET, POST, OPTIONS');
});

test('worker /road-snap validates requests and returns road geometry', async () => {
  const invalidJson = await worker.fetch(new Request('https://worker.test/road-snap', {
    method: 'POST',
    body: '{bad json'
  }), {});
  assert.equal(invalidJson.status, 400);
  assert.equal((await invalidJson.json()).error.code, 'invalid_json');

  const notEnough = await worker.fetch(new Request('https://worker.test/road-snap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ points: [{ lat: 55.75, lon: 37.62 }] })
  }), {});
  assert.equal(notEnough.status, 400);
  assert.equal((await notEnough.json()).error.code, 'not_enough_points');

  const tooLarge = await worker.fetch(new Request('https://worker.test/road-snap', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': String(3 * 1024 * 1024) },
    body: JSON.stringify({ points: [] })
  }), {});
  assert.equal(tooLarge.status, 413);

  const points = zigzagPoints(5);
  await withMockFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    return jsonResponse({
      shape: encodePolyline(body.shape.map((p) => ({ lat: p.lat, lon: 37.62 })))
    });
  }, async () => {
    const result = await worker.fetch(new Request('https://worker.test/road-snap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ points, profile: 'auto', activityType: 'running' })
    }), {});
    assert.equal(result.status, 200);
    assert.equal(result.headers.get('Access-Control-Allow-Origin'), '*');
    const payload = await result.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.profile, 'pedestrian');
    assert.ok(Array.isArray(payload.paths));
    assert.ok(payload.paths[0].length >= 2);
    assert.equal(payload.stats.chunks, 1);
  });
});

test('worker /snap proxies Valhalla body and errors', async () => {
  const body = JSON.stringify({ shape: [{ lat: 55.75, lon: 37.62 }], costing: 'pedestrian' });
  let seen = null;
  await withMockFetch(async (url, init) => {
    seen = { url: String(url), body: init.body, method: init.method };
    return jsonResponse({ matched_points: [], shape: '_p~iF~ps|U_ulLnnqC' });
  }, async () => {
    const response = await worker.fetch(new Request('https://worker.test/snap', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body
    }), {});
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
    assert.equal(seen.method, 'POST');
    assert.match(seen.url, /valhalla1\.openstreetmap\.de\/trace_attributes/);
    assert.equal(seen.body, body);
  });

  const get = await worker.fetch(new Request('https://worker.test/snap'), {});
  assert.equal(get.status, 405);

  await withMockFetch(async () => {
    throw new TypeError('network down');
  }, async () => {
    const response = await worker.fetch(new Request('https://worker.test/snap', {
      method: 'POST',
      body
    }), {});
    assert.equal(response.status, 502);
    assert.equal((await response.json()).error.code, 'network');
  });
});

test('worker returns 404 for unknown routes and 405 for wrong methods', async () => {
  const notFound = await worker.fetch(new Request('https://worker.test/unknown'), {});
  assert.equal(notFound.status, 404);
  const wrongMethod = await worker.fetch(
    new Request('https://worker.test/road-snap', { method: 'GET' }),
    {}
  );
  assert.equal(wrongMethod.status, 405);
});
