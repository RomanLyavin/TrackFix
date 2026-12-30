// Regression for the 21.12.2026 report (SuperCycle-ride-20261221-1732.fit,
// reference "с работы домой.gpx").  The last 938 points (14:54:54–15:10:33)
// keep the GPS coordinates frozen at one spot while the recorded distance and
// speed keep growing.  With the 30 m tolerance and "elevation from reference"
// enabled, the repaired track must cover the whole open 11.73 km reference:
// start at the reference start, finish at the reference end and match the
// reference length within 50 m (it used to stop at ~11.05 km, cutting off the
// last ~600 m of the reference).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseTrack, process as processTrack } from '../js/core/fixengine.js';
import { referencePaths } from '../js/core/gpx.js';
import { Geo } from '../js/core/geo.js';
import { ReferencePath } from '../js/core/reference.js';
import { installDomShim } from './dom-shim.mjs';

installDomShim();

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) =>
  fs.readFileSync(path.resolve(here, '../../app/src/test/resources', name));

const source = fixture('bug_20261221_source.fit');
const reference = fixture('bug_20261221_reference.gpx');
const before = parseTrack(source, 'SuperCycle-ride-20261221-1732.fit', { reference: false });
const referenceFile = parseTrack(reference, 'с работы домой.gpx', { reference: true });

const FROZEN_START = 1161;
assert.equal(before.points.length, 2099);
assert.equal(before.points[2098].timeMs, Date.parse('2026-12-21T15:10:33Z'));
for (let i = FROZEN_START + 1; i < before.points.length; i++) {
  assert.ok(
    Geo.distanceMeters(
      before.points[FROZEN_START].lat, before.points[FROZEN_START].lon,
      before.points[i].lat, before.points[i].lon
    ) <= 0.5,
    `source point ${i} must still be frozen`
  );
}
assert.ok(
  before.points[2098].distance - before.points[FROZEN_START - 1].distance > 5000,
  'recorded distance grows during the frozen GPS tail'
);

const repaired = processTrack(
  source, 'SuperCycle-ride-20261221-1732.fit', reference, 'с работы домой.gpx',
  {
    maxDeviationMeters: 30,
    fillMissingElevation: true,
    followReference: false,
    detectPauses: false
  }
);
const output = parseTrack(new TextEncoder().encode(repaired.outputText), 'fixed.gpx', { reference: false });
const pathLength = (points) => {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Geo.distanceMeters(points[i - 1].lat, points[i - 1].lon, points[i].lat, points[i].lon);
  }
  return total;
};
const outputLength = pathLength(output.points);
const referenceLength = repaired.referenceLengthMeters;

assert.equal(output.points.length, 2099 + repaired.stats.insertedPoints);
assert.equal(repaired.stats.filledElevations, 0, 'all source elevations already exist');
assert.equal(repaired.stats.missingCoordinates, 0);
assert.deepEqual(repaired.warnings, []);
assert.ok(
  repaired.stats.fixedCoordinates >= 2099 - FROZEN_START &&
  repaired.stats.fixedCoordinates < 1200,
  `fixed coordinates ${repaired.stats.fixedCoordinates}`
);
assert.ok(
  Math.abs(referenceLength - 11731.79) <= 0.1,
  `reference length ${referenceLength}`
);
assert.ok(
  Math.abs(outputLength - referenceLength) <= 50,
  `output ${outputLength.toFixed(1)} m vs reference ${referenceLength.toFixed(1)} m`
);

// The whole reference is covered: start at its first vertex, finish at the
// last one (not ~600 m before the finish any more).
const referenceFirst = referenceFile.points[0];
const referenceLast = referenceFile.points[referenceFile.points.length - 1];
const outputFirst = output.points[0];
const outputLast = output.points[output.points.length - 1];
assert.ok(
  Geo.distanceMeters(outputFirst.lat, outputFirst.lon, referenceFirst.lat, referenceFirst.lon) <= 1,
  'output starts at the reference start'
);
assert.ok(
  Geo.distanceMeters(outputLast.lat, outputLast.lon, referenceLast.lat, referenceLast.lon) <= 1,
  'output ends at the reference end'
);

// The frozen GPS tail is spread along the reference to its finish. Inserted
// auto-pause points shift indices, so tail points are selected by time.
const refPath = new ReferencePath(referencePaths(referenceFile));
const frozenTime = before.points[FROZEN_START].timeMs;
let previousS = -1;
let tailChecked = 0;
for (const point of output.points) {
  if (point.timeMs == null || point.timeMs < frozenTime) continue;
  tailChecked++;
  const projection = refPath.nearest(point.lat, point.lon, 5);
  assert.ok(projection, `tail point ${tailChecked} must lie on the reference`);
  assert.ok(projection.distance < 1, `tail point ${tailChecked} is ${projection.distance} m off the reference`);
  assert.ok(projection.s >= previousS - 0.01, `tail point ${tailChecked} moves backwards`);
  previousS = projection.s;
}
assert.ok(tailChecked >= before.points.length - FROZEN_START, 'all frozen tail points are present');
assert.ok(
  Math.abs(previousS - referenceLength) <= 1,
  `tail finishes at ${previousS.toFixed(1)} m instead of ${referenceLength.toFixed(1)} m`
);
assert.ok(
  previousS - refPath.nearest(before.points[FROZEN_START].lat, before.points[FROZEN_START].lon, 50).s > 5000,
  'the frozen tail covers most of the remaining reference'
);

// Time, order, existing elevation and sensor values stay from the source
// (source points are matched by timestamp; inserted auto-pause points are extra).
const outputByTime = new Map(output.points.map((p) => [p.timeMs, p]));
let previousTime = -Infinity;
for (let i = 0; i < before.points.length; i++) {
  const a = before.points[i];
  const b = outputByTime.get(a.timeMs);
  assert.ok(b, `time ${i} is preserved`);
  assert.ok(a.timeMs >= previousTime, `time ${i} stays in order`);
  previousTime = a.timeMs;
  assert.ok(Math.abs(b.ele - a.ele) <= 1e-6, `elevation ${i}`);
  for (const field of ['hr', 'cadence', 'power', 'speed']) {
    if (a[field] == null) assert.ok(b[field] == null, `${field} ${i} should stay null`);
    else assert.ok(Math.abs(b[field] - a[field]) <= 1e-6, `${field} ${i}`);
  }
}

console.log(
  `WEB_20261221 out=${outputLength.toFixed(1)}m ref=${referenceLength.toFixed(1)}m ` +
  `fixed=${repaired.stats.fixedCoordinates} inserted=${repaired.stats.insertedPoints}`
);
