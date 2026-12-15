// Regression for the rebuilt repair (web core): the reference has priority.
// - every point farther than the threshold, including a missing GPS fix, takes
//   the reference coordinate sampled at the source cadence;
// - repaired intervals must stay below the workout speed limit;
// - a stale cumulative <distance> is removed once coordinates change;
// - a repaired point that would create an implausible jump is reverted, so an
//   honest GPS gap is not turned into a false sprint.
import assert from 'node:assert/strict';

import { process as processTrack } from '../js/core/fixengine.js';
import { Geo } from '../js/core/geo.js';
import { SpeedLimit } from '../js/core/speed-limit.js';
import { installDomShim } from './dom-shim.mjs';

installDomShim();

const LAT0 = 45.0;
const LON = 39.0;
const STEP_METERS = 20.0;
const STEP_DEGREES = STEP_METERS / 111_132.0;
const LON_OFFSET = 80.0 / (111_320.0 * Math.cos((LAT0 * Math.PI) / 180.0));
const START_MS = Date.parse('2026-12-12T06:00:00Z');
const COUNT = 21;
const MISSING = 10;

function gpx(count, { missing = -1, offsetDegrees = 0.0, shiftMeters = 0.0, shiftAt = -1 } = {}) {
  const lines = [];
  for (let index = 0; index < count; index++) {
    const time = new Date(START_MS + index * 10_000).toISOString();
    const gone = index === missing;
    const spikeDegrees = index === shiftAt
      ? shiftMeters / (111_320.0 * Math.cos((LAT0 * Math.PI) / 180.0))
      : 0.0;
    const lat = gone ? '' : ` lat="${(LAT0 + index * STEP_DEGREES).toFixed(7)}"`;
    const lon = gone ? '' : ` lon="${(LON + offsetDegrees + spikeDegrees).toFixed(7)}"`;
    lines.push(`      <trkpt${lat}${lon}><time>${time}</time></trkpt>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">
  <trk><name>track</name><type>running</type><trkseg>
${lines.join('\n')}
  </trkseg></trk>
</gpx>`;
}

function run(source, reference) {
  return processTrack(
    new TextEncoder().encode(source), 'source.gpx',
    new TextEncoder().encode(reference), 'reference.gpx',
    { maxDeviationMeters: 10.0, fillMissingElevation: false }
  );
}

function outputPoints(result) {
  return result.outputText.split('<trkpt').slice(1).map((chunk, index) => {
    const lat = /lat="([^"]*)"/.exec(chunk);
    const lon = /lon="([^"]*)"/.exec(chunk);
    const time = /<time\b[^>]*>([^<]+)<\/time>/.exec(chunk);
    if (!time) throw new Error(`point ${index} has no time`);
    return {
      lat: lat && lat[1] ? Number(lat[1]) : null,
      lon: lon && lon[1] ? Number(lon[1]) : null,
      timeMs: Date.parse(time[1])
    };
  });
}

const source = gpx(COUNT, { missing: MISSING });
const sourceTimes = Array.from({ length: COUNT }, (_, index) => START_MS + index * 10_000);
const limit = SpeedLimit.maxMetersPerSecond(
  sourceTimes.map((timeMs, index) => ({
    lat: index === MISSING ? null : LAT0 + index * STEP_DEGREES,
    lon: index === MISSING ? null : LON,
    timeMs
  })),
  'running'
);
assert.ok(limit > 0, 'speed limit must be positive');

// A reference 80 m away: every point is farther than the 10 m threshold, so
// the whole recording is re-laid onto the reference, including the GPS gap.
const shifted = run(source, gpx(COUNT, { offsetDegrees: LON_OFFSET }));
assert.equal(shifted.qualityBefore.noGps.runs, 1, 'before: one missing GPS point');
assert.equal(shifted.qualityAfter.noGps.runs, 0, 'after: the gap is filled from the reference');
assert.equal(shifted.qualityAfter.spikes.runs, 0, 'after: no false sprint remains');
const shiftedPoints = outputPoints(shifted);
assert.equal(shiftedPoints.length, COUNT, 'point count is preserved');
assert.deepEqual(shiftedPoints.map((point) => point.timeMs), sourceTimes, 'times are preserved');
for (const point of shiftedPoints) {
  assert.ok(Geo.isValidCoordinate(point.lat, point.lon), 'every point has coordinates');
}
for (let index = 1; index < shiftedPoints.length; index++) {
  const previous = shiftedPoints[index - 1];
  const current = shiftedPoints[index];
  const seconds = (current.timeMs - previous.timeMs) / 1000.0;
  const meters = Geo.distanceMeters(previous.lat, previous.lon, current.lat, current.lon);
  assert.ok(meters / seconds <= limit + 1e-9, `interval ${index - 1}-${index} exceeds the limit`);
}
assert.equal(/<(?:[\w.-]+:)?distance\b/.test(shifted.outputText), false, 'distance is removed');

// A reference that matches the recording: only the missing point is filled,
// but that is already a coordinate change, so the stale distance must go.
const onRoute = run(source, gpx(COUNT));
assert.equal(onRoute.stats.fixedCoordinates, 1, 'only the missing point changes');
assert.ok(Geo.isValidCoordinate(outputPoints(onRoute)[MISSING].lat, outputPoints(onRoute)[MISSING].lon));
assert.equal(/<(?:[\w.-]+:)?distance\b/.test(onRoute.outputText), false, 'distance is removed');

// A reference with a 500 m spike: blindly copying it would create a false
// sprint. The speed repair spreads the fast interval over the neighbouring
// slow intervals along the reference instead of reverting the point.
const spiked = run(source, gpx(COUNT, { shiftAt: MISSING, shiftMeters: 500.0 }));
assert.equal(spiked.qualityAfter.spikes.runs, 0, 'after: no false sprint remains');
const spikedPoints = outputPoints(spiked);
assert.equal(spikedPoints.length, COUNT, 'point count is preserved');
assert.deepEqual(spikedPoints.map((point) => point.timeMs), sourceTimes, 'times are preserved');
for (let index = 1; index < spikedPoints.length; index++) {
  const previous = spikedPoints[index - 1];
  const current = spikedPoints[index];
  const seconds = (current.timeMs - previous.timeMs) / 1000.0;
  const meters = Geo.distanceMeters(previous.lat, previous.lon, current.lat, current.lon);
  assert.ok(meters / seconds <= limit + 1e-9, `spiked interval ${index - 1}-${index} exceeds the limit`);
}

console.log(
  `WEB_REFERENCE_PRIORITY limit=${(limit * 3.6).toFixed(1)}km/h ` +
  `fixed=${shifted.stats.fixedCoordinates} ` +
  `guarded=${spiked.stats.fixedCoordinates}`
);
