// Regression for the 29.11.2026 web report:
// a GPX recording has three long intervals without points. Follow-reference
// mode must not turn an unrecorded 3.2 km stretch into one chord across the
// reference; the finished track must still cover the whole reference.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Geo } from '../js/core/geo.js';
import { parseTrack, process as processTrack } from '../js/core/fixengine.js';
import { installDomShim } from './dom-shim.mjs';

installDomShim();

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) =>
  fs.readFileSync(path.resolve(here, '../../app/src/test/resources', name));

const sourceBytes = fixture('bug_20261129_source.gpx');
const referenceBytes = fixture('bug_20261129_reference.gpx');
const sourceTimes = parseTrack(sourceBytes, 'source.gpx').points.map((point) => point.timeMs);
const settings = {
  maxDeviationMeters: 30.0,
  fillMissingElevation: false,
  maxSpeedMetersPerSecond: 60.0
};

const follow = processTrack(
  sourceBytes, 'source.gpx', referenceBytes, 'reference.gpx',
  { ...settings, followReference: true }
);
const normal = processTrack(
  sourceBytes, 'source.gpx', referenceBytes, 'reference.gpx',
  { ...settings, followReference: false }
);
const output = parseTrack(new TextEncoder().encode(follow.outputText), 'output.gpx');

assert.equal(follow.stats.totalPoints, 5270 + follow.stats.insertedPoints);
assert.equal(output.points.length, follow.stats.totalPoints);
assert.ok(follow.stats.insertedPoints > 0, 'long recording gaps get intermediate reference points');
assert.equal(follow.stats.unresolvedPoints, 0);
const outputTimes = output.points.map((point) => point.timeMs);
let timeCursor = 0;
for (const time of sourceTimes) {
  const at = outputTimes.indexOf(time, timeCursor);
  assert.ok(at >= 0, 'every source timestamp is preserved in order');
  timeCursor = at + 1;
}
for (let index = 1; index < output.points.length; index++) {
  const a = output.points[index - 1];
  const b = output.points[index];
  const seconds = (b.timeMs - a.timeMs) / 1000;
  const meters = Geo.distanceMeters(a.lat, a.lon, b.lat, b.lon);
  if (seconds > 0) {
    assert.ok(meters / seconds <= 12.5 + 1e-6, `follow speed at ${new Date(b.timeMs).toISOString()} is ${(meters / seconds * 3.6).toFixed(1)} km/h`);
  }
}

const referenceLength = follow.referenceLengthMeters;
assert.ok(Math.abs(referenceLength - 24812.090058276273) < 0.01, `reference ${referenceLength}`);
assert.ok(
  follow.stats.distanceAfter >= referenceLength * 0.95 &&
    follow.stats.distanceAfter <= referenceLength * 1.05,
  `follow distance ${follow.stats.distanceAfter} must cover the reference ${referenceLength}`
);
let maxStep = 0;
for (let index = 1; index < output.points.length; index++) {
  maxStep = Math.max(maxStep, Geo.distanceMeters(
    output.points[index - 1].lat, output.points[index - 1].lon,
    output.points[index].lat, output.points[index].lon
  ));
}
assert.ok(maxStep < 50.0, `follow max step ${maxStep} m must not bridge a whole GPS gap`);

// Ordinary repair removes unrecorded gaps of a sensor-bearing track instead
// of filling them with synthetic sensor-less points.
assert.equal(normal.stats.insertedPoints, 0, 'unrecorded gaps are removed, not filled');
assert.equal(normal.stats.totalPoints, 5270);
const normalOutput = parseTrack(new TextEncoder().encode(normal.outputText), 'normal.gpx');
assert.equal(normalOutput.points.length, 5270);
const normalSegments = new Set(normalOutput.points.map((p) => p.segmentIndex));
assert.ok(normalSegments.size > 1, `gaps split the track into segments (${normalSegments.size})`);
let normalSegmentDistance = 0;
let normalMaxStep = 0;
for (let index = 1; index < normalOutput.points.length; index++) {
  const previous = normalOutput.points[index - 1];
  const current = normalOutput.points[index];
  if (previous.segmentIndex !== current.segmentIndex) continue;
  if (!Geo.isValidCoordinate(previous.lat, previous.lon) ||
      !Geo.isValidCoordinate(current.lat, current.lon)) continue;
  const step = Geo.distanceMeters(previous.lat, previous.lon, current.lat, current.lon);
  normalSegmentDistance += step;
  normalMaxStep = Math.max(normalMaxStep, step);
}
assert.ok(
  Math.abs(normalSegmentDistance - normal.stats.distanceAfter) < 1.0,
  `normal distance ${normal.stats.distanceAfter} must exclude removed gaps (${normalSegmentDistance})`
);
assert.ok(normalMaxStep < 200.0, `normal max step ${normalMaxStep} m must not bridge a whole gap`);

console.log(
  `WEB_20261129 reference=${referenceLength.toFixed(3)}m ` +
  `follow=${follow.stats.distanceAfter.toFixed(3)}m ` +
  `normal=${normal.stats.distanceAfter.toFixed(3)}m ` +
  `maxStep=${maxStep.toFixed(3)}m`
);
