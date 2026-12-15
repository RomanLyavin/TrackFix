// Regression for the 12.12.2026 report with the corrected 8.3 km reference:
// - the "corrected time/distance" summary must cover only the actually
//   corrected blocks, not the whole workout span and total distance gain;
// - points around a long gap keep the source coordinates (no unexplained
//   jumps at the gap boundary) and do not snap isolated near-threshold points;
// - "fill missing elevation" must not create jumps (the reference has no ele);
// - with pause detection the removed pause points do not paint the whole
//   route and do not produce added points inside the pause gaps.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseTrack, process as processTrack } from '../js/core/fixengine.js';
import { compareTracks } from '../js/preview.js';
import { Geo } from '../js/core/geo.js';
import { installDomShim } from './dom-shim.mjs';

installDomShim();

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) =>
  fs.readFileSync(path.resolve(here, '../../app/src/test/resources', name));

const source = fixture('bug_20261212_source.fit');
const reference = fixture('bug_20261212_reference.gpx');
const baseSettings = {
  maxDeviationMeters: 10.0,
  fillMissingElevation: true,
  followReference: false,
  detectPauses: false
};

const repaired = processTrack(source, 'source.fit', reference, 'reference.gpx', baseSettings);
const output = parseTrack(new TextEncoder().encode(repaired.outputText), 'output.gpx');
const before = parseTrack(source, 'source.fit');

assert.equal(repaired.stats.totalPoints, 2226);
assert.equal(output.points.length, 2226);
assert.equal(repaired.stats.missingCoordinates, 284);
assert.equal(repaired.stats.insertedPoints, 0);
assert.deepEqual(repaired.warnings, []);
assert.ok(
  repaired.stats.fixedCoordinates > 0 && repaired.stats.fixedCoordinates < 450,
  `fixed ${repaired.stats.fixedCoordinates}`
);
assert.ok(
  Math.abs(repaired.correctionDurationSeconds - 94.0) <= 1.0,
  `correction duration ${repaired.correctionDurationSeconds}`
);
assert.ok(
  Math.abs(repaired.correctionDistanceMeters - 317.2) < 2.0,
  `correction distance ${repaired.correctionDistanceMeters}`
);
assert.equal(repaired.qualityAfter.spikes.runs, 0);
assert.equal(repaired.qualityAfter.gaps.runs, 0);

// The reference has no elevations, so the elevation checkbox must not change
// the output (the old jumps were coordinate snaps at the repair boundaries).
const withoutElevation = processTrack(
  source, 'source.fit', reference, 'reference.gpx',
  { ...baseSettings, fillMissingElevation: false }
);
assert.equal(repaired.outputText, withoutElevation.outputText);

const pointAt = (points, iso) => {
  const target = Date.parse(iso);
  return points.find((point) => point.timeMs === target);
};
for (const iso of [
  '2026-12-12T06:24:08Z', '2026-12-12T06:24:09Z', '2026-12-12T06:24:10Z',
  '2026-12-12T06:31:32Z', '2026-12-12T06:31:33Z', '2026-12-12T06:31:34Z',
  '2026-12-12T06:31:35Z', '2026-12-12T06:27:57Z', '2026-12-12T06:27:58Z',
  '2026-12-12T06:27:59Z'
]) {
  const srcPoint = pointAt(before.points, iso);
  const outPoint = pointAt(output.points, iso);
  assert.ok(srcPoint && outPoint, `point ${iso} must exist`);
  const shift = Geo.distanceMeters(srcPoint.lat, srcPoint.lon, outPoint.lat, outPoint.lon);
  assert.ok(shift < 0.5, `point ${iso} shifted by ${shift.toFixed(1)} m`);
}

// With pauses, no points are invented inside the removed pause gaps and the
// preview highlights only a small corrected part instead of the whole route.
const paused = processTrack(
  source, 'source.fit', reference, 'reference.gpx',
  { ...baseSettings, detectPauses: true }
);
const pausedOutput = parseTrack(new TextEncoder().encode(paused.outputText), 'paused.gpx');
assert.equal(paused.stats.pausePointsExcluded, 408);
assert.equal(paused.stats.insertedPoints, 0);
assert.equal(paused.stats.totalPoints, 2226 - 408);
assert.equal(pausedOutput.points.length, 2226 - 408);
assert.deepEqual(paused.warnings, []);
assert.ok(
  Math.abs(paused.correctionDurationSeconds - 40.0) <= 1.0,
  `pause correction duration ${paused.correctionDurationSeconds}`
);
assert.ok(
  Math.abs(paused.correctionDistanceMeters - 136.4) < 2.0,
  `pause correction distance ${paused.correctionDistanceMeters}`
);
const comparison = compareTracks(before.points, pausedOutput.points);
const highlightedAfter = comparison.afterChanged.filter(Boolean).length;
assert.ok(
  highlightedAfter > 0 && highlightedAfter < 250,
  `paused preview highlighted ${highlightedAfter} of ${pausedOutput.points.length} points`
);
console.log(
  `WEB_20261212 fixed=${repaired.stats.fixedCoordinates} ` +
  `corr=${repaired.correctionDurationSeconds.toFixed(0)}s/${repaired.correctionDistanceMeters.toFixed(0)}m ` +
  `pause=${paused.stats.pausePointsExcluded} highlighted=${highlightedAfter}`
);
