// Regression for the 28.11.2026 web report:
// - a FIT workout with a long GPS gap must follow the reference length;
// - follow-reference must start at the reference start, not at a rotated
//   point on the closed loop that happens to match the source GPS;
// - FIT-derived GPX must declare the gpxtpx namespace Android accepts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseTrack, process as processTrack } from '../js/core/fixengine.js';
import { Geo } from '../js/core/geo.js';
import { installDomShim } from './dom-shim.mjs';

installDomShim();

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) =>
  fs.readFileSync(path.resolve(here, '../../app/src/test/resources', name));

const source = fixture('bug_20261128_source.fit');
const reference = fixture('bug_20261128_reference.gpx');
const sourceTimes = parseTrack(source, 'source.fit').points.map((point) => point.timeMs);

// The reported output declared gpxtpx children without binding the prefix.
assert.throws(
  () => parseTrack(fixture('bug_20261128_web_fixed.gpx'), 'broken.gpx'),
  /cannot parse XML/,
  'the original web output must be rejected as invalid XML'
);
const settings = {
  maxDeviationMeters: 30.0,
  fillMissingElevation: false,
  maxSpeedMetersPerSecond: 60.0
};

const follow = processTrack(
  source, 'source.fit', reference, 'reference.gpx',
  { ...settings, followReference: true }
);
const normal = processTrack(
  source, 'source.fit', reference, 'reference.gpx',
  { ...settings, followReference: false }
);

for (const [name, result] of [['follow', follow], ['normal', normal]]) {
  assert.match(
    result.outputText,
    /<gpx\b[^>]*xmlns:gpxtpx="http:\/\/www\.garmin\.com\/xmlschemas\/TrackPointExtension\/v2"/,
    `${name}: FIT output must declare the Android-compatible gpxtpx namespace`
  );
  const output = parseTrack(new TextEncoder().encode(result.outputText), 'output.gpx');
  const inserted = result.stats.insertedPoints || 0;
  assert.equal(result.stats.totalPoints, 1269 + inserted, `${name}: reported point count`);
  assert.equal(output.points.length, result.stats.totalPoints, `${name}: point count`);
  assert.equal(result.stats.unresolvedPoints, 0, `${name}: unresolved points`);
  // Every source timestamp is kept in order; long recording gaps receive
  // intermediate reference points with interpolated timestamps.
  const outputTimes = output.points.map((point) => point.timeMs);
  let cursor = 0;
  for (let index = 0; index < sourceTimes.length; index++) {
    const at = outputTimes.indexOf(sourceTimes[index], cursor);
    assert.ok(at >= 0, `${name}: source time ${index} must be preserved in order`);
    cursor = at + 1;
  }
}

const referenceLength = follow.referenceLengthMeters;
assert.ok(
  Math.abs(referenceLength - 5328.274132276553) < 0.01,
  `reference length ${referenceLength}`
);
assert.ok(
  follow.stats.distanceAfter >= referenceLength * 0.8 &&
    follow.stats.distanceAfter <= referenceLength * 1.2,
  `follow distance ${follow.stats.distanceAfter} must stay close to reference ${referenceLength}`
);
assert.ok(follow.stats.distanceAfter > 5000.0, `follow distance ${follow.stats.distanceAfter}`);

// The reference is a closed loop. A phase chosen by GPS proximity rotates the
// lap: the old output started 675 m from the reference start even though its
// total distance was correct. Follow-reference must pin the phase to zero.
const referencePoints = parseTrack(reference, 'reference.gpx', { reference: true }).points;
const followPoints = parseTrack(
  new TextEncoder().encode(follow.outputText), 'follow.gpx'
).points;
const startGap = Geo.distanceMeters(
  followPoints[0].lat, followPoints[0].lon,
  referencePoints[0].lat, referencePoints[0].lon
);
const referenceLast = referencePoints[referencePoints.length - 1];
const finishGap = Geo.distanceMeters(
  followPoints[followPoints.length - 1].lat, followPoints[followPoints.length - 1].lon,
  referenceLast.lat, referenceLast.lon
);
assert.ok(startGap < 0.01, `follow start is ${startGap} m from the reference start`);
assert.ok(finishGap < 0.01, `follow finish is ${finishGap} m from the reference finish`);

console.log(
  `WEB_REGRESSION reference=${referenceLength.toFixed(3)}m ` +
  `follow=${follow.stats.distanceAfter.toFixed(3)}m ` +
  `normal=${normal.stats.distanceAfter.toFixed(3)}m ` +
  `startGap=${startGap.toFixed(3)}m`
);
