// Regression for the 05.12.2026 pause handling: a watch that accumulates
// distance while paused must not shift the point after the pause along the
// reference. With pause detection on, pause points are dropped, inflated
// distances are corrected, and follow-reference keeps the route continuous
// across every pause while covering the whole reference. Same fixture and
// assertions as the Android Pause20261205RegressionTest. The fixtures live in
// app/src/test/resources (not committed); the test is skipped when they are
// not available.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseTrack, process as processTrack } from '../js/core/fixengine.js';
import { ReferencePath } from '../js/core/reference.js';
import { parseGpx, referencePaths } from '../js/core/gpx.js';
import { Geo } from '../js/core/geo.js';
import { installDomShim } from './dom-shim.mjs';

installDomShim();

const here = path.dirname(fileURLToPath(import.meta.url));
const resourcePath = (name) => path.resolve(here, '../../app/src/test/resources', name);

const sourcePath = resourcePath('pause_20261205_source.fit');
const referencePath = resourcePath('pause_20261205_reference.gpx');

if (!fs.existsSync(sourcePath) || !fs.existsSync(referencePath)) {
  console.log('pause-follow test skipped: test fixtures are not available');
  process.exit(0);
}

const source = fs.readFileSync(sourcePath);
const reference = fs.readFileSync(referencePath);
const sourceTimes = parseTrack(source, 'source.fit').points.map((point) => point.timeMs);

const result = processTrack(
  source, 'pause_20261205_source.fit',
  reference, 'pause_20261205_reference.gpx',
  { maxDeviationMeters: 30.0, fillMissingElevation: true, followReference: true, detectPauses: true }
);

assert.equal(result.stats.pausePointsExcluded, 188, 'pause points excluded');
assert.equal(result.stats.pauseSecondsExcluded, 1239, 'pause seconds excluded');

const output = parseTrack(new TextEncoder().encode(result.outputText), 'output.gpx');
assert.equal(output.points.length, 707 - 188, 'output keeps every moving point');

// The recorded span is kept: pause points are dropped, time is not shifted.
const outputTimes = output.points.map((point) => point.timeMs).sort((a, b) => a - b);
assert.equal(outputTimes.length, 707 - 188);
for (let index = 1; index < outputTimes.length; index++) {
  assert.ok(outputTimes[index] >= outputTimes[index - 1], 'time order is kept');
}

const referencePathRoute = new ReferencePath(
  referencePaths(parseGpx(reference.toString('utf8'), { reference: true }))
);
const totalLength = referencePathRoute.totalLength;
assert.ok(Math.abs(totalLength - result.referenceLengthMeters) < 0.01);

// Follow the reference from its start to its end.
const first = output.points[0];
const last = output.points[output.points.length - 1];
const firstProjection = referencePathRoute.nearest(first.lat, first.lon, 100.0);
const lastProjection = referencePathRoute.nearest(last.lat, last.lon, 100.0);
assert.ok(firstProjection && firstProjection.s < 1.0, `start projects at ${firstProjection?.s}`);
assert.ok(
  lastProjection && totalLength - lastProjection.s < 1.0,
  `end projects at ${lastProjection?.s} of ${totalLength}`
);

// No point piles up on the reference end: the last 200 m carry real steps.
const tailStart = output.points.length - 20;
let tailDistance = 0.0;
for (let index = tailStart + 1; index < output.points.length; index++) {
  const a = output.points[index - 1];
  const b = output.points[index];
  tailDistance += Geo.distanceMeters(a.lat, a.lon, b.lat, b.lon);
}
assert.ok(tailDistance > 100.0, `tail distance ${tailDistance} m`);

// Across every pause the track continues where it stopped: the watch
// distance of the pause must not push it forward along the route.
for (let index = 1; index < output.points.length; index++) {
  const a = output.points[index - 1];
  const b = output.points[index];
  if (a.timeMs == null || b.timeMs == null) continue;
  const seconds = (b.timeMs - a.timeMs) / 1000;
  if (seconds <= 20) continue;
  const chord = Geo.distanceMeters(a.lat, a.lon, b.lat, b.lon);
  assert.ok(chord < 5.0, `chord ${chord} m across a ${seconds}s pause at ${new Date(a.timeMs).toISOString()}`);
}

// Without the option every point is kept.
const withoutPauses = processTrack(
  source, 'pause_20261205_source.fit',
  reference, 'pause_20261205_reference.gpx',
  { maxDeviationMeters: 30.0, fillMissingElevation: true, followReference: true, detectPauses: false }
);
assert.equal(withoutPauses.stats.pausePointsExcluded, 0);
assert.equal(withoutPauses.stats.pauseSecondsExcluded, 0);
const withoutPausesOutput = parseTrack(
  new TextEncoder().encode(withoutPauses.outputText), 'output.gpx'
);
assert.equal(withoutPausesOutput.points.length, 707 + withoutPauses.stats.insertedPoints);
let withoutPausesCursor = 0;
const withoutPausesTimes = withoutPausesOutput.points.map((point) => point.timeMs);
for (const time of sourceTimes) {
  const at = withoutPausesTimes.indexOf(time, withoutPausesCursor);
  assert.ok(at >= 0, 'every source timestamp is kept in the output');
  withoutPausesCursor = at + 1;
}

console.log(
  `pause-follow: excluded=${result.stats.pausePointsExcluded} ` +
  `pauseSeconds=${result.stats.pauseSecondsExcluded} points=${output.points.length} ` +
  `total=${totalLength.toFixed(2)}m`
);
