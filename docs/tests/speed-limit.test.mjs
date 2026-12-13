// Regression for the false "rounded lap" repair (web core):
// a repaired point must not jump far away from its correctly recorded
// neighbours just because it was snapped to the reference;
// - repaired intervals must stay below the workout speed limit;
// - a stale cumulative <distance> must be removed once coordinates change;
// - the quality report must show the remaining GPS gap.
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
// The reference is a parallel line 80 m to the east.
const LON_OFFSET = 80.0 / (111_320.0 * Math.cos((LAT0 * Math.PI) / 180.0));
const START_MS = Date.parse('2026-12-12T06:00:00Z');
const COUNT = 21;
const MISSING = 10;

function gpx(count, { missing = -1, shift = 0.0, distance = true } = {}) {
  const lines = [];
  for (let index = 0; index < count; index++) {
    const time = new Date(START_MS + index * 10_000).toISOString();
    const gone = index === missing;
    const lat = gone ? '' : ` lat="${(LAT0 + index * STEP_DEGREES).toFixed(7)}"`;
    const lon = gone ? '' : ` lon="${(LON + shift).toFixed(7)}"`;
    const extensions = distance
      ? `<extensions><speed>2.0</speed><distance>${(index * STEP_METERS).toFixed(1)}</distance></extensions>`
      : '';
    lines.push(`      <trkpt${lat}${lon}><time>${time}</time>${extensions}</trkpt>`);
  }
  return `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">
  <trk><name>track</name><type>running</type><trkseg>
${lines.join('\n')}
  </trkseg></trk>
</gpx>`;
}

const source = gpx(COUNT, { missing: MISSING });
const reference = gpx(COUNT, { shift: LON_OFFSET, distance: false });
const result = processTrack(
  new TextEncoder().encode(source), 'source.gpx',
  new TextEncoder().encode(reference), 'reference.gpx',
  { maxDeviationMeters: 10.0, fillMissingElevation: false }
);

const sourcePoints = [];
for (let index = 0; index < COUNT; index++) {
  sourcePoints.push({
    lat: index === MISSING ? null : LAT0 + index * STEP_DEGREES,
    lon: index === MISSING ? null : LON,
    timeMs: START_MS + index * 10_000
  });
}
const limit = SpeedLimit.maxMetersPerSecond(sourcePoints, 'running');
assert.ok(limit > 0, 'speed limit must be positive');

assert.equal(result.qualityBefore.noGps.runs, 1, 'before: one missing GPS point');
assert.equal(result.qualityAfter.spikes.runs, 0, 'after: no false sprint remains');
assert.equal(result.qualityAfter.noGps.runs, 1, 'after: the honest gap remains');

const outputPoints = result.outputText.split('<trkpt').slice(1).map((chunk, index) => {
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
assert.equal(outputPoints.length, COUNT, 'point count is preserved');
assert.equal(outputPoints[MISSING].lat, null, 'the unrepairable point stays missing');
for (let index = 1; index < outputPoints.length; index++) {
  const previous = outputPoints[index - 1];
  const current = outputPoints[index];
  if (!Geo.isValidCoordinate(previous.lat, previous.lon) ||
      !Geo.isValidCoordinate(current.lat, current.lon)) continue;
  const seconds = (current.timeMs - previous.timeMs) / 1000.0;
  const meters = Geo.distanceMeters(previous.lat, previous.lon, current.lat, current.lon);
  assert.ok(
    meters / seconds <= limit + 1e-9,
    `interval ${index - 1}-${index} is ${(meters / seconds * 3.6).toFixed(1)} km/h`
  );
}
assert.equal(
  /<(?:[\w.-]+:)?distance\b/.test(result.outputText), true,
  'distance stays when the guard reverts the only changed point'
);

// When the repair is unambiguous, the stale distance must be removed; when
// the guard reverts the only changed point, the original geometry (and its
// distance field) is still valid and stays.
const onRoute = processTrack(
  new TextEncoder().encode(source), 'source.gpx',
  new TextEncoder().encode(gpx(COUNT, { distance: false })), 'reference.gpx',
  { maxDeviationMeters: 10.0, fillMissingElevation: false }
);
assert.equal(
  /<(?:[\w.-]+:)?distance\b/.test(onRoute.outputText), false,
  'distance is removed after a successful repair'
);

console.log(
  `WEB_SPEED_GUARD limit=${(limit * 3.6).toFixed(1)}km/h ` +
  `before=${result.qualityBefore.totalRuns} after=${result.qualityAfter.totalRuns}`
);
