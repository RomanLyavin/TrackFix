// Pause detection: a point is a pause only when the file has cadence data and
// the cadence at that point is unusable. Pause points are dropped from the
// calculations and from the output; intervals touching them are counted as
// pause time.
import assert from 'node:assert/strict';

import { parseTrack, process as processTrack } from '../js/core/fixengine.js';
import { hasCadence, pauseMask, pauseSeconds } from '../js/core/pause.js';
import { installDomShim } from './dom-shim.mjs';

installDomShim();

const point = (second, speed, cadence) => ({
  lat: 45.0 + second * 0.0001,
  lon: 39.0,
  ele: 100.0,
  timeMs: Date.parse('2026-01-01T10:00:00Z') + second * 1000,
  speed,
  cadence
});

assert.equal(hasCadence([point(0, 65.535, null), point(1, null, null)]), false);
assert.deepEqual(
  pauseMask([point(0, 65.535, null), point(1, null, null)]),
  [false, false]
);

const mixed = [
  point(0, 3.0, 85),
  point(1, null, 255),
  point(2, 65.535, null),
  point(3, 0.0, 0),
  point(4, 3.0, 255),
  point(5, null, 85)
];
const mixedMask = pauseMask(mixed);
assert.deepEqual(mixedMask, [false, true, true, true, true, false]);
assert.equal(pauseSeconds(mixed, mixedMask), 5);

const gpx = (body) => `<?xml version="1.0" encoding="UTF-8"?>
<gpx xmlns="http://www.topografix.com/GPX/1/1" version="1.1">
  <trk><trkseg>${body}</trkseg></trk>
</gpx>`;
const trackPoint = (second, speed, cadence) => `
  <trkpt lat="${45.0 + second * 0.0001}" lon="39.0">
    <time>2026-01-01T10:00:${String(second).padStart(2, '0')}Z</time>
    <extensions><speed>${speed}</speed><cad>${cadence}</cad></extensions>
  </trkpt>`;
const reference = gpx([
  '<trkpt lat="45.0" lon="39.0"><time>2026-01-01T10:00:00Z</time></trkpt>',
  '<trkpt lat="45.01" lon="39.0"><time>2026-01-01T10:00:20Z</time></trkpt>'
].join(''));
const source = gpx([
  trackPoint(0, 3.0, 85),
  trackPoint(5, 65.535, 255),
  trackPoint(10, 3.0, 85)
].join(''));

const withPauses = processTrack(
  new TextEncoder().encode(source), 'source.gpx',
  new TextEncoder().encode(reference), 'reference.gpx',
  { detectPauses: true, fillMissingElevation: false }
);
const withoutPauses = processTrack(
  new TextEncoder().encode(source), 'source.gpx',
  new TextEncoder().encode(reference), 'reference.gpx',
  { detectPauses: false, fillMissingElevation: false }
);

assert.equal(withPauses.stats.pausePointsExcluded, 1);
assert.equal(withPauses.stats.pauseSecondsExcluded, 10);
assert.equal(withoutPauses.stats.pausePointsExcluded, 0);
assert.equal(withoutPauses.stats.pauseSecondsExcluded, 0);

const kept = parseTrack(new TextEncoder().encode(withPauses.outputText), 'output.gpx');
assert.equal(kept.points.length, 2);
assert.deepEqual(kept.points.map((p) => p.timeMs), [
  Date.parse('2026-01-01T10:00:00Z'),
  Date.parse('2026-01-01T10:00:10Z')
]);
const untouched = parseTrack(new TextEncoder().encode(withoutPauses.outputText), 'output.gpx');
assert.equal(untouched.points.length, 3);

console.log('pause tests passed');
