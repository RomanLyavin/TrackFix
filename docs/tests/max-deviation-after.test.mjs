// The summary card must describe the repaired track relative to the
// reference, not the raw recording: an original GPS jump hundreds of metres
// away used to be shown as "> 300 m" even though the output lies on the
// reference after correction.
import assert from 'node:assert/strict';

import { process as processTrack } from '../js/core/fixengine.js';
import { installDomShim } from './dom-shim.mjs';

installDomShim();

const LAT0 = 45.0;
const LON0 = 39.0;
const mLat = 1 / 111132.0;
const mLon = 1 / (111320.0 * Math.cos((LAT0 * Math.PI) / 180.0));
const point = (x, y) => ({ lat: LAT0 + y * mLat, lon: LON0 + x * mLon });

function gpx(points) {
  const body = points
    .map((p) => `<trkpt lat="${p.lat}" lon="${p.lon}">${p.t == null ? '' : `<time>${new Date(p.t).toISOString()}</time>`}</trkpt>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><gpx xmlns="http://www.topografix.com/GPX/1/1" version="1.1"><trk><trkseg>${body}</trkseg></trk></gpx>`;
}

const reference = [];
for (let y = 0; y <= 200; y += 10) reference.push(point(0, y));

const t0 = Date.parse('2026-06-06T05:00:00Z');
const source = [];
for (let y = 0; y <= 200; y += 5) {
  // The whole raw recording drifts 50 m off the road, and one point jumps
  // another 400 m away — well beyond the 300 m cap.
  const x = y === 100 ? 450 : 50;
  source.push({ ...point(x, y), t: t0 + (y / 5) * 1000 });
}

const result = processTrack(
  new TextEncoder().encode(gpx(source)), 'source.gpx',
  new TextEncoder().encode(gpx(reference)), 'reference.gpx',
  { maxDeviationMeters: 10, fillMissingElevation: true, followReference: false, detectPauses: false }
);

assert.equal(result.stats.maxDeviationCapped, true, 'raw recording exceeds the cap');
assert.ok(result.stats.maxDeviationBefore >= 49, `before ${result.stats.maxDeviationBefore}`);
assert.equal(result.stats.maxDeviationAfterCapped, false, 'repaired track fits the reference');
assert.ok(
  result.stats.maxDeviationAfter < 1.0,
  `repaired deviation ${result.stats.maxDeviationAfter}`
);
console.log(
  `MAX_DEVIATION_AFTER beforeCapped=${result.stats.maxDeviationCapped} ` +
  `after=${result.stats.maxDeviationAfter.toFixed(2)}m fixed=${result.stats.fixedCoordinates}`
);
