// TrackFix web core: reference-priority track repair.
// Browser ES module, no dependencies except sibling geo.js and speed-limit.js.
//
// Two modes:
//   followReference = true  ("полностью из эталона")
//   followReference = false (ordinary repair)
//
// Both modes treat the reference as a continuous polyline: coordinates are
// sampled by linear interpolation between reference vertices at the recording
// cadence.  Time, point order, sensors and existing elevation are preserved;
// only long unrecorded intervals receive intermediate reference points.

import { Geo } from './geo.js';
import { SpeedLimit } from './speed-limit.js';

export const FIX_WARNINGS = Object.freeze({
  LARGE_CHANGES: 'LARGE_CHANGES',
  NO_REFERENCE_COVERAGE: 'NO_REFERENCE_COVERAGE',
  REFERENCE_SEGMENTS: 'REFERENCE_SEGMENTS',
  NO_GPS_RECONSTRUCTED: 'NO_GPS_RECONSTRUCTED',
  NOTHING_TO_FIX: 'NOTHING_TO_FIX'
});

const DEFAULT_SETTINGS = Object.freeze({
  maxDeviationMeters: 30.0,
  fillMissingElevation: true,
  followReference: false,
  detectPauses: false,
  maxSpeedMetersPerSecond: 60.0,
  activityType: null,
  speedLimitMetersPerSecond: null
});

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function clamp(value, low, high) {
  return Math.min(high, Math.max(low, value));
}

function secondsBetween(firstMs, secondMs) {
  if (!finite(firstMs) || !finite(secondMs)) return null;
  return (secondMs - firstMs) / 1000.0;
}

function validCoordinate(lat, lon) {
  return Geo.isValidCoordinate(lat ?? null, lon ?? null);
}

function pointSpeed(point) {
  const value = point.speed ?? point.speedMetersPerSecond ?? null;
  return finite(value) ? value : null;
}

function pointDistance(point) {
  const value = point.distance ?? point.cumulativeDistanceMeters ?? null;
  return finite(value) ? value : null;
}

function normalizePoint(source) {
  const point = source || {};
  return {
    lat: finite(point.lat) ? point.lat : null,
    lon: finite(point.lon) ? point.lon : null,
    ele: finite(point.ele) ? point.ele : null,
    timeMs: finite(point.timeMs) ? point.timeMs : null,
    segmentIndex: point.segmentIndex ?? 0,
    speed: pointSpeed(point),
    distance: pointDistance(point),
    cadence: point.cadence ?? null,
    hr: point.hr ?? null,
    power: point.power ?? null
  };
}

function emptyStats() {
  return makeStats({
    totalPoints: 0,
    fixedCoordinates: 0,
    missingCoordinates: 0,
    filledElevations: 0,
    problemBlocks: 0,
    unresolvedPoints: 0,
    maxDeviationBefore: 0.0,
    maxDeviationCapped: false,
    maxDeviationAfter: 0.0,
    maxDeviationAfterCapped: false,
    maxJumpBefore: 0.0,
    distanceBefore: 0.0,
    distanceAfter: 0.0,
    speedLimit: 0.0
  });
}

function makeStats(values) {
  return {
    totalPoints: values.totalPoints,
    fixedCoordinates: values.fixedCoordinates,
    missingCoordinates: values.missingCoordinates,
    filledElevations: values.filledElevations,
    problemBlocks: values.problemBlocks,
    unresolvedPoints: values.unresolvedPoints,
    maxDeviationBefore: values.maxDeviationBefore,
    maxDeviationCapped: values.maxDeviationCapped,
    maxDeviationAfter: values.maxDeviationAfter ?? 0.0,
    maxDeviationAfterCapped: values.maxDeviationAfterCapped ?? false,
    maxJumpBefore: values.maxJumpBefore,
    distanceBefore: values.distanceBefore,
    distanceAfter: values.distanceAfter,
    speedLimit: values.speedLimit,
    frozenRuns: values.frozenRuns ?? 0,
    frozenCoordinates: values.frozenCoordinates ?? 0,
    leadingFixed: values.leadingFixed ?? 0,
    trailingFixed: values.trailingFixed ?? 0,
    reconstructedCoordinates: values.reconstructedCoordinates ?? 0,
    insertedPoints: values.insertedPoints ?? 0
  };
}

// Maximum distance between the repaired geometry (including points inserted
// into long gaps) and the reference.  This is the value shown to the user:
// the old input may contain wild GPS jumps hundreds of metres away, while the
// repaired track is what actually has to match the reference.
function deviationFromReference(reference, lat, lon, inserted, searchRadius) {
  let maximum = 0.0;
  let capped = false;
  const check = (pLat, pLon) => {
    if (!validCoordinate(pLat, pLon)) return;
    const projection = reference.nearest(pLat, pLon, searchRadius);
    if (!projection) { capped = true; return; }
    if (projection.distance > maximum) maximum = projection.distance;
  };
  for (let i = 0; i < lat.length; i++) check(lat[i], lon[i]);
  for (const entry of inserted || []) check(entry.lat, entry.lon);
  return { maximum, capped };
}

function makeResult(
  lat, lon, ele, coordinateChanged, elevationFilled, stats, warnings,
  inserted = [], segmentBreaks = []
) {
  return {
    lat,
    lon,
    ele,
    coordinateChanged,
    elevationFilled,
    stats,
    warnings: Array.from(warnings),
    inserted,
    segmentBreaks
  };
}

function distanceOfArrays(lat, lon) {
  let total = 0.0;
  for (let index = 1; index < lat.length; index++) {
    if (!validCoordinate(lat[index - 1], lon[index - 1]) ||
        !validCoordinate(lat[index], lon[index])) continue;
    total += Geo.distanceMeters(lat[index - 1], lon[index - 1], lat[index], lon[index]);
  }
  return total;
}

function distanceWithInserted(lat, lon, inserted, segments = null) {
  if (!inserted || inserted.length === 0) {
    if (!segments) return distanceOfArrays(lat, lon);
    let total = 0.0;
    for (let index = 1; index < lat.length; index++) {
      if (segments[index] !== segments[index - 1]) continue;
      if (!validCoordinate(lat[index - 1], lon[index - 1]) ||
          !validCoordinate(lat[index], lon[index])) continue;
      total += Geo.distanceMeters(lat[index - 1], lon[index - 1], lat[index], lon[index]);
    }
    return total;
  }
  const byIndex = new Map();
  for (const entry of inserted) {
    if (!byIndex.has(entry.afterIndex)) byIndex.set(entry.afterIndex, []);
    byIndex.get(entry.afterIndex).push(entry);
  }
  const allLat = [];
  const allLon = [];
  const allSegments = segments ? [] : null;
  for (let index = 0; index < lat.length; index++) {
    allLat.push(lat[index]);
    allLon.push(lon[index]);
    if (allSegments) allSegments.push(segments[index]);
    for (const entry of byIndex.get(index) || []) {
      allLat.push(entry.lat);
      allLon.push(entry.lon);
      if (allSegments) {
        allSegments.push(entry.segmentIndex ?? segments[index] ?? 0);
      }
    }
  }
  return distanceWithInserted(allLat, allLon, [], allSegments);
}

function maxConsecutiveDistance(lat, lon, valid) {
  let maximum = 0.0;
  for (let index = 1; index < lat.length; index++) {
    if (!valid[index - 1] || !valid[index]) continue;
    maximum = Math.max(maximum, Geo.distanceMeters(
      lat[index - 1], lon[index - 1], lat[index], lon[index]
    ));
  }
  return maximum;
}

function isCycling(activityType, points) {
  const type = String(activityType ?? '').toLowerCase();
  if (type.includes('bik') || type.includes('cycl') || type.includes('ride')) return true;
  if (type.includes('run') || type.includes('walk') || type.includes('hike')) return false;
  return SpeedLimit.medianMetersPerSecond(points) * 3.6 >= 15.0;
}

// ---------------------------------------------------------------------------
// Reference geometry
// ---------------------------------------------------------------------------

/**
 * Closed reference tracks are recorded with a small gap between the last and
 * the first vertex.  Treat that gap as a straight closing segment so a track
 * crossing the start/finish line continues smoothly instead of jumping 40 m.
 * Open reference tracks are used as-is.
 */
function buildRoute(path) {
  const vertices = path.vertices.map((v) => ({ lat: v.lat, lon: v.lon, ele: v.ele ?? null }));
  const cumulative = path.cumulative.slice();
  if (path.closed && vertices.length > 1) {
    const first = vertices[0];
    const last = vertices[vertices.length - 1];
    const gap = Geo.distanceMeters(last.lat, last.lon, first.lat, first.lon);
    vertices.push({ lat: first.lat, lon: first.lon, ele: first.ele ?? null });
    cumulative.push(cumulative[cumulative.length - 1] + gap);
  }
  return {
    vertices,
    cumulative,
    totalLength: cumulative[cumulative.length - 1],
    closed: Boolean(path.closed),
    original: path
  };
}

function sampleRoute(route, u, closed = route.closed) {
  const L = route.totalLength;
  const verts = route.vertices;
  const cum = route.cumulative;
  if (!verts || verts.length === 0) return null;
  if (verts.length === 1 || L <= 1e-9) return verts[0];
  let s = u;
  if (closed) s = ((s % L) + L) % L;
  else s = Math.min(L, Math.max(0, s));
  let low = 0;
  let high = verts.length - 1;
  while (low + 1 < high) {
    const middle = (low + high) >> 1;
    if (cum[middle] <= s) low = middle;
    else high = middle;
  }
  const start = cum[low];
  const end = cum[low + 1];
  const t = end - start <= 1e-9 ? 0 : clamp((s - start) / (end - start), 0, 1);
  const a = verts[low];
  const b = verts[low + 1];
  let ele = null;
  if (a.ele != null && b.ele != null) ele = a.ele + (b.ele - a.ele) * t;
  else if (a.ele != null) ele = a.ele;
  else if (b.ele != null) ele = b.ele;
  return {
    lat: a.lat + (b.lat - a.lat) * t,
    lon: a.lon + (b.lon - a.lon) * t,
    ele
  };
}

/**
 * Closest point on the reference polyline inside the progress window
 * [u - tol, u + tol].  For closed routes the window is unwrapped periodically.
 */
function projectNear(route, u, lat, lon, tol, tieMargin = 0.0) {
  const L = route.totalLength;
  const cum = route.cumulative;
  const verts = route.vertices;
  const closed = route.closed;
  const lastSeg = verts.length - 2;
  if (lastSeg < 0) return null;
  const candidates = [];
  const evalSegment = (idx, shift, lo, hi) => {
    const a = verts[idx];
    const b = verts[idx + 1];
    const segStart = cum[idx] + shift;
    const segLen = cum[idx + 1] - cum[idx];
    if (segLen <= 1e-9) return;
    const from = Math.max(segStart, lo);
    const to = Math.min(segStart + segLen, hi);
    if (to < from) return;
    const p = Geo.projectOnSegment(lat, lon, a.lat, a.lon, b.lat, b.lon);
    const tMin = (from - segStart) / segLen;
    const tMax = (to - segStart) / segLen;
    const t = clamp(p.t, tMin, tMax);
    const projLat = a.lat + (b.lat - a.lat) * t;
    const projLon = a.lon + (b.lon - a.lon) * t;
    const dist = t === p.t ? p.distance : Geo.distanceMeters(lat, lon, projLat, projLon);
    const sGlobal = segStart + t * segLen;
    candidates.push({ u: sGlobal, distance: dist, lat: projLat, lon: projLon });
  };
  if (!closed) {
    const a = Math.max(0, u - tol);
    const b = Math.min(L, u + tol);
    if (b < a) return null;
    let lo = 0;
    let hi = lastSeg;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cum[mid + 1] < a) lo = mid + 1;
      else hi = mid;
    }
    for (let idx = lo; idx <= lastSeg && cum[idx] <= b; idx++) evalSegment(idx, 0, a, b);
  } else {
    const a = u - tol;
    const b = u + tol;
    const kStart = Math.floor(a / L);
    const kEnd = Math.floor(b / L);
    for (let k = kStart; k <= kEnd; k++) {
      const shift = k * L;
      const la = Math.max(a - shift, 0);
      const lb = Math.min(b - shift, L);
      if (lb < la) continue;
      let lo = 0;
      let hi = lastSeg;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (cum[mid + 1] < la) lo = mid + 1;
        else hi = mid;
      }
      for (let idx = lo; idx <= lastSeg && cum[idx] <= lb; idx++) evalSegment(idx, shift, a, b);
    }
  }
  if (candidates.length === 0) return null;
  let minDistance = Infinity;
  for (const candidate of candidates) {
    if (candidate.distance < minDistance) minDistance = candidate.distance;
  }
  let best = null;
  let bestDelta = Infinity;
  for (const candidate of candidates) {
    if (tieMargin > 0 && candidate.distance > minDistance + tieMargin) continue;
    const delta = Math.abs(candidate.u - u);
    if (tieMargin > 0) {
      if (delta < bestDelta - 1e-9 ||
          (Math.abs(delta - bestDelta) <= 1e-9 && (!best || candidate.distance < best.distance))) {
        best = candidate;
        bestDelta = delta;
      }
    } else if (!best || candidate.distance < best.distance) {
      best = candidate;
    }
  }
  return best;
}

function sampleReferenceOnePass(reference, s) {
  let offset = 0.0;
  const last = reference.paths.length - 1;
  for (let index = 0; index < reference.paths.length; index++) {
    const path = reference.paths[index];
    if (s <= offset + path.totalLength || index === last) {
      const local = clamp(s - offset, 0, path.totalLength);
      return path.pointAt(local, false);
    }
    offset += path.totalLength;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Distance prefixes
// ---------------------------------------------------------------------------

/**
 * Source cumulative distance from the recording itself.  Uses the recorded
 * cumulative <distance> field when present (exactly as recorded: percentage
 * correction is computed later), filling rare missing values linearly.
 */
function rawDistancePrefix(points) {
  const n = points.length;
  const D = new Array(n).fill(null);
  let count = 0;
  for (let i = 0; i < n; i++) {
    const d = pointDistance(points[i]);
    if (d != null) { D[i] = d; count++; }
  }
  if (count < 2) return derivedDistancePrefix(points, 30.0);
  let prev = -1;
  for (let i = 0; i < n; i++) {
    if (D[i] != null) {
      if (prev >= 0 && i - prev > 1) {
        for (let k = prev + 1; k < i; k++) {
          D[k] = D[prev] + (D[i] - D[prev]) * ((k - prev) / (i - prev));
        }
      }
      prev = i;
    }
  }
  if (prev >= 0 && prev < n - 1) {
    const lastRate = prev > 0 && points[prev].timeMs > points[prev - 1].timeMs
      ? (D[prev] - D[prev - 1]) / ((points[prev].timeMs - points[prev - 1].timeMs) / 1000)
      : 0;
    for (let k = prev + 1; k < n; k++) {
      const dt = (points[k].timeMs - points[prev].timeMs) / 1000;
      D[k] = D[prev] + Math.max(0, lastRate * dt);
    }
  }
  const first = D[0];
  return D.map((value) => Math.max(0, value - first));
}

/**
 * Plausible cumulative distance for repair mode.  Rejects sensor distance
 * jumps faster than the activity limit; falls back to speed, then geometry.
 */
function derivedDistancePrefix(points, limit) {
  const n = points.length;
  const raw = new Array(n).fill(0);
  const has = new Array(n).fill(false);
  const dts = new Array(n).fill(0);
  for (let i = 1; i < n; i++) {
    const a = points[i - 1];
    const b = points[i];
    const dt = secondsBetween(a.timeMs, b.timeMs);
    dts[i] = dt ?? 0;
    if (!(dt > 0)) continue;
    let val = null;
    const da = pointDistance(a);
    const db = pointDistance(b);
    if (da != null && db != null) {
      const dd = db - da;
      if (dd >= 0 && dd <= dt * limit) val = dd;
    }
    if (val == null) {
      let sp = null;
      if (a.speed != null && b.speed != null && a.speed >= 0 && b.speed >= 0) {
        sp = (a.speed + b.speed) / 2;
      } else if (a.speed != null && a.speed >= 0) sp = a.speed;
      else if (b.speed != null && b.speed >= 0) sp = b.speed;
      if (sp != null && sp <= limit) val = sp * dt;
    }
    if (val == null && validCoordinate(a.lat, a.lon) && validCoordinate(b.lat, b.lon)) {
      const g = Geo.distanceMeters(a.lat, a.lon, b.lat, b.lon);
      if (g <= dt * limit) val = g;
    }
    if (val != null) { raw[i] = val; has[i] = true; }
  }
  for (let i = 1; i < n; i++) {
    if (has[i]) continue;
    const dt = dts[i];
    if (!(dt > 0)) continue;
    let p = -1;
    let q = -1;
    for (let k = i - 1; k >= 1; k--) if (has[k] && dts[k] > 0) { p = k; break; }
    for (let k = i + 1; k < n; k++) if (has[k] && dts[k] > 0) { q = k; break; }
    let rate = 2.5;
    if (p >= 0 && q >= 0) rate = (i - p <= q - i) ? raw[p] / dts[p] : raw[q] / dts[q];
    else if (p >= 0) rate = raw[p] / dts[p];
    else if (q >= 0) rate = raw[q] / dts[q];
    if (!(rate > 0)) rate = 2.5;
    raw[i] = rate * dt;
    has[i] = true;
  }
  const D = new Array(n).fill(0);
  for (let i = 1; i < n; i++) D[i] = D[i - 1] + raw[i];
  return D;
}

// ---------------------------------------------------------------------------
// Gap points
// ---------------------------------------------------------------------------

/**
 * Long intervals without recorded points are filled along the reference so
 * the output does not jump in a straight chord across the route.  One point
 * per recorded second at most, timestamps interpolated linearly, no invented
 * sensor data.
 */
function buildGapPoints(
  points, progress, sampleAt, fillElevation, skipGapAfter = null, allowFill = true
) {
  const inserted = [];
  // A track with sensor readings (speed/cadence/power/heart rate) must not
  // get invented sensor-less sections: a gap between records has no readings
  // and is left empty instead of being filled with synthetic points.
  if (!allowFill) return inserted;
  for (let i = 1; i < points.length; i++) {
    const dt = secondsBetween(points[i - 1].timeMs, points[i].timeMs);
    if (dt === null || dt < 15.0) continue;
    const du = progress[i] - progress[i - 1];
    if (Math.abs(du) < 30.0) continue;
    // A timer stop/start in a FIT file splits the track into trkseg and
    // creates a gap between the segments.  Short auto-pause splits along
    // the road are already fine; fill a cross-segment gap when it is long
    // and the reference really detours between its ends (a straight chord
    // would cut the loop — the visible "hypotenuse").
    const segmentChanged = points[i].segmentIndex !== points[i - 1].segmentIndex;
    let detourFill = false;
    if (segmentChanged) {
      if (dt < 60.0) continue;
      const startVertex = sampleAt(progress[i - 1]);
      const endVertex = sampleAt(progress[i]);
      if (!startVertex || !endVertex) continue;
      if (!validCoordinate(startVertex.lat, startVertex.lon) ||
          !validCoordinate(endVertex.lat, endVertex.lon)) continue;
      const pathLength = Math.abs(du);
      const chord = Geo.distanceMeters(
        startVertex.lat, startVertex.lon, endVertex.lat, endVertex.lon
      );
      if (!(pathLength - chord >= 20.0 && chord < pathLength * 0.9)) continue;
      detourFill = true;
    }
    // A gap left by removed pause points is normally kept empty so pause time
    // is not re-inserted into the output.  A long cross-segment timer stop
    // across a reference detour is still filled: otherwise enabling "detect
    // pauses" turns the route into a straight chord across the loop.
    if (!detourFill && skipGapAfter && skipGapAfter.has(i - 1)) continue;
    const count = Math.min(2000, Math.max(1, Math.floor(dt)));
    const totalMs = points[i].timeMs - points[i - 1].timeMs;
    if (!(totalMs > 0)) continue;
    for (let step = 1; step <= count; step++) {
      const frac = step / (count + 1);
      const uu = progress[i - 1] + du * frac;
      const vertex = sampleAt(uu);
      if (!vertex || !validCoordinate(vertex.lat, vertex.lon)) continue;
      inserted.push({
        afterIndex: i - 1,
        lat: vertex.lat,
        lon: vertex.lon,
        ele: fillElevation ? (vertex.ele ?? null) : null,
        timeMs: Math.round(points[i - 1].timeMs + totalMs * frac),
        segmentIndex: points[i - 1].segmentIndex ?? 0,
        _u: uu
      });
    }
  }
  return inserted;
}

// ---------------------------------------------------------------------------
// Speed limits for the two user-visible rules
// ---------------------------------------------------------------------------

function maxAllowedSpeedMetersPerSecond(cycling) {
  return cycling ? 100.0 / 3.6 : 45.0 / 3.6;
}

/**
 * Maximum real speed reported by the track's speed sensor (FIT speed /
 * GPX speed extension), or null when the recording has no speed sensor data.
 *
 * Single glitch readings (for example a stale high value right after a timer
 * pause) are ignored: a sample must stay within 2.5x of the local speed
 * median (±10 s) to count.  The result is the "the repaired track must not be
 * much faster than this" reference for the speed-repair pass.
 */
function sensorReadingsCoverage(points) {
  let timed = 0;
  let withReading = 0;
  for (let i = 0; i < points.length; i++) {
    const point = points[i];
    if (!finite(point.timeMs)) continue;
    timed++;
    const hasReading =
      (finite(point.speed) && point.speed >= 0) ||
      finite(point.cadence) || finite(point.power) || finite(point.hr);
    if (hasReading) withReading++;
  }
  return timed >= 10 && withReading >= timed * 0.5;
}

function robustSensorMaxSpeed(points) {
  const samples = [];
  let timed = 0;
  for (let i = 0; i < points.length; i++) {
    if (!finite(points[i].timeMs)) continue;
    timed++;
    const speed = points[i].speed;
    if (!finite(speed) || speed < 0) continue;
    samples.push({ t: points[i].timeMs, v: speed });
  }
  // Speed sensor data must cover the recording (a few stray speed columns in
  // an otherwise sensor-less file do not describe the whole workout).
  if (samples.length < 10 || samples.length < timed * 0.5) return null;
  let best = null;
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i];
    if (s.v <= 0) continue;
    const near = [];
    for (let j = 0; j < samples.length; j++) {
      if (Math.abs(samples[j].t - s.t) <= 10000) near.push(samples[j].v);
    }
    near.sort((a, b) => a - b);
    const median = near[near.length >> 1];
    if (s.v > 2.5 * Math.max(median, 0.5) + 1.0) continue;
    if (best === null || s.v > best) best = s.v;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Mode A: follow the reference ("полностью из эталона")
// ---------------------------------------------------------------------------

function followByReference(input, reference, settings, cycling, speedLimitStats) {
  const n = input.length;
  const lat = input.map((p) => p.lat);
  const lon = input.map((p) => p.lon);
  const ele = input.map((p) => p.ele);
  const coordinateChanged = new Array(n).fill(false);
  const elevationFilled = new Array(n).fill(false);
  const warnings = new Set();
  const fillElevation = Boolean(settings.fillMissingElevation);
  // One pass over the reference exactly as it is given: no artificial closing
  // segment between the last and the first reference point, so the finish
  // stays at the reference finish even when the reference start and finish are
  // close but not the same point.
  const totalLength = reference.totalLength;
  const sampleAt = (value) => sampleReferenceOnePass(reference, value);
  const valid = input.map((p) => validCoordinate(p.lat, p.lon));
  const hasAnyCoordinate = valid.some(Boolean);
  const distanceBefore = distanceOfArrays(lat, lon);
  const maxJumpBefore = maxConsecutiveDistance(lat, lon, valid);

  const D = rawDistancePrefix(input);
  const totalD = D[n - 1] - D[0];
  const times = input.map((p) => p.timeMs);
  const s = new Array(n).fill(0);
  const allowedSpeed = maxAllowedSpeedMetersPerSecond(cycling);

  let fallback = false;
  if (totalD > 1.0 && totalLength > 0) {
    for (let i = 0; i < n; i++) {
      s[i] = totalLength * clamp((D[i] - D[0]) / totalD, 0, 1);
    }
  } else {
    fallback = true;
  }

  const checkTooFast = () => {
    for (let i = 1; i < n; i++) {
      const dt = secondsBetween(times[i - 1], times[i]);
      if (dt === null || dt <= 0) continue;
      const a = sampleAt(s[i - 1]);
      const b = sampleAt(s[i]);
      if (!a || !b) continue;
      const meters = Geo.distanceMeters(a.lat, a.lon, b.lat, b.lon);
      if (meters / dt > allowedSpeed + 1e-9) return true;
    }
    return false;
  };

  if (!fallback && checkTooFast()) fallback = true;
  if (fallback) {
    // Average speed along the reference over the recording time.  Long
    // stationary intervals (pauses/recording stops) do not move the point.
    const weights = new Array(n).fill(0);
    let totalMoving = 0.0;
    for (let i = 1; i < n; i++) {
      const dt = secondsBetween(times[i - 1], times[i]);
      if (dt === null || dt <= 0) continue;
      const dd = D[i] - D[i - 1];
      const stationary = dt >= 15.0 && Math.abs(dd) <= 1.0;
      const weight = stationary ? 0.0 : dt;
      weights[i] = weight;
      totalMoving += weight;
    }
    if (totalMoving > 0.0) {
      let acc = 0.0;
      s[0] = 0.0;
      for (let i = 1; i < n; i++) {
        acc += weights[i];
        s[i] = totalLength * (acc / totalMoving);
      }
    } else {
      const t0 = times[0];
      const tEnd = times[n - 1];
      for (let i = 0; i < n; i++) {
        s[i] = (finite(t0) && finite(tEnd) && tEnd > t0)
          ? totalLength * clamp((times[i] - t0) / (tEnd - t0), 0, 1) : 0.0;
      }
    }
  }

  let changedCount = 0;
  let missingPlaced = 0;
  for (let i = 0; i < n; i++) {
    const vertex = sampleAt(s[i]);
    if (!vertex || !validCoordinate(vertex.lat, vertex.lon)) continue;
    const changed = !valid[i] ||
      Math.abs((lat[i] ?? 0) - vertex.lat) > 1e-9 ||
      Math.abs((lon[i] ?? 0) - vertex.lon) > 1e-9;
    if (!valid[i]) missingPlaced++;
    lat[i] = vertex.lat;
    lon[i] = vertex.lon;
    coordinateChanged[i] = changed;
    if (changed) changedCount++;
    if (fillElevation && ele[i] == null && vertex.ele != null) {
      ele[i] = vertex.ele;
      elevationFilled[i] = true;
    }
  }

  const inserted = buildGapPoints(
    input, s, sampleAt, fillElevation, settings.skipGapAfter
  );
  for (const entry of inserted) delete entry._u;

  let maxDeviationBefore = 0.0;
  let maxDeviationCapped = false;
  const searchRadius = Math.max(300.0, clamp(settings.maxDeviationMeters, 1, 500) * 4.0);
  for (let i = 0; i < n; i++) {
    if (!valid[i]) continue;
    const projection = reference.nearest(input[i].lat, input[i].lon, searchRadius);
    if (!projection) { maxDeviationCapped = true; continue; }
    maxDeviationBefore = Math.max(maxDeviationBefore, projection.distance);
  }
  const afterDeviation = deviationFromReference(reference, lat, lon, inserted, searchRadius);

  if (!hasAnyCoordinate) warnings.add(FIX_WARNINGS.NO_GPS_RECONSTRUCTED);
  if (changedCount > Math.floor(n / 2) && n > 0) warnings.add(FIX_WARNINGS.LARGE_CHANGES);
  if (reference.paths.length > 1) warnings.add(FIX_WARNINGS.REFERENCE_SEGMENTS);

  return makeResult(
    lat, lon, ele, coordinateChanged, elevationFilled,
    makeStats({
      totalPoints: n + inserted.length,
      fixedCoordinates: changedCount,
      missingCoordinates: missingPlaced,
      filledElevations: elevationFilled.filter(Boolean).length,
      problemBlocks: 0,
      unresolvedPoints: 0,
      maxDeviationBefore,
      maxDeviationCapped,
      maxDeviationAfter: afterDeviation.maximum,
      maxDeviationAfterCapped: afterDeviation.capped,
      maxJumpBefore,
      distanceBefore,
      distanceAfter: distanceWithInserted(lat, lon, inserted),
      speedLimit: speedLimitStats,
      reconstructedCoordinates: changedCount,
      insertedPoints: inserted.length
    }),
    warnings,
    inserted
  );
}

/**
 * Consecutive points with the same coordinates (GPS frozen) while the
 * recording's distance keeps growing are a frozen GPS run, not a stop:
 * they never become progress anchors and their coordinates are rebuilt from
 * the reference.
 */
function detectFrozenFlags(input, D, valid, timesMs) {
  const n = input.length;
  const frozen = new Array(n).fill(false);
  let i = 0;
  while (i < n) {
    if (!valid[i]) { i++; continue; }
    let j = i;
    while (j + 1 < n && valid[j + 1] &&
      Geo.distanceMeters(input[j].lat, input[j].lon, input[j + 1].lat, input[j + 1].lon) <= 0.5) {
      j++;
    }
    if (j - i >= 2) {
      const t0 = timesMs[i];
      const t1 = timesMs[j];
      const duration = (t0 != null && t1 != null) ? (t1 - t0) / 1000.0 : 0.0;
      const moved = D[j] - D[i];
      if (duration > 0.0 && moved >= 10.0) {
        for (let k = i; k <= j; k++) frozen[k] = true;
      }
    }
    i = j + 1;
  }
  return frozen;
}

// ---------------------------------------------------------------------------
// Mode B: ordinary repair with reference priority
// ---------------------------------------------------------------------------

function repairSinglePath(input, reference, path, settings, cycling, speedLimitStats) {
  const n = input.length;
  const lat = input.map((p) => p.lat);
  const lon = input.map((p) => p.lon);
  const ele = input.map((p) => p.ele);
  const coordinateChanged = new Array(n).fill(false);
  const elevationFilled = new Array(n).fill(false);
  const warnings = new Set();
  const fillElevation = Boolean(settings.fillMissingElevation);
  const threshold = clamp(settings.maxDeviationMeters, 1.0, 500.0);
  const route = buildRoute(path);
  const L = route.totalLength;
  const closed = route.closed;
  const valid = input.map((p) => validCoordinate(p.lat, p.lon));
  const hasAnyCoordinate = valid.some(Boolean);
  const distanceBefore = distanceOfArrays(lat, lon);
  const maxJumpBefore = maxConsecutiveDistance(lat, lon, valid);

  const maxSpeed = maxAllowedSpeedMetersPerSecond(cycling);
  // A repaired interval must not be much faster than the fastest real speed
  // reported by the track's speed sensor (with a 10% margin for sensor error).
  // Without sensor data the old activity limit stays in force.
  const sensorMaxSpeed = robustSensorMaxSpeed(input);
  const smoothLimit = sensorMaxSpeed !== null
    ? Math.min(maxSpeed, Math.max(sensorMaxSpeed * 1.1, 4.0))
    : maxSpeed;
  const D = derivedDistancePrefix(input, maxSpeed);
  const totalD = D[n - 1] - D[0];
  const baseScale = totalD > 1.0 ? L / totalD : 1.0;
  const timeSpan = Math.max(1.0, (input[n - 1].timeMs - input[0].timeMs) / 1000.0);
  const avgSpeed = totalD / timeSpan;
  const plausibleSpeed = Math.min(maxSpeed, Math.max(6.0, avgSpeed * (cycling ? 5.0 : 3.0)));
  const progressLimit = Math.min(maxSpeed, cycling
    ? Math.max(6.0, avgSpeed * 4.0)
    : Math.max(3.5, avgSpeed * 1.8 + 1.0));
  const snapRadius = Math.min(250.0, Math.max(80.0, threshold * 3.0));
  const timesMs = input.map((p) => (finite(p.timeMs) ? p.timeMs : null));
  const frozen = detectFrozenFlags(input, D, valid, timesMs);

  const candidatesAt = (index) => {
    if (!valid[index]) return [];
    return reference.nearestCandidates(
      input[index].lat, input[index].lon, Math.max(300.0, threshold * 4.0), 64
    );
  };

  const runHypothesis = (seedIndex, seedS, dir) => {
    const u = new Array(n).fill(null);
    const waypoint = new Array(n).fill(false);
    const waypointDist = new Array(n).fill(Infinity);
    let lastIdx = seedIndex;
    let lastU = seedS;
    let k = baseScale;
    const kSamples = [baseScale, baseScale, baseScale];
    let scaleIdx = seedIndex;
    let scaleU = seedS;
    let waypoints = 1;
    let lastMoveTime = 0.0;
    let lastMoveDist = 0.0;
    u[seedIndex] = seedS;
    waypoint[seedIndex] = true;
    const seedProj = reference.nearest(input[seedIndex].lat, input[seedIndex].lon, 300.0);
    waypointDist[seedIndex] = seedProj ? seedProj.distance : Infinity;
    for (let i = seedIndex + 1; i < n; i++) {
      if (!valid[i] || frozen[i]) continue;
      const deltaD = Math.max(0.0, D[i] - D[lastIdx]);
      const expectedMove = deltaD * k;
      const predicted = lastU + dir * expectedMove;
      let tol = expectedMove <= 40
        ? Math.max(25.0, 0.15 * expectedMove + 10.0)
        : expectedMove <= 400
          ? Math.max(30.0, 0.25 * expectedMove)
          : Math.max(60.0, 0.45 * expectedMove);
      const dtLast = secondsBetween(input[lastIdx].timeMs, input[i].timeMs);
      const afterGap = dtLast !== null && dtLast > 15.0;
      if (afterGap) {
        tol = Math.max(tol, Math.min(L, dtLast * progressLimit));
      }
      const proj = projectNear(
        route, predicted, input[i].lat, input[i].lon, tol, afterGap ? 10.0 : 0.0
      );
      const speedNeeded = dtLast !== null && dtLast > 0.1 && proj
        ? (dir * (proj.u - lastU)) / dtLast : 0.0;
      const movesForward = proj && (dir > 0 ? proj.u >= lastU - 1.0 : proj.u <= lastU + 1.0);
      const tooFast = dtLast !== null && dtLast > 0.1 &&
        speedNeeded > progressLimit * 1.05;
      const localAccepted = proj && proj.distance <= snapRadius && movesForward &&
        speedNeeded >= -0.05 && !tooFast;
      // Reference routes often pass the same road twice (out-and-back spurs,
      // repeated laps, loops).  If the current branch stops matching the
      // source while another, later part of the reference lies exactly under
      // the source track, switch to that later branch instead of stretching
      // the progress along the wrong branch at an impossible speed.  The
      // overlapping part is re-projected onto the new branch so no straight
      // interpolation jumps across the skipped loop.
      const suspectBranch = localAccepted && proj &&
        proj.distance > Math.max(threshold * 1.5, 15.0);
      if (suspectBranch && !afterGap) {
        const improveLimit = Math.max(threshold * 2.0, 20.0);
        const forwardCandidates = reference.nearestCandidates(
          input[i].lat, input[i].lon, snapRadius, 16
        ).filter((c) => (dir > 0 ? c.s >= lastU - 1.0 : c.s <= lastU + 1.0));
        let best = null;
        // The sensor distance gives the expected progress at this moment; a
        // candidate far ahead of it is just another lap copy of the same
        // closed route (identical stadium laps), not the continuation after a
        // skipped loop.
        const expectedHere = seedS + dir * Math.max(0.0, D[i] - D[seedIndex]) * baseScale;
        const progressTolerance = Math.max(threshold * 5.0, 0.05 * Math.abs(expectedHere - seedS));
        for (const c of forwardCandidates) {
          if (proj && c.distance > proj.distance * 0.6) continue;
          if (Math.abs(dir * (c.s - expectedHere)) > progressTolerance) continue;
          if (!best || c.distance < best.distance) best = c;
        }
        if (best && best.distance <= improveLimit && !afterGap &&
            (!proj || best.distance < proj.distance * 0.6)) {
          // Confirm the new branch with the next few valid source points so a
          // single stray GPS fix cannot make the track jump ahead.
          let confirmU = best.s;
          let confirmD = D[i];
          let confirmed = 0;
          for (let j = i + 1; j < n && confirmed < 3; j++) {
            if (!valid[j] || frozen[j]) continue;
            const pred = confirmU + dir * Math.max(0.0, D[j] - confirmD) * baseScale;
            const pr = projectNear(
              route, pred, input[j].lat, input[j].lon,
              Math.max(50.0, threshold * 4.0)
            );
            if (!pr || pr.distance > improveLimit ||
                dir * (pr.u - confirmU) < -1.0) break;
            confirmed++;
            confirmU = pr.u;
            confirmD = D[j];
          }
          if (confirmed >= 2) {
            let remapStart = i;
            let nextU = best.s;
            const overlapRadius = Math.max(threshold * 3.0, 30.0);
            const backTol = Math.max(60.0, threshold * 5.0);
            const maxRemapSeconds = 300.0;
            for (let k = i - 1; k >= seedIndex; k--) {
              if (!valid[k] || frozen[k]) continue;
              if (!finite(input[k].timeMs) || !finite(input[k + 1].timeMs)) break;
              const dtStep = (input[k + 1].timeMs - input[k].timeMs) / 1000.0;
              if (!(dtStep > 0) || dtStep > 15.0) break;
              if ((input[i].timeMs - input[k].timeMs) / 1000.0 > maxRemapSeconds) break;
              const predU = nextU - dir * Math.max(0.0, D[i] - D[k]) * baseScale;
              const pr = projectNear(
                route, predU, input[k].lat, input[k].lon, backTol
              );
              if (!pr || pr.distance > overlapRadius) break;
              const backMoved = dir * (nextU - pr.u);
              if (backMoved < -1.0) break;
              if (dtStep > 0.1 && backMoved / dtStep > progressLimit * 1.05) break;
              nextU = pr.u;
              u[k] = pr.u;
              if (!waypoint[k]) {
                waypoint[k] = true;
                waypoints++;
              }
              waypointDist[k] = pr.distance;
              remapStart = k;
            }
            u[i] = best.s;
            waypoint[i] = true;
            waypointDist[i] = best.distance;
            waypoints++;
            const spanDt = (input[i].timeMs - input[remapStart].timeMs) / 1000.0;
            const spanDist = dir * (best.s - nextU);
            if (spanDt > 0 && spanDist >= 0) {
              lastMoveTime += spanDt;
              lastMoveDist += spanDist;
            }
            lastIdx = i;
            lastU = best.s;
            scaleIdx = i;
            scaleU = best.s;
            kSamples.length = 0;
            kSamples.push(baseScale, baseScale, baseScale);
            k = baseScale;
            continue;
          }
        }
      }
      if (localAccepted) {
        const baseD = D[i] - D[scaleIdx];
        const dtScale = secondsBetween(input[scaleIdx].timeMs, input[i].timeMs);
        if (baseD >= 10.0 && dtScale !== null && dtScale > 0.3) {
          const kNew = (dir * (proj.u - scaleU)) / baseD;
          const impliedSpeed = (dir * (proj.u - scaleU)) / dtScale;
          if (kNew >= 0.3 && kNew <= 3.0 && impliedSpeed <= progressLimit * 1.05) {
            kSamples.push(kNew);
            if (kSamples.length > 7) kSamples.shift();
            const sorted = kSamples.slice().sort((a, b) => a - b);
            k = sorted[Math.floor(sorted.length / 2)];
            scaleIdx = i;
            scaleU = proj.u;
          }
        }
        const moved = dir * (proj.u - lastU);
        if (dtLast !== null && dtLast > 0) {
          lastMoveTime += dtLast;
          lastMoveDist += moved;
        }
        u[i] = proj.u;
        waypoint[i] = true;
        waypointDist[i] = proj.distance;
        lastIdx = i;
        lastU = proj.u;
        waypoints++;
      }
    }
    const v = lastMoveTime > 0 ? lastMoveDist / lastMoveTime : 3.0;
    return {
      kind: 'seed', u, waypoint, waypointDist, waypoints, v, k,
      seedIndex, seedS, dir
    };
  };

  let firstValid = -1;
  for (let i = 0; i < n; i++) if (valid[i] && !frozen[i]) { firstValid = i; break; }
  if (firstValid < 0) firstValid = valid.findIndex(Boolean);
  const hypotheses = [];
  // Nominal one-pass mapping by source distance.
  {
    const u = new Array(n).fill(0.0);
    for (let i = 0; i < n; i++) u[i] = (D[i] - D[0]) * baseScale;
    let goodCount = 0;
    for (let i = 0; i < n; i++) {
      if (!valid[i]) continue;
      const vtx = sampleRoute(route, u[i], closed);
      if (!vtx) continue;
      if (Geo.distanceMeters(input[i].lat, input[i].lon, vtx.lat, vtx.lon) <= threshold) goodCount++;
    }
    hypotheses.push({
      kind: 'nominal', u, waypoint: new Array(n).fill(false),
      waypointDist: new Array(n).fill(Infinity), waypoints: goodCount,
      v: 3.0, seedIndex: -1, seedS: 0, dir: 1, score: goodCount, span: totalD * baseScale
    });
  }
  if (firstValid >= 0) {
    const cands = candidatesAt(firstValid).filter((c) => c.distance <= snapRadius);
    for (const c of cands.slice(0, 10)) {
      for (const dir of [1, -1]) {
        hypotheses.push(runHypothesis(firstValid, c.s, dir));
      }
    }
  }

  const expectedSpan = closed
    ? Math.max(1, Math.round(totalD / L)) * L
    : (totalD >= L * 0.8 ? L : totalD * baseScale);
  for (const h of hypotheses) {
    if (h.kind !== 'seed') { h.score = h.waypoints; continue; }
    const wpIdx = [];
    for (let i = 0; i < n; i++) if (h.waypoint[i]) wpIdx.push(i);
    const first = wpIdx[0];
    const last = wpIdx[wpIdx.length - 1];
    const dtLead = (input[first].timeMs - input[0].timeMs) / 1000.0;
    const dir = h.dir;
    let approxStart;
    let approxEnd;
    if (!closed && totalD >= L * 0.8) {
      approxStart = dir > 0 ? 0.0 : L;
      approxEnd = dir > 0 ? L : 0.0;
    } else if (closed) {
      approxStart = h.u[first] - dir * Math.max(0.0, dtLead) * Math.min(h.v, 6.0);
      const passes = Math.max(1, Math.round(totalD / L));
      approxEnd = approxStart + dir * passes * L;
    } else {
      approxStart = h.u[first] - dir * Math.max(0.0, dtLead) * Math.min(h.v, 6.0);
      approxEnd = h.u[last] + dir * Math.max(0.0, (input[n - 1].timeMs - input[last].timeMs) / 1000.0) * h.v;
    }
    h.span = Math.abs(approxEnd - approxStart);
    const spanErr = Math.abs(h.span - expectedSpan) / Math.max(1.0, expectedSpan);
    let boundaryPenalty = 0.0;
    if (!closed && totalD >= L * 0.8) {
      const estStart = h.u[first] - dir * Math.max(0.0, dtLead) * Math.min(h.v, 8.0);
      const expectedStart = dir > 0 ? 0.0 : L;
      boundaryPenalty = (Math.abs(Math.max(0.0, estStart) - expectedStart) / L) * 600.0;
    }
    h.spanErr = spanErr;
    h.score = h.waypoints - spanErr * 100.0 - boundaryPenalty;
  }

  hypotheses.sort((a, b) => b.score - a.score);
  let best = hypotheses[0];
  let forceNominal = false;
  if (!closed && totalD > L * 1.2) forceNominal = true;
  if (!forceNominal && best.kind === 'seed') {
    let eligibleCount = 0;
    for (let i = 0; i < n; i++) {
      if (!valid[i] || frozen[i]) continue;
      if (reference.nearest(input[i].lat, input[i].lon, snapRadius)) eligibleCount++;
    }
    if (eligibleCount > 0 && best.waypoints < eligibleCount * 0.6) forceNominal = true;
  }
  if (forceNominal) {
    best = hypotheses.find((h) => h.kind === 'nominal') || best;
  }

  // Build final progress for every original point.
  const u = new Array(n).fill(null);
  const waypoint = best.waypoint || new Array(n).fill(false);
  if (best.kind === 'nominal') {
    for (let i = 0; i < n; i++) u[i] = (D[i] - D[0]) * baseScale;
  } else {
    for (let i = 0; i < n; i++) if (best.u[i] != null) u[i] = best.u[i];
    const wpIdx = [];
    for (let i = 0; i < n; i++) if (waypoint[i]) wpIdx.push(i);
    const firstWp = wpIdx[0];
    const lastWp = wpIdx[wpIdx.length - 1];
    const dir = best.dir ?? 1;
    // When the very first recorded point is accepted as an anchor, there were
    // no leading points to interpolate from the start boundary.  For a
    // one-pass recording of the whole open route, align that first anchor to
    // the reference start (or end in reverse) if it is only a short offset
    // away: otherwise the first ~100 m of the reference is silently dropped
    // and the result stays ~90 m shorter than the reference.
    if (!closed && totalD >= L * 0.8 && firstWp === 0) {
      const startBoundary = dir > 0 ? 0.0 : L;
      const startShift = Math.abs(best.u[firstWp] - startBoundary);
      if (startShift > 1e-9 && startShift <= Math.max(threshold * 5.0, 100.0)) {
        best.u[firstWp] = startBoundary;
        u[firstWp] = startBoundary;
      }
    }
    for (let w = 0; w + 1 < wpIdx.length; w++) {
      const a = wpIdx[w];
      const b = wpIdx[w + 1];
      const dt = (input[b].timeMs - input[a].timeMs) / 1000.0;
      if (dt > 15.0 && Math.abs(best.u[b] - best.u[a]) < 30.0) {
        for (let i = a + 1; i < b; i++) u[i] = best.u[a];
      } else {
        for (let i = a + 1; i < b; i++) {
          let frac;
          if (dt > 0) frac = (input[i].timeMs - input[a].timeMs) / 1000.0 / dt;
          else frac = (i - a) / (b - a);
          frac = clamp(frac, 0, 1);
          u[i] = best.u[a] + (best.u[b] - best.u[a]) * frac;
        }
      }
    }
    const t0 = input[0].timeMs;
    const tFirst = input[firstWp].timeMs;
    const uFirst = best.u[firstWp];
    const dtLeadTotal = (tFirst - t0) / 1000.0;
    const vLead = best.v;
    if (!closed && totalD >= L * 0.8) {
      const startBoundary = dir > 0 ? 0.0 : L;
      for (let i = 0; i < firstWp; i++) {
        const frac = dtLeadTotal > 0 ? (input[i].timeMs - t0) / 1000.0 / dtLeadTotal : 0.0;
        u[i] = startBoundary + (uFirst - startBoundary) * clamp(frac, 0, 1);
      }
    } else {
      for (let i = 0; i < firstWp; i++) {
        const dtBack = (input[i].timeMs - tFirst) / 1000.0;
        u[i] = uFirst + dir * dtBack * vLead;
      }
    }
    const dtTailAll = (input[n - 1].timeMs - input[lastWp].timeMs) / 1000.0;
    let targetEnd;
    if (closed) {
      const passes = Math.max(1, Math.round(totalD / L));
      const targetLoop = u[0] + dir * passes * L;
      const need = dir * (targetLoop - best.u[lastWp]);
      if (dtTailAll > 0.2 && need > 0 && need / dtTailAll <= plausibleSpeed * 1.05) {
        targetEnd = targetLoop;
      } else {
        targetEnd = best.u[lastWp] + dir * Math.max(0.0, dtTailAll) * best.v;
      }
    } else if (totalD >= L * 0.8) {
      const routeEnd = dir > 0 ? L : 0.0;
      const need = dir * (routeEnd - best.u[lastWp]);
      const expectedRemaining = Math.max(0.0, dtTailAll) * best.v;
      // A frozen-GPS tail (the recording keeps growing its distance while
      // the coordinates stay at one point) must be laid out by the recorded
      // distance too: if it covers the rest of the route at a plausible
      // speed, the track reaches the reference finish instead of stopping at
      // the previous waypoint speed average (which cut ~600 m off a 11.7 km
      // route when the first 15 minutes of the tail were slower).
      const tailRecorded = Math.max(0.0, D[n - 1] - D[lastWp]) * baseScale;
      const tailSpeed = dtTailAll > 0.2 ? need / dtTailAll : Infinity;
      const reachesEnd = need > 0.0 && tailRecorded >= need * 0.95 &&
        tailSpeed <= plausibleSpeed * 1.05;
      if (need <= 0) targetEnd = best.u[lastWp] + dir * expectedRemaining;
      else if (expectedRemaining > need * 1.5 || reachesEnd) targetEnd = routeEnd;
      else targetEnd = best.u[lastWp] + dir * expectedRemaining;
      targetEnd = dir > 0 ? Math.min(L, targetEnd) : Math.max(0.0, targetEnd);
    } else {
      targetEnd = best.u[lastWp] + dir * Math.max(0.0, dtTailAll) * best.v;
    }
    const tLast = input[lastWp].timeMs;
    const dtTail = (input[n - 1].timeMs - tLast) / 1000.0;
    if (dtTail > 0) {
      for (let i = lastWp + 1; i < n; i++) {
        const frac = (input[i].timeMs - tLast) / 1000.0 / dtTail;
        u[i] = best.u[lastWp] + (targetEnd - best.u[lastWp]) * clamp(frac, 0, 1);
      }
    } else {
      for (let i = lastWp + 1; i < n; i++) u[i] = best.u[lastWp];
    }
  }

  // Re-lay each corrected block along the reference with the speed profile
  // from the track's speed sensor.  The block starts and ends where the
  // source deviates from the reference by more than the threshold.  Its
  // sensor distance x (integrated speed over the block) is compared with the
  // reference sub-path length y: when x and y are close (within 12%), the
  // block is driven along the reference at the recorded speeds instead of
  // the uniform average interpolation computed above.  A large mismatch
  // (detour, shortcut, wrong branch) keeps the previous average behaviour.
  if (sensorMaxSpeed !== null && n > 2) {
    const willCorrect = new Array(n).fill(false);
    for (let i = 0; i < n; i++) {
      if (!valid[i] || frozen[i]) { willCorrect[i] = true; continue; }
      if (!finite(u[i])) continue;
      const vtx = sampleRoute(route, u[i], closed);
      if (!vtx || !validCoordinate(vtx.lat, vtx.lon)) continue;
      const dist = Geo.distanceMeters(input[i].lat, input[i].lon, vtx.lat, vtx.lon);
      if (dist <= threshold + 1e-6) continue;
      const local = projectNear(
        route, u[i], input[i].lat, input[i].lon, Math.max(threshold, 30.0)
      );
      if (local && local.distance <= threshold + 1e-6) continue;
      willCorrect[i] = true;
    }
    const speedAt = (index) => {
      const speed = input[index].speed;
      if (!finite(speed) || speed < 0) return null;
      return Math.min(speed, smoothLimit);
    };
    const maxStepSeconds = 10.0;
    const tolerance = 0.12;
    let i = 0;
    while (i < n) {
      if (!willCorrect[i]) { i++; continue; }
      const a = i;
      let b = i;
      while (b + 1 < n && willCorrect[b + 1]) {
        const dtNext = secondsBetween(input[b].timeMs, input[b + 1].timeMs);
        if (dtNext === null || dtNext <= 0 || dtNext > maxStepSeconds) break;
        b++;
      }
      if (b > a && finite(input[a].timeMs) && finite(input[b].timeMs) &&
          finite(u[a]) && finite(u[b])) {
        const du = u[b] - u[a];
        const y = Math.abs(du);
        if (y > Math.max(threshold, 1.0)) {
          const steps = new Array(b - a + 1).fill(0.0);
          let x = 0.0;
          let sensorOk = true;
          for (let k = a + 1; k <= b; k++) {
            const dt = secondsBetween(input[k - 1].timeMs, input[k].timeMs);
            if (dt === null || !(dt > 0) || dt > maxStepSeconds) { sensorOk = false; break; }
            const s1 = speedAt(k - 1);
            const s2 = speedAt(k);
            if (s1 === null && s2 === null) { sensorOk = false; break; }
            const speed = s1 !== null && s2 !== null ? (s1 + s2) / 2 : (s1 !== null ? s1 : s2);
            const step = speed * dt;
            steps[k - a] = step;
            x += step;
          }
          if (sensorOk && x > 0 && Math.abs(x - y) / y <= tolerance) {
            const dirSign = du >= 0 ? 1 : -1;
            const scale = y / x;
            let cum = 0.0;
            const startU = u[a];
            for (let k = a + 1; k <= b; k++) {
              cum += steps[k - a];
              u[k] = startU + dirSign * Math.min(y, cum * scale);
            }
            u[b] = startU + dirSign * y;
          }
        }
      }
      i = b + 1;
    }
  }

  // Replace coordinates only where the source point differs from the
  // reference sample (or has no GPS).  Everything else stays untouched.
  const outLat = input.map((p) => p.lat);
  const outLon = input.map((p) => p.lon);
  const changedSeed = new Array(n).fill(false);
  const validDeviation = new Array(n).fill(Infinity);
  let fixedCoordinates = 0;
  let missingCoordinates = 0;
  for (let i = 0; i < n; i++) {
    const vtx = sampleRoute(route, u[i], closed);
    if (!vtx || !validCoordinate(vtx.lat, vtx.lon)) continue;
    if (valid[i] && !frozen[i]) {
      const dist = Geo.distanceMeters(input[i].lat, input[i].lon, vtx.lat, vtx.lon);
      if (dist <= threshold + 1e-6) continue;
      // The interpolated progress may be a few metres off; keep the source
      // point when it lies within the tolerance of the reference nearby.
      // Otherwise a 9 m deviation next to a 10 m threshold turns into a
      // visible zigzag when isolated points snap onto the reference line.
      const local = projectNear(
        route, u[i], input[i].lat, input[i].lon, Math.max(threshold, 30.0)
      );
      if (local && local.distance <= threshold + 1e-6) {
        u[i] = local.u;
        continue;
      }
      validDeviation[i] = local ? local.distance : dist;
    } else if (!valid[i]) {
      missingCoordinates++;
    }
    outLat[i] = vtx.lat;
    outLon[i] = vtx.lon;
    changedSeed[i] = true;
    fixedCoordinates++;
  }
  // A tiny isolated block whose deviation only barely exceeds the threshold
  // (GPS wobble around the tolerance boundary) makes a visible zigzag when
  // snapped onto the reference.  Keep it when the surrounding points are
  // already within tolerance.
  for (let i = 0; i < n; i++) {
    if (!(changedSeed[i] && valid[i] && !frozen[i])) continue;
    let end = i;
    while (end + 1 < n && changedSeed[end + 1] && valid[end + 1] && !frozen[end + 1]) end++;
    const length = end - i + 1;
    let maxDeviation = 0.0;
    for (let k = i; k <= end; k++) {
      maxDeviation = Math.max(maxDeviation, validDeviation[k]);
    }
    const leftKept = i === 0 || (valid[i - 1] && !changedSeed[i - 1]);
    const rightKept = end === n - 1 || (valid[end + 1] && !changedSeed[end + 1]);
    if (length <= 3 && leftKept && rightKept && maxDeviation <= threshold * 1.05 + 1e-6) {
      for (let k = i; k <= end; k++) {
        outLat[k] = input[k].lat;
        outLon[k] = input[k].lon;
        changedSeed[k] = false;
        fixedCoordinates--;
      }
    }
    i = end;
  }

  const hasSensorReadings = sensorReadingsCoverage(input);
  // Unrecorded gaps of a sensor-bearing track are removed: no synthetic
  // points are inserted, and the output track is split into separate
  // segments so consumers do not draw a straight chord across the gap.
  const gapBreaks = [];
  let statsSegments = null;
  if (hasSensorReadings) {
    statsSegments = new Array(n);
    let shift = 0;
    for (let i = 0; i < n; i++) {
      if (i > 0) {
        const dtGap = secondsBetween(input[i - 1].timeMs, input[i].timeMs);
        if (dtGap !== null && dtGap >= 15.0) {
          shift++;
          gapBreaks.push(i);
        }
      }
      statsSegments[i] = (input[i].segmentIndex ?? 0) + shift;
    }
  }
  const inserted = buildGapPoints(
    input, u, (value) => sampleRoute(route, value, closed), fillElevation,
    settings.skipGapAfter, !hasSensorReadings
  );

  // Speed repair ("размазать" a fast interval over slower neighbours):
  // re-lay the points inside a time window along the reference in proportion
  // to time, keeping both ends of the window fixed.
  const byIdx = new Map();
  for (const e of inserted) {
    if (!byIdx.has(e.afterIndex)) byIdx.set(e.afterIndex, []);
    byIdx.get(e.afterIndex).push(e);
  }
  const seq = [];
  for (let i = 0; i < n; i++) {
    seq.push({ lat: outLat[i], lon: outLon[i], u: u[i], t: input[i].timeMs, orig: i, ins: null });
    for (const e of byIdx.get(i) || []) {
      seq.push({ lat: e.lat, lon: e.lon, u: e._u, t: e.timeMs, orig: null, ins: e });
    }
  }
  const maxSmoothPasses = Math.min(20000, Math.max(500, seq.length * 3));
  for (let pass = 0; pass < maxSmoothPasses; pass++) {
    let fixedOne = false;
    for (let k = 1; k < seq.length; k++) {
      const dt = (seq[k].t - seq[k - 1].t) / 1000.0;
      if (!(dt > 0)) continue;
      const meters = Geo.distanceMeters(seq[k - 1].lat, seq[k - 1].lon, seq[k].lat, seq[k].lon);
      if (meters / dt <= smoothLimit) continue;
      let Lw = Math.max(0, k - 2);
      let Rw = Math.min(seq.length - 1, k + 1);
      if (Rw - Lw < 2) {
        if (Rw < seq.length - 1) Rw++;
        else if (Lw > 0) Lw--;
      }
      const windowSpeed = () => Math.abs(seq[Rw].u - seq[Lw].u) /
        Math.max(0.001, (seq[Rw].t - seq[Lw].t) / 1000.0);
      let guard = 0;
      while (windowSpeed() > smoothLimit * 0.92 && guard++ < seq.length) {
        const leftOk = Lw > 0;
        const rightOk = Rw < seq.length - 1;
        if (!leftOk && !rightOk) break;
        let left = false;
        if (leftOk && rightOk) {
          const dtL = (seq[Lw].t - seq[Lw - 1].t) / 1000.0;
          const dtR = (seq[Rw + 1].t - seq[Rw].t) / 1000.0;
          const spL = dtL > 0 ? Math.abs(seq[Lw].u - seq[Lw - 1].u) / dtL : Infinity;
          const spR = dtR > 0 ? Math.abs(seq[Rw + 1].u - seq[Rw].u) / dtR : Infinity;
          left = spL <= spR;
        } else left = leftOk;
        if (left) Lw--; else Rw++;
      }
      const totalT = (seq[Rw].t - seq[Lw].t) / 1000.0;
      if (totalT > 0) {
        for (let j = Lw + 1; j < Rw; j++) {
          const f = (seq[j].t - seq[Lw].t) / 1000.0 / totalT;
          const uu = seq[Lw].u + (seq[Rw].u - seq[Lw].u) * f;
          const vtx = sampleRoute(route, uu, closed);
          if (!vtx) continue;
          seq[j].u = uu;
          seq[j].lat = vtx.lat;
          seq[j].lon = vtx.lon;
        }
      }
      fixedOne = true;
      break;
    }
    if (!fixedOne) break;
  }

  for (const s of seq) {
    if (s.orig != null) {
      u[s.orig] = s.u;
      outLat[s.orig] = s.lat;
      outLon[s.orig] = s.lon;
    } else if (s.ins) {
      s.ins._u = s.u;
      s.ins.lat = s.lat;
      s.ins.lon = s.lon;
      if (fillElevation) {
        const vtx = sampleRoute(route, s.u, closed);
        s.ins.ele = vtx ? (vtx.ele ?? null) : null;
      }
    }
  }
  for (const e of inserted) delete e._u;

  // Missing elevation is filled from the reference sample for every source
  // point, including points whose coordinates were kept.
  if (fillElevation) {
    for (let i = 0; i < n; i++) {
      if (ele[i] != null) continue;
      const vtx = sampleRoute(route, u[i], closed);
      if (vtx && vtx.ele != null) {
        ele[i] = vtx.ele;
        elevationFilled[i] = true;
      }
    }
  }

  // Final changed flags and repaired-block counter.
  let problemBlocks = 0;
  let inBad = false;
  let unresolved = 0;
  let changedTotal = 0;
  let missingTotal = 0;
  for (let i = 0; i < n; i++) {
    const changed = !valid[i] ||
      Math.abs((input[i].lat ?? 0) - outLat[i]) > 1e-9 ||
      Math.abs((input[i].lon ?? 0) - outLon[i]) > 1e-9;
    coordinateChanged[i] = changed;
    if (changed) {
      changedTotal++;
      if (!valid[i]) missingTotal++;
      if (!inBad) { problemBlocks++; inBad = true; }
    } else {
      inBad = false;
    }
    if (!validCoordinate(outLat[i], outLon[i])) unresolved++;
  }
  const filledElevations = elevationFilled.filter(Boolean).length;

  let maxDeviationBefore = 0.0;
  let maxDeviationCapped = false;
  const searchRadius = Math.max(300.0, threshold * 4.0);
  for (let i = 0; i < n; i++) {
    if (!valid[i]) continue;
    const projection = reference.nearest(input[i].lat, input[i].lon, searchRadius);
    if (!projection) { maxDeviationCapped = true; continue; }
    maxDeviationBefore = Math.max(maxDeviationBefore, projection.distance);
  }
  const afterDeviation = deviationFromReference(
    reference, outLat, outLon, inserted, searchRadius
  );

  const fixedMoved = changedTotal;
  if (!hasAnyCoordinate) warnings.add(FIX_WARNINGS.NO_GPS_RECONSTRUCTED);
  if (fixedMoved > Math.floor(n / 2) && n > 0) warnings.add(FIX_WARNINGS.LARGE_CHANGES);
  if (unresolved > 0) warnings.add(FIX_WARNINGS.NO_REFERENCE_COVERAGE);

  return makeResult(
    outLat, outLon, ele, coordinateChanged, elevationFilled,
    makeStats({
      totalPoints: n + inserted.length,
      fixedCoordinates: changedTotal,
      missingCoordinates: missingTotal,
      filledElevations,
      problemBlocks,
      unresolvedPoints: unresolved,
      maxDeviationBefore,
      maxDeviationCapped,
      maxDeviationAfter: afterDeviation.maximum,
      maxDeviationAfterCapped: afterDeviation.capped,
      maxJumpBefore,
      distanceBefore,
      distanceAfter: distanceWithInserted(outLat, outLon, inserted, statsSegments),
      speedLimit: speedLimitStats,
      reconstructedCoordinates: hasAnyCoordinate ? 0 : changedTotal,
      insertedPoints: inserted.length
    }),
    warnings,
    inserted,
    gapBreaks
  );
}

/**
 * Ordinary repair for a multi-segment reference: the reference is treated as
 * a sequence of independent polylines; the recording is laid onto the whole
 * sequence by distance in one pass.  Simple and safe for split references.
 */
function repairMultiPath(input, reference, settings, speedLimitStats) {
  const n = input.length;
  const lat = input.map((p) => p.lat);
  const lon = input.map((p) => p.lon);
  const ele = input.map((p) => p.ele);
  const coordinateChanged = new Array(n).fill(false);
  const elevationFilled = new Array(n).fill(false);
  const warnings = new Set([FIX_WARNINGS.REFERENCE_SEGMENTS]);
  const fillElevation = Boolean(settings.fillMissingElevation);
  const threshold = clamp(settings.maxDeviationMeters, 1.0, 500.0);
  const valid = input.map((p) => validCoordinate(p.lat, p.lon));
  const distanceBefore = distanceOfArrays(lat, lon);
  const maxJumpBefore = maxConsecutiveDistance(lat, lon, valid);
  const totalLength = reference.totalLength;
  const D = rawDistancePrefix(input);
  const totalD = D[n - 1] - D[0];
  const scale = totalD > 1.0 ? totalLength / totalD : 0.0;
  const u = new Array(n).fill(0.0);
  for (let i = 0; i < n; i++) u[i] = (D[i] - D[0]) * scale;
  let fixed = 0;
  for (let i = 0; i < n; i++) {
    const vtx = sampleReferenceOnePass(reference, u[i]);
    if (!vtx || !validCoordinate(vtx.lat, vtx.lon)) continue;
    if (valid[i]) {
      const dist = Geo.distanceMeters(input[i].lat, input[i].lon, vtx.lat, vtx.lon);
      if (dist <= threshold + 1e-6) continue;
    }
    lat[i] = vtx.lat;
    lon[i] = vtx.lon;
    coordinateChanged[i] = true;
    fixed++;
    if (fillElevation && ele[i] == null && vtx.ele != null) {
      ele[i] = vtx.ele;
      elevationFilled[i] = true;
    }
  }
  const inserted = buildGapPoints(
    input, u, (value) => sampleReferenceOnePass(reference, value), fillElevation,
    settings.skipGapAfter
  );
  for (const e of inserted) delete e._u;
  const afterDeviation = deviationFromReference(
    reference, lat, lon, inserted, Math.max(300.0, threshold * 4.0)
  );
  if (fixed > Math.floor(n / 2)) warnings.add(FIX_WARNINGS.LARGE_CHANGES);
  return makeResult(
    lat, lon, ele, coordinateChanged, elevationFilled,
    makeStats({
      totalPoints: n + inserted.length,
      fixedCoordinates: fixed,
      missingCoordinates: 0,
      filledElevations: elevationFilled.filter(Boolean).length,
      problemBlocks: fixed > 0 ? 1 : 0,
      unresolvedPoints: 0,
      maxDeviationBefore: 0.0,
      maxDeviationCapped: false,
      maxDeviationAfter: afterDeviation.maximum,
      maxDeviationAfterCapped: afterDeviation.capped,
      maxJumpBefore,
      distanceBefore,
      distanceAfter: distanceWithInserted(lat, lon, inserted),
      speedLimit: speedLimitStats,
      insertedPoints: inserted.length
    }),
    warnings,
    inserted
  );
}

// ---------------------------------------------------------------------------
// TrackFixer
// ---------------------------------------------------------------------------

class TrackFixer {
  constructor(reference, settings) {
    this.reference = reference;
    this.settings = settings;
  }

  fix(sourceInput) {
    const input = sourceInput.map(normalizePoint);
    const n = input.length;
    if (n === 0) {
      return makeResult([], [], [], [], [], emptyStats(), new Set([FIX_WARNINGS.NOTHING_TO_FIX]));
    }
    const cycling = isCycling(this.settings.activityType, input);
    const speedLimitStats = finite(this.settings.speedLimitMetersPerSecond) &&
      this.settings.speedLimitMetersPerSecond > 0
      ? this.settings.speedLimitMetersPerSecond
      : SpeedLimit.maxMetersPerSecond(input, this.settings.activityType);
    if (this.settings.followReference) {
      return followByReference(input, this.reference, this.settings, cycling, speedLimitStats);
    }
    const singlePath = this.reference.paths.length === 1;
    if (!singlePath) return repairMultiPath(input, this.reference, this.settings, speedLimitStats);
    return repairSinglePath(
      input, this.reference, this.reference.paths[0], this.settings, cycling, speedLimitStats
    );
  }
}

/**
 * Public entry point.  The no-GPS case is reconstructed from the reference by
 * distance (the same one-pass mapping as follow-reference mode).
 */
export function fixTrack(input, reference, settings = {}) {
  const resolved = {
    maxDeviationMeters: finite(settings.maxDeviationMeters)
      ? settings.maxDeviationMeters
      : DEFAULT_SETTINGS.maxDeviationMeters,
    fillMissingElevation: settings.fillMissingElevation === undefined
      ? DEFAULT_SETTINGS.fillMissingElevation
      : Boolean(settings.fillMissingElevation),
    followReference: settings.followReference === undefined
      ? DEFAULT_SETTINGS.followReference
      : Boolean(settings.followReference),
    detectPauses: settings.detectPauses === undefined
      ? DEFAULT_SETTINGS.detectPauses
      : Boolean(settings.detectPauses),
    maxSpeedMetersPerSecond: finite(settings.maxSpeedMetersPerSecond)
      ? settings.maxSpeedMetersPerSecond
      : DEFAULT_SETTINGS.maxSpeedMetersPerSecond,
    activityType: typeof settings.activityType === 'string' ? settings.activityType : null,
    speedLimitMetersPerSecond: finite(settings.speedLimitMetersPerSecond) &&
      settings.speedLimitMetersPerSecond > 0.0
      ? settings.speedLimitMetersPerSecond
      : null,
    skipGapAfter: settings.skipGapAfter instanceof Set ? settings.skipGapAfter : null
  };
  return new TrackFixer(reference, resolved).fix(input || []);
}
