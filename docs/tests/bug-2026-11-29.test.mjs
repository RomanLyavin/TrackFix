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

assert.equal(follow.stats.totalPoints, 5270);
assert.equal(output.points.length, 5270);
assert.equal(follow.stats.unresolvedPoints, 0);
assert.deepEqual(output.points.map((point) => point.timeMs), sourceTimes);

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

// The normal repair is intentionally left unchanged: it keeps the recorded
// route and its long gaps instead of stretching it over the reference.
assert.ok(normal.stats.distanceAfter < referenceLength * 0.85);
assert.equal(normal.stats.totalPoints, 5270);

console.log(
  `WEB_20261129 reference=${referenceLength.toFixed(3)}m ` +
  `follow=${follow.stats.distanceAfter.toFixed(3)}m ` +
  `normal=${normal.stats.distanceAfter.toFixed(3)}m ` +
  `maxStep=${maxStep.toFixed(3)}m`
);
