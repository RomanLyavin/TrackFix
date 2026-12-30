// Regression for the 06.06.2026 speed spike (web core).
//
// The reference passes the same road several times (out-and-back spurs). At
// 07:13 the source sits on the shared road point and continues along the
// main route, while the old tracker stayed on the earlier pass of the same
// road and then linearly interpolated progress across the skipped 2.4 km loop:
// ~91 km/h for several seconds although the speed sensor never showed more
// than 58.9 km/h.
//
// The repaired track must:
// - never move faster than the speed-sensor maximum (with the 10% sensor
//   error margin) on any 2-3 second window (and longer windows);
// - stay on the pass that actually lies under the source GPS instead of
//   riding the skipped loop;
// - keep the sections that are within the allowed deviation untouched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { process as processTrack, parseTrack } from '../js/core/fixengine.js';
import { Geo } from '../js/core/geo.js';
import { installDomShim } from './dom-shim.mjs';

installDomShim();

const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name) =>
  fs.readFileSync(path.resolve(here, '../../app/src/test/resources', name));

const sourceBytes = fixture('bug_20260606_source.fit');
const referenceBytes = fixture('bug_20260606_reference.gpx');
const source = parseTrack(sourceBytes, 'bug_20260606_source.fit');

// Maximum real speed from the track's speed sensor: a sample must stay within
// 2.5x of the local (+/-10 s) median so the stale 123 km/h glitch after the
// 06:31:57 timer pause does not count.
function sensorMaxSpeed(points) {
  const samples = points
    .filter((p) => Number.isFinite(p.speed) && p.speed >= 0 && Number.isFinite(p.timeMs))
    .map((p) => ({ t: p.timeMs, v: p.speed }));
  let best = 0;
  for (const s of samples) {
    if (!(s.v > 0)) continue;
    const near = samples
      .filter((o) => Math.abs(o.t - s.t) <= 10000)
      .map((o) => o.v)
      .sort((a, b) => a - b);
    const median = near[near.length >> 1];
    if (s.v > 2.5 * Math.max(median, 0.5) + 1.0) continue;
    best = Math.max(best, s.v);
  }
  return best;
}

function parseGpx(text) {
  const points = [];
  const re = /<trkpt\s+lat="([^"]+)"\s+lon="([^"]+)"[^>]*>([\s\S]*?)<\/trkpt>/g;
  let match;
  while ((match = re.exec(text))) {
    const time = /<time>([^<]+)<\/time>/.exec(match[3]);
    points.push({
      lat: Number(match[1]),
      lon: Number(match[2]),
      timeMs: time ? Date.parse(time[1]) : null
    });
  }
  return points;
}

// Max speed over all sliding windows of the given duration (seconds).
function maxWindowSpeed(points, windowSeconds) {
  let best = { speed: 0 };
  const timed = points.filter((p) => Number.isFinite(p.timeMs));
  const cumulative = [0];
  for (let i = 1; i < timed.length; i++) {
    cumulative[i] = cumulative[i - 1] + Geo.distanceMeters(
      timed[i - 1].lat, timed[i - 1].lon, timed[i].lat, timed[i].lon
    );
  }
  let j = 0;
  for (let i = 0; i < timed.length; i++) {
    if (j < i) j = i;
    while (j + 1 < timed.length && timed[j + 1].timeMs - timed[i].timeMs <= windowSeconds * 1000) {
      j++;
    }
    const seconds = (timed[j].timeMs - timed[i].timeMs) / 1000.0;
    if (seconds >= windowSeconds * 0.85) {
      const speed = (cumulative[j] - cumulative[i]) / seconds;
      if (speed > best.speed) best = { speed, i, j };
    }
  }
  return best;
}

const sensorMax = sensorMaxSpeed(source.points);
assert.ok(
  Math.abs(sensorMax * 3.6 - 58.9) < 0.5,
  `sensor max ${(sensorMax * 3.6).toFixed(1)} km/h`
);
const limit = sensorMax * 1.1;

const baseSettings = {
  maxDeviationMeters: 10.0,
  fillMissingElevation: true,
  followReference: false
};

for (const detectPauses of [false, true]) {
  const result = processTrack(
    sourceBytes, 'bug_20260606_source.fit',
    referenceBytes, 'bug_20260606_reference.gpx',
    { ...baseSettings, detectPauses }
  );
  const output = parseGpx(result.outputText).filter((p) => Number.isFinite(p.timeMs));

  for (const windowSeconds of [2, 3, 5, 20]) {
    const worst = maxWindowSpeed(output, windowSeconds);
    assert.ok(
      worst.speed <= limit + 1e-6,
      `pauses=${detectPauses} ${windowSeconds} s window speed ` +
      `${(worst.speed * 3.6).toFixed(1)} km/h exceeds ${(limit * 3.6).toFixed(1)} km/h`
    );
  }

  // 07:13:05-07:15:15: the source is on the main route (within the allowed
  // deviation), so the repaired track must stay next to the source instead of
  // riding the skipped reference loop.
  const from = Date.parse('2026-06-06T07:13:05+03:00');
  const to = Date.parse('2026-06-06T07:15:15+03:00');
  const sourceByTime = new Map(source.points.map((p) => [p.timeMs, p]));
  let checked = 0;
  let maxShift = 0;
  for (const point of output) {
    if (point.timeMs < from || point.timeMs > to) continue;
    const original = sourceByTime.get(point.timeMs);
    if (!original) continue;
    checked++;
    maxShift = Math.max(
      maxShift,
      Geo.distanceMeters(original.lat, original.lon, point.lat, point.lon)
    );
  }
  assert.ok(checked > 100, `checked points ${checked}`);
  assert.ok(
    maxShift < 15.0,
    `pauses=${detectPauses} 07:13-07:15 output shifted ${maxShift.toFixed(1)} m from source`
  );
  // The unrecorded 05:23:25-05:32:58 section is filled along the reference
  // (the triangle legs on the reference), so the route is connected from
  // start to finish with no coordinate jump and no straight chord.
  assert.ok(result.stats.insertedPoints > 0, 'gaps are filled along the reference');
  assert.equal(
    result.stats.totalPoints,
    source.points.length - (result.stats.pausePointsExcluded || 0) + result.stats.insertedPoints,
    'point count matches the inserted gap points'
  );
  const gapStart = Date.parse('2026-06-06T05:23:25+03:00');
  const gapEnd = Date.parse('2026-06-06T05:32:58+03:00');
  const gapPoints = output.filter((p) => p.timeMs > gapStart && p.timeMs < gapEnd);
  assert.ok(gapPoints.length > 500, `gap points ${gapPoints.length}`);
  // Sensor readings of the surrounding points are bridged across the filled
  // auto-pause section (no sensor gaps in the repaired track).
  const parsedOutput = parseTrack(
    new TextEncoder().encode(result.outputText), 'output.gpx'
  ).points;
  const filledSensors = parsedOutput.filter((p) => p.timeMs > gapStart && p.timeMs < gapEnd);
  assert.ok(
    filledSensors.every((p) =>
      Number.isFinite(p.hr) && Number.isFinite(p.cadence) &&
      Number.isFinite(p.power) && Number.isFinite(p.speed)),
    'auto-pause points carry bridged heart rate, cadence, power and speed'
  );
  const firstIndex = parsedOutput.findIndex((p) => p.timeMs > gapStart && p.timeMs < gapEnd);
  const lastIndex = parsedOutput.findLastIndex((p) => p.timeMs > gapStart && p.timeMs < gapEnd);
  const beforeGap = parsedOutput[firstIndex - 1];
  const afterGap = parsedOutput[lastIndex + 1];
  const within = (value, a, b) =>
    value >= Math.min(a, b) - 1 && value <= Math.max(a, b) + 1;
  for (const p of filledSensors) {
    assert.ok(within(p.hr, beforeGap.hr, afterGap.hr), `gap hr ${p.hr}`);
    assert.ok(within(p.cadence, beforeGap.cadence, afterGap.cadence), `gap cadence ${p.cadence}`);
    assert.ok(within(p.power, beforeGap.power, afterGap.power), `gap power ${p.power}`);
    assert.ok(p.speed > 0.5 && p.speed < 9, `gap speed ${p.speed}`);
  }
  // No large coordinate jump anywhere in the repaired track.
  if (!detectPauses) {
    let maxStep = 0;
    for (let i = 1; i < output.length; i++) {
      const step = Geo.distanceMeters(
        output[i - 1].lat, output[i - 1].lon, output[i].lat, output[i].lon
      );
      if (step > maxStep) maxStep = step;
    }
    assert.ok(maxStep < 45, `max coordinate step ${maxStep.toFixed(1)} m`);
  }
  // The gap follows the reference triangle (catheti), not the straight chord
  // between its ends.
  const gapStartPoint = source.points.find((p) => p.timeMs === gapStart);
  const gapEndPoint = source.points.find((p) => p.timeMs === gapEnd);
  const outputStart = output.find((p) => p.timeMs === gapStart);
  const outputEnd = output.find((p) => p.timeMs === gapEnd);
  const a = outputStart || gapStartPoint;
  const b = outputEnd || gapEndPoint;
  const dx = b.lon - a.lon;
  const dy = b.lat - a.lat;
  const chordLen = Math.hypot(dx, dy);
  let maxOffChord = 0;
  for (const p of gapPoints) {
    const off = Math.abs((p.lon - a.lon) * dy - (p.lat - a.lat) * dx) / chordLen;
    if (off > maxOffChord) maxOffChord = off;
  }
  // Convert degrees to metres (roughly) for the threshold check.
  assert.ok(
    maxOffChord * 111320 > 150,
    `gap deviates from the straight chord by ${(maxOffChord * 111320).toFixed(0)} m`
  );
  assert.ok(
    result.stats.distanceAfter > 54000 && result.stats.distanceAfter < 57000,
    `pauses=${detectPauses} distance ${result.stats.distanceAfter.toFixed(0)} m`
  );

  // Corrected blocks with a reliable speed sensor are re-laid with the
  // recorded speed profile, not the average: 06:23:10-06:31:57 matches the
  // reference within 10% (x=3846 m, y=4254 m) and follows the sensor speeds.
  const blockFrom = Date.parse('2026-06-06T06:23:10+03:00');
  const blockTo = Date.parse('2026-06-06T06:31:57+03:00');
  const outputByTime = new Map(output.map((p) => [p.timeMs, p]));
  let pairs = 0;
  let ratioSum = 0;
  let outSum = 0;
  let sensorSum = 0;
  for (let i = 1; i < source.points.length; i++) {
    const a = source.points[i - 1];
    const b = source.points[i];
    if (b.timeMs < blockFrom || b.timeMs > blockTo) continue;
    const oa = outputByTime.get(a.timeMs);
    const ob = outputByTime.get(b.timeMs);
    if (!oa || !ob) continue;
    const dt = (b.timeMs - a.timeMs) / 1000;
    if (!(dt > 0)) continue;
    const speedOut = Geo.distanceMeters(oa.lat, oa.lon, ob.lat, ob.lon) / dt;
    const speedSensor = ((a.speed ?? 0) + (b.speed ?? 0)) / 2;
    if (!(speedSensor > 0.5)) continue;
    pairs++;
    ratioSum += speedOut / speedSensor;
    outSum += speedOut;
    sensorSum += speedSensor;
  }
  assert.ok(pairs > 400, `profile pairs ${pairs}`);
  const profileRatio = ratioSum / pairs;
  assert.ok(
    profileRatio > 1.02 && profileRatio < 1.13,
    `pauses=${detectPauses} sensor profile ratio ${profileRatio.toFixed(3)}`
  );
  assert.ok(
    Math.abs(outSum - sensorSum * profileRatio) / outSum < 0.01,
    'output follows the sensor speed profile'
  );
  console.log(
    `SPEED_SPIKE_20260606 pauses=${detectPauses} ` +
    `sensorMax=${(sensorMax * 3.6).toFixed(1)}km/h ` +
    `3s=${(maxWindowSpeed(output, 3).speed * 3.6).toFixed(1)}km/h ` +
    `20s=${(maxWindowSpeed(output, 20).speed * 3.6).toFixed(1)}km/h ` +
    `shift=${maxShift.toFixed(1)}m distance=${result.stats.distanceAfter.toFixed(0)}m`
  );
}

// "Попробовать исправить автопаузу" checked (default): the unrecorded
// auto-pause section is continued along the reference at the average speed of
// that section (reference triangle legs, connected, no chord).
{
  const result = processTrack(
    sourceBytes, 'bug_20260606_source.fit',
    referenceBytes, 'bug_20260606_reference.gpx',
    { ...baseSettings, detectPauses: false, repairAutoPause: true }
  );
  const output = parseGpx(result.outputText).filter((p) => Number.isFinite(p.timeMs));
  const gapStart = Date.parse('2026-06-06T05:23:25+03:00');
  const gapEnd = Date.parse('2026-06-06T05:32:58+03:00');
  let gapDistance = 0;
  let gapPoints = 0;
  for (let i = 1; i < output.length; i++) {
    const a = output[i - 1];
    const b = output[i];
    if (a.timeMs < gapStart || b.timeMs > gapEnd) continue;
    gapDistance += Geo.distanceMeters(a.lat, a.lon, b.lat, b.lon);
    gapPoints++;
  }
  const gapSeconds = (gapEnd - gapStart) / 1000;
  const averageSpeed = gapDistance / gapSeconds;
  assert.ok(gapPoints > 500, `auto-pause gap points ${gapPoints}`);
  assert.ok(
    averageSpeed > 2.5 && averageSpeed < 4.5,
    `auto-pause average speed ${averageSpeed.toFixed(2)} m/s along the reference`
  );
  assert.ok(gapDistance > 1800 && gapDistance < 2300, `auto-pause path ${gapDistance.toFixed(0)} m`);

  // Unchecked: no synthetic points are added into the auto-pause gap.
  const noRepair = processTrack(
    sourceBytes, 'bug_20260606_source.fit',
    referenceBytes, 'bug_20260606_reference.gpx',
    { ...baseSettings, detectPauses: false, repairAutoPause: false }
  );
  assert.equal(noRepair.stats.insertedPoints, 0, 'auto-pause repair disabled');
  const noRepairPoints = parseGpx(noRepair.outputText).filter((p) => Number.isFinite(p.timeMs));
  assert.ok(
    noRepairPoints.every((p) => p.timeMs <= gapStart || p.timeMs >= gapEnd),
    'no points inside the auto-pause gap when repair is disabled'
  );
  console.log(
    `AUTOPAUSE_REPAIR points=${gapPoints} avg=${(averageSpeed * 3.6).toFixed(1)}km/h path=${gapDistance.toFixed(0)}m`
  );
}

// The new checkbox is wired in the web UI.
{
  const html = fs.readFileSync(path.resolve(here, '../index.html'), 'utf8');
  const appJs = fs.readFileSync(path.resolve(here, '../app.js'), 'utf8');
  assert.ok(html.includes('id="repair-autopause"'), 'auto-pause repair checkbox');
  assert.ok(html.includes('попробовать исправить автопаузу'), 'auto-pause checkbox label');
  assert.ok(appJs.includes('repairAutoPause'), 'auto-pause checkbox is passed to the fixer');
}
