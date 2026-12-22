// Regression for the 21.12.2026 merge report: merging the two fixed GPX
// tracks (0946 and 1732) on the website produced a GPX whose points still
// used gpxtpx:hr / gpxtpx:cad / gpxtpx:speed extensions while the merged root
// declared only the default GPX namespace. XML parsers reject it
// ("'gpxtpx' is an undeclared prefix"), intervals.icu answers
// "Invalid 'gpx' input." The merged root must declare every namespace used by
// the source points, and the result must stay well-formed with all points,
// segments and sensors preserved.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { merge } from '../js/core/merge.js';
import { parseGpx } from '../js/core/gpx.js';
import { installDomShim } from './dom-shim.mjs';

installDomShim();

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) =>
  fs.readFileSync(path.resolve(here, '../../app/src/test/resources', name));

const nameA = 'SuperCycle-ride-20261221-0946_fixed.gpx';
const nameB = 'SuperCycle-ride-20261221-1732_fixed.gpx';
const fileA = fixture('bug_20261221_0946_fixed.gpx');
const fileB = fixture('bug_20261221_1732_fixed.gpx');
const parsedA = parseGpx(fileA);
const parsedB = parseGpx(fileB);

assert.equal(parsedA.points.length, 1915);
assert.equal(parsedB.points.length, 2099);
assert.equal(new Set(parsedA.points.map((p) => p.segmentIndex)).size, 10);
assert.equal(new Set(parsedB.points.map((p) => p.segmentIndex)).size, 7);

const merged = merge([
  { name: nameA, bytes: fileA },
  { name: nameB, bytes: fileB }
]);
assert.equal(merged.inputSourceCount, 2);
assert.equal(merged.contributedSources, 2);
assert.equal(merged.totalPoints, 4014);
assert.equal(merged.trimmedPoints, 0);
assert.deepEqual(merged.skippedSources, []);
assert.equal(merged.segmentCount, 17);
assert.equal(merged.suggestedName, 'SuperCycle-ride-20261221-0946_fixed_merged.gpx');

const output = merged.outputText;
const lines = output.split('\n');
assert.equal(lines[0], '<?xml version="1.0" encoding="UTF-8"?>');
const rootLine = lines[1];
assert.ok(rootLine.startsWith('<gpx '), `root line: ${rootLine}`);
assert.ok(rootLine.includes('xmlns="http://www.topografix.com/GPX/1/1"'), 'default GPX namespace');
assert.ok(rootLine.includes('version="1.1"'), 'GPX version');
assert.ok(rootLine.includes('creator="TrackFix"'), 'creator');
assert.ok(
  rootLine.includes('xmlns:gpxtpx="http://www.garmin.com/xmlschemas/TrackPointExtension/v2"'),
  `merged root must declare gpxtpx: ${rootLine}`
);

// Every prefixed element used in the document must be declared on the root.
const declaredPrefixes = new Set(
  [...rootLine.matchAll(/xmlns:([\w.-]+)=/g)].map((match) => match[1])
);
const usedPrefixes = new Set(
  [...output.matchAll(/<([A-Za-z_][\w.-]*):/g)].map((match) => match[1])
);
assert.ok(usedPrefixes.has('gpxtpx'), 'merged points must still use gpxtpx sensors');
for (const prefix of usedPrefixes) {
  assert.ok(declaredPrefixes.has(prefix), `undeclared namespace prefix ${prefix}`);
}

// dom-shim's DOM parser throws on unbound prefixes, so this also guards the
// exact XML failure intervals.icu reported.
const reparsed = parseGpx(output);
assert.equal(reparsed.points.length, 4014);
assert.equal(new Set(reparsed.points.map((p) => p.segmentIndex)).size, 17);
assert.equal(reparsed.points[0].timeMs, parsedA.points[0].timeMs);
assert.equal(reparsed.points[4013].timeMs, parsedB.points[parsedB.points.length - 1].timeMs);

// Time, coordinates, elevation and sensors are preserved from both sources in
// chronological order (0946 first, 1732 second without overlap trims).
const sourcePoints = [...parsedA.points, ...parsedB.points];
for (let i = 0; i < sourcePoints.length; i++) {
  const before = sourcePoints[i];
  const after = reparsed.points[i];
  assert.equal(after.timeMs, before.timeMs, `time ${i}`);
  for (const field of ['lat', 'lon', 'ele', 'speed', 'hr', 'cadence', 'power']) {
    if (before[field] == null) {
      assert.ok(after[field] == null, `${field} ${i} must stay null`);
    } else {
      assert.ok(
        Math.abs(after[field] - before[field]) <= 1e-6,
        `${field} ${i}: ${after[field]} vs ${before[field]}`
      );
    }
  }
}
assert.ok(reparsed.points[0].hr != null && reparsed.points[0].hr > 0, 'first point heart rate');
assert.ok(
  reparsed.points[1915].hr != null && reparsed.points[1915].hr > 0,
  'first point of the second source keeps its heart rate'
);
assert.ok(reparsed.points[0].cadence != null, 'first point cadence');
assert.ok(reparsed.points[0].speed != null, 'first point speed');

// The merge is chronological regardless of the order in which files were
// selected, and stays valid XML in both cases.
const reversed = merge([
  { name: nameB, bytes: fileB },
  { name: nameA, bytes: fileA }
]);
assert.equal(reversed.outputText, output);
assert.equal(parseGpx(reversed.outputText).points.length, 4014);

console.log(
  `WEB_20261221_MERGE points=${reparsed.points.length} segments=17 ` +
  `gpxtpx=${declaredPrefixes.has('gpxtpx')} bytes=${output.length}`
);
