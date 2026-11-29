// Regression for the 28.11.2026 web report:
// - a FIT workout with a long GPS gap must follow the reference length;
// - FIT-derived GPX must declare the gpxtpx namespace Android accepts.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseTrack, process as processTrack } from '../js/core/fixengine.js';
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
  assert.equal(output.points.length, 1269, `${name}: point count`);
  assert.equal(result.stats.totalPoints, 1269, `${name}: reported point count`);
  assert.equal(result.stats.unresolvedPoints, 0, `${name}: unresolved points`);
  for (let index = 0; index < sourceTimes.length; index++) {
    assert.equal(output.points[index].timeMs, sourceTimes[index], `${name}: time ${index}`);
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

console.log(
  `WEB_REGRESSION reference=${referenceLength.toFixed(3)}m ` +
  `follow=${follow.stats.distanceAfter.toFixed(3)}m ` +
  `normal=${normal.stats.distanceAfter.toFixed(3)}m`
);
