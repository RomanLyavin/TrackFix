// A FIT timer stop/start splits the track into trkseg. When the gap between
// two segments follows a detour of the reference (a loop / "catheti"), the
// output must follow the reference instead of drawing a straight chord
// ("hypotenuse"). Short auto-pause splits and straight gaps stay untouched.
import assert from 'node:assert/strict';

import { process as processTrack, parseTrack } from '../js/core/fixengine.js';
import { Geo } from '../js/core/geo.js';
import { installDomShim } from './dom-shim.mjs';

installDomShim();

const LAT0 = 45.0;
const LON0 = 39.0;
const mLat = 1 / 111132.0;
const mLon = 1 / (111320.0 * Math.cos((LAT0 * Math.PI) / 180.0));
const point = (x, y) => ({ lat: LAT0 + y * mLat, lon: LON0 + x * mLon });

function gpx(segments) {
  const fmt = (ms) => new Date(ms).toISOString();
  const body = segments
    .map((points) => `<trkseg>${points
      .map((p) => {
        const cadence = p.cadence == null ? '' : `<extensions><cad>${p.cadence}</cad></extensions>`;
        return `<trkpt lat="${p.lat}" lon="${p.lon}">${p.t == null ? '' : `<time>${fmt(p.t)}</time>`}${cadence}</trkpt>`;
      })
      .join('')}</trkseg>`)
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><gpx xmlns="http://www.topografix.com/GPX/1/1" version="1.1"><trk>${body}</trk></gpx>`;
}

const settings = {
  maxDeviationMeters: 10.0,
  fillMissingElevation: true,
  followReference: false,
  detectPauses: false
};

function sourceTrack({ straight = false, gapSeconds = 120 } = {}) {
  const t0 = Date.parse('2026-06-06T05:00:00Z');
  const first = [];
  const second = [];
  if (straight) {
    // Reference is a straight 600 m road: the gap is already a straight line.
    for (let k = 0; k <= 10; k++) first.push({ ...point(0, k * 5), t: t0 + k * 1000 });
    for (let k = 0; k <= 10; k++) {
      second.push({ ...point(0, 550 + k * 5), t: t0 + (11 + k + gapSeconds) * 1000 });
    }
    return { segments: [first, second] };
  }
  // Reference: north 200 m, east 200 m, south 200 m — a 600 m detour between
  // (0, 0) and (200, 0), while the straight chord is only 200 m.
  for (let k = 0; k <= 10; k++) first.push({ ...point(0, k * 5), t: t0 + k * 1000 });
  for (let k = 0; k <= 10; k++) {
    second.push({ ...point(200, k * 5), t: t0 + (11 + k + gapSeconds) * 1000 });
  }
  return { segments: [first, second] };
}

function detourReference() {
  const points = [];
  for (let y = 0; y <= 200; y += 10) points.push(point(0, y));
  for (let x = 10; x <= 200; x += 10) points.push(point(x, 200));
  for (let y = 190; y >= 0; y -= 10) points.push(point(200, y));
  return gpx([points]);
}

function straightReference() {
  const points = [];
  for (let y = 0; y <= 600; y += 10) points.push(point(0, y));
  return gpx([points]);
}

function pathLength(points) {
  let total = 0;
  for (let i = 1; i < points.length; i++) {
    total += Geo.distanceMeters(
      points[i - 1].lat, points[i - 1].lon, points[i].lat, points[i].lon
    );
  }
  return total;
}

// Long segment gap across the U-shaped detour: filled along the reference.
{
  const source = gpx(sourceTrack().segments);
  const reference = detourReference();
  const result = processTrack(
    new TextEncoder().encode(source), 'source.gpx',
    new TextEncoder().encode(reference), 'reference.gpx', settings
  );
  const output = parseTrack(new TextEncoder().encode(result.outputText), 'output.gpx');
  assert.ok(result.stats.insertedPoints > 100, `inserted ${result.stats.insertedPoints}`);
  assert.equal(output.points.length, result.stats.totalPoints);
  const length = pathLength(output.points);
  assert.ok(length > 550 && length < 750, `output length ${length.toFixed(1)} m`);
  let maxStep = 0;
  for (let i = 1; i < output.points.length; i++) {
    maxStep = Math.max(maxStep, Geo.distanceMeters(
      output.points[i - 1].lat, output.points[i - 1].lon,
      output.points[i].lat, output.points[i].lon
    ));
  }
  assert.ok(maxStep < 30, `max step ${maxStep.toFixed(1)} m`);
  console.log(`GAP_SEGMENT_DETOUR inserted=${result.stats.insertedPoints} length=${length.toFixed(0)}m`);
}

// Short cross-segment split over the same detour: with "repair auto-pause"
// (default on) the gap is filled along the reference at the average speed,
// so the track stays connected instead of jumping across the loop.
{
  const source = gpx(sourceTrack({ gapSeconds: 30 }).segments);
  const reference = detourReference();
  const result = processTrack(
    new TextEncoder().encode(source), 'source.gpx',
    new TextEncoder().encode(reference), 'reference.gpx', settings
  );
  const output = parseTrack(new TextEncoder().encode(result.outputText), 'output.gpx');
  assert.ok(result.stats.insertedPoints > 20, `inserted ${result.stats.insertedPoints}`);
  const length = pathLength(output.points);
  assert.ok(length > 550 && length < 750, `short gap output length ${length.toFixed(1)} m`);
  let maxStep = 0;
  for (let i = 1; i < output.points.length; i++) {
    maxStep = Math.max(maxStep, Geo.distanceMeters(
      output.points[i - 1].lat, output.points[i - 1].lon,
      output.points[i].lat, output.points[i].lon
    ));
  }
  assert.ok(maxStep < 30, `short gap max step ${maxStep.toFixed(1)} m`);
}

// Long segment gap along a straight road: filled along the reference too,
// so the output is continuous with small steps.
{
  const source = gpx(sourceTrack({ straight: true }).segments);
  const reference = straightReference();
  const result = processTrack(
    new TextEncoder().encode(source), 'source.gpx',
    new TextEncoder().encode(reference), 'reference.gpx', settings
  );
  const output = parseTrack(new TextEncoder().encode(result.outputText), 'output.gpx');
  assert.ok(result.stats.insertedPoints > 100, `inserted ${result.stats.insertedPoints}`);
  const length = pathLength(output.points);
  assert.ok(length > 550 && length < 650, `straight gap output length ${length.toFixed(1)} m`);
  let maxStep = 0;
  for (let i = 1; i < output.points.length; i++) {
    maxStep = Math.max(maxStep, Geo.distanceMeters(
      output.points[i - 1].lat, output.points[i - 1].lon,
      output.points[i].lat, output.points[i].lon
    ));
  }
  assert.ok(maxStep < 30, `straight gap max step ${maxStep.toFixed(1)} m`);
}

// The same long segment detour with pause detection on: the last point of
// the first segment has zero cadence and is dropped as a pause. The gap left
// by that removal is still a long cross-segment detour and must be filled
// along the reference, not drawn as a straight chord ("hypotenuse").
{
  const track = sourceTrack();
  for (const segment of track.segments) {
    for (const point of segment) point.cadence = 80;
  }
  track.segments[0][track.segments[0].length - 1].cadence = 0;
  const source = gpx(track.segments);
  const reference = detourReference();
  const result = processTrack(
    new TextEncoder().encode(source), 'source.gpx',
    new TextEncoder().encode(reference), 'reference.gpx',
    { ...settings, detectPauses: true }
  );
  const output = parseTrack(new TextEncoder().encode(result.outputText), 'output.gpx');
  assert.equal(result.stats.pausePointsExcluded, 1);
  assert.ok(result.stats.insertedPoints > 100, `inserted ${result.stats.insertedPoints}`);
  const length = pathLength(output.points);
  assert.ok(length > 550 && length < 750, `paused output length ${length.toFixed(1)} m`);
  let maxStep = 0;
  for (let i = 1; i < output.points.length; i++) {
    maxStep = Math.max(maxStep, Geo.distanceMeters(
      output.points[i - 1].lat, output.points[i - 1].lon,
      output.points[i].lat, output.points[i].lon
    ));
  }
  assert.ok(maxStep < 30, `paused max step ${maxStep.toFixed(1)} m`);
  console.log(`GAP_SEGMENT_DETOUR_PAUSED inserted=${result.stats.insertedPoints} length=${length.toFixed(0)}m`);
}
