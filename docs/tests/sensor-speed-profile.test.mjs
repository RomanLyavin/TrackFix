// Sensor-speed profile for corrected blocks (web core).
//
// A corrected block (source points farther than the threshold from the
// reference) is "driven" along the reference with the speed recorded by the
// speed sensor when the sensor distance x and the reference sub-path length y
// are close (within 12%).  A large mismatch keeps the previous uniform
// average interpolation.  Boundary cases checked here:
// - x ~= y: the output follows the sensor speed profile (not the average);
// - x/y off by ~10%: still follows the sensor profile, scaled to y;
// - x/y off by 20%: falls back to the uniform average speed;
// - no GPS at all: the recorded sensor points are laid out along the reference
//   with the sensor profile or the average fallback;
// - repeated stadium laps: the sensor profile covers every lap without
//   skipping a lap.
import assert from 'node:assert/strict';

import { process as processTrack, parseTrack } from '../js/core/fixengine.js';
import { Geo } from '../js/core/geo.js';
import { installDomShim } from './dom-shim.mjs';

installDomShim();

const LAT0 = 45.0;
const LON0 = 39.0;
const m = 1 / 111132.0;
const mLon = 1 / (111320.0 * Math.cos((LAT0 * Math.PI) / 180.0));
const T0 = Date.parse('2026-06-06T05:00:00Z');

function gpx(points) {
  const body = points
    .map((p) => {
      const attrs = p.lat == null || p.lon == null
        ? ''
        : ` lat="${p.lat}" lon="${p.lon}"`;
      const time = p.t == null ? '' : `<time>${new Date(p.t).toISOString()}</time>`;
      const speed = p.speed == null ? '' : `<extensions><speed>${p.speed}</speed></extensions>`;
      return `<trkpt${attrs}>${time}${speed}</trkpt>`;
    })
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><gpx xmlns="http://www.topografix.com/GPX/1/1" version="1.1"><trk><type>cycling</type><trkseg>${body}</trkseg></trk></gpx>`;
}

function straightReference(length = 1000) {
  const points = [];
  for (let y = 0; y <= length; y += 10) points.push({ lat: LAT0 + y * m, lon: LON0 });
  return gpx(points.map((p) => ({ ...p, t: null })));
}

function run(sourcePoints, referenceGpx, settings = {}) {
  const result = processTrack(
    new TextEncoder().encode(gpx(sourcePoints)), 'source.gpx',
    new TextEncoder().encode(referenceGpx), 'reference.gpx',
    {
      maxDeviationMeters: 10.0,
      fillMissingElevation: false,
      followReference: false,
      detectPauses: false,
      ...settings
    }
  );
  const output = parseTrack(new TextEncoder().encode(result.outputText), 'output.gpx');
  return { result, output };
}

function segmentDistances(output) {
  const distances = [0.0];
  for (let i = 1; i < output.points.length; i++) {
    const a = output.points[i - 1];
    const b = output.points[i];
    const step = a.segmentIndex === b.segmentIndex
      ? Geo.distanceMeters(a.lat, a.lon, b.lat, b.lon)
      : 0.0;
    distances.push(distances[i - 1] + step);
  }
  return distances;
}

function intervalSpeeds(out) {
  const speeds = [];
  for (let i = 1; i < out.points.length; i++) {
    const a = out.points[i - 1];
    const b = out.points[i];
    if (!Number.isFinite(a.timeMs) || !Number.isFinite(b.timeMs)) continue;
    const dt = (b.timeMs - a.timeMs) / 1000;
    if (!(dt > 0)) continue;
    speeds.push(Geo.distanceMeters(a.lat, a.lon, b.lat, b.lon) / dt);
  }
  return speeds;
}

// A corrected block between two kept anchors on the reference: the interior
// points are 150 m off the reference (beyond the snap radius 80 m), so the
// old repair interpolated them uniformly in time.
function anchoredProfile(speedStart, speedEnd, { missingCoords = false } = {}) {
  const points = [];
  for (let k = 0; k <= 100; k++) {
    const speed = speedStart + (speedEnd - speedStart) * (k / 100);
    const t = T0 + k * 1000;
    if (missingCoords) {
      points.push({ lat: null, lon: null, t, speed });
    } else if (k === 0 || k === 100) {
      points.push({ lat: LAT0 + 1000 * (k / 100) * m, lon: LON0, t, speed });
    } else {
      points.push({ lat: LAT0 + 150 * m, lon: LON0 + 150 * mLon, t, speed });
    }
  }
  return points;
}

for (const missingCoords of [false, true]) {
  // x ~= y: sensor profile 8..12 m/s, average 10 m/s.
  {
    const points = anchoredProfile(8, 12, { missingCoords });
    const { result, output } = run(points, straightReference());
    const speeds = intervalSpeeds(output).slice(1, -1);
    assert.ok(speeds.length > 90);
    assert.ok(Math.min(...speeds) < 8.7, `profile min ${Math.min(...speeds).toFixed(2)}`);
    assert.ok(Math.max(...speeds) > 11.3, `profile max ${Math.max(...speeds).toFixed(2)}`);
    const total = segmentDistances(output).at(-1);
    assert.ok(Math.abs(total - 1000) < 3, `distance ${total.toFixed(1)}`);
    assert.ok(result.stats.maxDeviationAfter < 0.5);
  }
  // x/y ~ 0.9 (within 12%): profile still follows the sensor, scaled to y
  // (7.6..10.4 m/s * ~1.11 = ~8.5..11.5 m/s, not the 9 m/s average).
  {
    const points = anchoredProfile(7.6, 10.4, { missingCoords });
    const { output } = run(points, straightReference());
    const speeds = intervalSpeeds(output).slice(1, -1);
    assert.ok(Math.min(...speeds) < 8.7, `scaled profile min ${Math.min(...speeds).toFixed(2)}`);
    assert.ok(Math.max(...speeds) > 10.3, `scaled profile max ${Math.max(...speeds).toFixed(2)}`);
  }
  // x/y = 0.8 (20% mismatch): fallback to the uniform average speed ~10 m/s.
  {
    const points = anchoredProfile(6.4, 9.6, { missingCoords });
    const { output } = run(points, straightReference());
    const speeds = intervalSpeeds(output).slice(1, -1);
    assert.ok(speeds.length > 90);
    assert.ok(
      Math.max(...speeds) - Math.min(...speeds) < 0.25,
      `fallback must be uniform: ${Math.min(...speeds).toFixed(2)}..${Math.max(...speeds).toFixed(2)}`
    );
    assert.ok(Math.abs(speeds[0] - 10.0) < 0.2, `fallback speed ${speeds[0].toFixed(2)}`);
  }
}

// No GPS at all (every point lacks coordinates) with sensor speed.
{
  const points = anchoredProfile(8, 12, { missingCoords: true });
  const { result, output } = run(points, straightReference());
  assert.equal(result.stats.missingCoordinates, 101);
  assert.ok(output.points.every((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon)));
  assert.equal(result.stats.insertedPoints, 0);
  const speeds = intervalSpeeds(output).slice(1, -1);
  assert.ok(Math.min(...speeds) < 8.7, `no-GPS profile min ${Math.min(...speeds).toFixed(2)}`);
  assert.ok(Math.max(...speeds) > 11.3, `no-GPS profile max ${Math.max(...speeds).toFixed(2)}`);
  assert.ok(Math.abs(segmentDistances(output).at(-1) - 1000) < 3);
}

// Repeated identical laps (stadium): two 4 km laps of a square loop, source is
// offset 12 m inward and recorded with the speed sensor (8..12 m/s).
{
  const rectLap = (offset, step) => {
    const lo = -500 + offset;
    const hi = 500 - offset;
    const corners = [[lo, lo], [hi, lo], [hi, hi], [lo, hi]];
    const list = [];
    for (let side = 0; side < 4; side++) {
      const [x1, y1] = corners[side];
      const [x2, y2] = corners[(side + 1) % 4];
      const len = Math.hypot(x2 - x1, y2 - y1);
      const count = Math.round(len / step);
      for (let k = 0; k < count; k++) {
        const f = k / count;
        list.push({ lat: LAT0 + (y1 + (y2 - y1) * f) * m, lon: LON0 + (x1 + (x2 - x1) * f) * mLon });
      }
    }
    return list;
  };
  const lap = rectLap(0, 20);
  const referencePoints = [...lap, ...lap, lap[0]];
  const innerLap = rectLap(12, 20);
  const sourcePoints = [...innerLap, ...innerLap, innerLap[0]];
  let t = T0;
  let sensorDistance = 0;
  const timed = sourcePoints.map((p, k) => {
    const speed = 8 + 4 * (k / (sourcePoints.length - 1));
    const entry = { ...p, t, speed };
    if (k + 1 < sourcePoints.length) {
      const next = sourcePoints[k + 1];
      const step = Geo.distanceMeters(p.lat, p.lon, next.lat, next.lon);
      sensorDistance += step;
      t += (step / speed) * 1000;
    }
    return entry;
  });
  const { result, output } = run(timed, gpx(referencePoints.map((p) => ({ ...p, t: null }))));
  assert.equal(output.points.length, timed.length);
  assert.equal(result.stats.insertedPoints, 0);
  const distance = segmentDistances(output).at(-1);
  assert.ok(distance > 7500 && distance < 8200, `laps distance ${distance.toFixed(0)}`);
  assert.ok(result.stats.maxDeviationAfter < 1.0, `laps deviation ${result.stats.maxDeviationAfter}`);
  // The rebuilt two-lap course follows the recorded sensor distance scale
  // (not a single lap or a straight chord across the loops).
  const ratio = distance / sensorDistance;
  assert.ok(ratio > 0.98 && ratio < 1.08, `laps ratio ${ratio.toFixed(3)}`);
  const speeds = intervalSpeeds(output);
  assert.ok(Math.max(...speeds) - Math.min(...speeds) > 1.5, 'laps follow the sensor speed variation');
}

console.log('SENSOR_SPEED_PROFILE profile/fallback/no-GPS/laps OK');
