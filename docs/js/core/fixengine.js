// Port of app/src/main/java/com/trackfix/app/core/FixEngine.kt.
// Browser ES module, no build step and no npm dependencies.

import { Geo } from './geo.js';
import {
  GpxException, applyFixes, parseGpx, referencePaths, removeDistanceExtensions, serializeGpx
} from './gpx.js';
import { parseFit, fitToGpx } from './fit.js';
import { pauseMask, pauseSeconds } from './pause.js';
import { analyze } from './quality.js';
import { ReferencePath } from './reference.js';
import { SpeedLimit } from './speed-limit.js';
import { fixTrack } from './trackfixer.js';

const MAX_FILE_BYTES = 30 * 1024 * 1024;

function toBytes(value) {
  if (typeof value === 'string') return new TextEncoder().encode(value);
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (Array.isArray(value)) return Uint8Array.from(value);
  throw new GpxException('unsupported input data');
}

function decodeUtf8(bytes) {
  return new TextDecoder('utf-8').decode(bytes);
}

/**
 * Kotlin FitCodec.looksLikeFit: header size in 12..fileSize and ".FIT" at 8.
 */
function looksLikeFit(bytes) {
  if (bytes.length < 12) return false;
  const headerSize = bytes[0];
  if (headerSize < 12 || headerSize > bytes.length) return false;
  return bytes[8] === 0x2e && bytes[9] === 0x46 &&
    bytes[10] === 0x49 && bytes[11] === 0x54;
}

function sourceNameOf(name) {
  return typeof name === 'string' ? name : '';
}

function hasExtension(name, extension) {
  return typeof name === 'string' && new RegExp(`\\.${extension}\\s*$`, 'i').test(name);
}

/**
 * Both GPX and FIT are accepted in either slot. FIT is converted to an
 * in-memory GPX document first, so the rest of the pipeline stays the same.
 */
export function parseTrack(bytes, name, { reference = false } = {}) {
  const data = toBytes(bytes);
  if (data.length === 0) throw new GpxException('empty file');
  if (data.length > MAX_FILE_BYTES) throw new GpxException('file too large');

  const sourceName = sourceNameOf(name);
  if (looksLikeFit(data) || hasExtension(sourceName, 'fit')) {
    const fit = parseFit(data);
    return fitToGpx(fit, { sourceName, reference });
  }
  return parseGpx(decodeUtf8(data), { reference, sourceName });
}

export function inspectOriginal(bytes, name) {
  const file = parseTrack(bytes, name, { reference: false });
  const points = (file && file.points) || [];
  const times = points
    .map((point) => point.timeMs)
    .filter((time) => typeof time === 'number' && Number.isFinite(time));

  let durationSeconds = null;
  if (times.length > 0) {
    const first = times[0];
    const last = times[times.length - 1];
    if (last >= first) durationSeconds = Math.floor((last - first) / 1000.0);
  }

  let distanceMeters = 0.0;
  for (let index = 1; index < points.length; index++) {
    const previous = points[index - 1];
    const current = points[index];
    if (!Geo.isValidCoordinate(previous.lat ?? null, previous.lon ?? null) ||
        !Geo.isValidCoordinate(current.lat ?? null, current.lon ?? null)) continue;
    distanceMeters += Geo.distanceMeters(previous.lat, previous.lon, current.lat, current.lon);
  }

  return {
    points: points.length,
    durationSeconds,
    distanceMeters
  };
}

function suggestedName(originalName, suffix) {
  const clean = sourceNameOf(originalName).split(/[/\\]/).pop() || '';
  const dot = clean.lastIndexOf('.');
  const base = dot >= 0 ? clean.slice(0, dot) : clean;
  return `${base || 'track'}${suffix}.gpx`;
}

// The watch keeps accumulating distance while paused, so the first point after
// a pause would jump forward along the route and the track would cut the
// corner. Subtract every pause run from the cumulative distance of the
// following points. Only the calculation copy is changed; the output document
// keeps its original values.
function continuousSourceDistance(points, pause) {
  const result = [];
  let offset = 0;
  let lastDistance = null;
  let pendingPause = false;
  const push = (point, distance) => {
    const next = { ...point, index: result.length };
    if (distance != null) next.distance = distance;
    result.push(next);
  };
  for (let index = 0; index < points.length; index++) {
    const point = points[index];
    if (pause[index]) {
      pendingPause = true;
      continue;
    }
    const distance = point.distance;
    if (distance == null || !Number.isFinite(distance)) {
      pendingPause = false;
      push(point, null);
      continue;
    }
    if (pendingPause) {
      if (lastDistance != null) offset += Math.max(0, distance - lastDistance);
      pendingPause = false;
    }
    lastDistance = distance;
    push(point, offset > 0 ? distance - offset : distance);
  }
  return result;
}

export function process(originalBytes, originalName, referenceBytes, referenceName, settings) {
  const original = parseTrack(originalBytes, originalName, { reference: false });
  const referenceFile = parseTrack(referenceBytes, referenceName, { reference: true });
  if (!original.points || original.points.length < 2) {
    throw new GpxException('original track is too short');
  }

  const paths = referencePaths(referenceFile);
  let reference;
  try {
    reference = new ReferencePath(paths);
  } catch (error) {
    throw new GpxException('reference has fewer than two valid points');
  }

  // Snapshot the source: applyFixes() mutates the very point objects that a
  // bare reference would share, and the "before" report must describe the
  // recording, not the repaired result.
  const sourcePoints = original.points.map((point) => ({ ...point }));
  const sourceSegments = segmentIndicesOf(sourcePoints);
  // The workout average is taken from the original recording and is shared
  // by the repair guard and both quality reports. Recomputing it on the
  // repaired track would lower the limit as GPS gaps are restored to
  // "missing", and the same track would be judged by two rules.
  const speedLimit = SpeedLimit.maxMetersPerSecond(sourcePoints, original.type, sourceSegments);
  const pause = settings && settings.detectPauses ? pauseMask(sourcePoints) : [];
  let pausePointsExcluded = 0;
  let pauseSecondsExcluded = 0;
  if (pause.length) {
    pauseSecondsExcluded = pauseSeconds(sourcePoints, pause);
    for (let index = 0; index < sourcePoints.length; index++) {
      if (pause[index]) pausePointsExcluded++;
    }
    if (pausePointsExcluded > 0) original.points = continuousSourceDistance(sourcePoints, pause);
  }

  const result = fixTrack(original.points, reference, {
    ...(settings || {}),
    activityType: original.type ?? null,
    speedLimitMetersPerSecond: speedLimit
  });
  // applyFixes changes only lat/lon/ele. Point count, order, time, sensors,
  // <type> and every other part of the source document remain untouched.
  applyFixes(original, result);
  const coordinatesChanged = Array.from(result.coordinateChanged || []).some(Boolean);
  if (coordinatesChanged) removeDistanceExtensions(original);
  const outputText = serializeGpx(original);

  const qualityBefore = analyze(sourcePoints, sourceSegments, original.type, speedLimit);
  const afterFile = parseGpx(outputText, { reference: false });
  const qualityAfter = analyze(
    afterFile.points,
    segmentIndicesOf(afterFile.points),
    afterFile.type ?? original.type,
    speedLimit
  );

  // Summary of the corrections: the elapsed time span of the points whose
  // coordinates or elevations changed, and the distance the output route
  // gained over the source.
  let firstTouched = -1;
  let lastTouched = -1;
  for (let i = 0; i < (result.coordinateChanged || []).length; i++) {
    if (result.coordinateChanged[i] ||
        (result.elevationFilled && result.elevationFilled[i])) {
      if (firstTouched < 0) firstTouched = i;
      lastTouched = i;
    }
  }
  let correctionDurationSeconds = 0.0;
  if (firstTouched >= 0 && lastTouched >= firstTouched) {
    // sourcePoints keeps the original indices; original.points may already
    // contain the intermediate points inserted by the repair.
    const startTime = sourcePoints[firstTouched]?.timeMs ?? null;
    const endTime = sourcePoints[lastTouched]?.timeMs ?? null;
    if (startTime !== null && endTime !== null && endTime > startTime) {
      correctionDurationSeconds = (endTime - startTime) / 1000.0;
    }
  }
  const correctionDistanceMeters = Math.max(
    0.0,
    (result.stats?.distanceAfter ?? 0) - (result.stats?.distanceBefore ?? 0)
  );

  return {
    outputText,
    suggestedName: suggestedName(originalName, '_fixed'),
    stats: { ...result.stats, pausePointsExcluded, pauseSecondsExcluded },
    warnings: result.warnings,
    referenceLengthMeters: reference.totalLength,
    correctionDurationSeconds,
    correctionDistanceMeters,
    qualityBefore,
    qualityAfter
  };
}

function segmentIndicesOf(points) {
  return points.map((point) => (point.segmentIndex == null ? 0 : point.segmentIndex));
}
