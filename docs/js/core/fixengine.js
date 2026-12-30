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
import { fixTrack } from './trackfixer.js?v=1.10.4';
import { snapTrackToRoads } from './road-snap.js?v=1.10.4-preview1';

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
  let calculationPoints = sourcePoints;
  let skipGapAfter = null;
  if (pause.length) {
    pauseSecondsExcluded = pauseSeconds(sourcePoints, pause);
    for (let index = 0; index < sourcePoints.length; index++) {
      if (pause[index]) pausePointsExcluded++;
    }
    if (pausePointsExcluded > 0) {
      original.points = continuousSourceDistance(sourcePoints, pause);
      calculationPoints = original.points;
      // A gap left by removing pause points must not be filled with invented
      // intermediate points: that would put the removed pause time back into
      // the output as new points and mark the whole track as corrected.
      skipGapAfter = new Set();
      let previousOriginalIndex = -1;
      let keptIndex = 0;
      for (let index = 0; index < sourcePoints.length; index++) {
        if (pause[index]) continue;
        if (previousOriginalIndex >= 0 && index - previousOriginalIndex > 1) {
          skipGapAfter.add(keptIndex - 1);
        }
        previousOriginalIndex = index;
        keptIndex++;
      }
    }
  }

  const calculationHadCoordinates = calculationPoints.map((point) =>
    Geo.isValidCoordinate(point.lat ?? null, point.lon ?? null)
  );
  const result = fixTrack(original.points, reference, {
    ...(settings || {}),
    activityType: original.type ?? null,
    speedLimitMetersPerSecond: speedLimit,
    skipGapAfter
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

  // Summary of the corrections: sum of the elapsed durations and the output
  // path lengths over contiguous blocks of source points that had coordinates
  // or elevations corrected (points without GPS whose coordinates were merely
  // restored are not counted as a corrected segment).
  let correctionDurationSeconds = 0.0;
  let correctionDistanceMeters = 0.0;
  const resultLength = (result.coordinateChanged || []).length;
  const touched = new Array(resultLength).fill(false);
  for (let i = 0; i < resultLength; i++) {
    const changed = result.coordinateChanged[i] ||
      (result.elevationFilled && result.elevationFilled[i]);
    if (!changed) continue;
    if (!calculationHadCoordinates[i]) continue;
    touched[i] = true;
  }
  let index = 0;
  while (index < resultLength) {
    if (!touched[index]) { index++; continue; }
    let end = index;
    while (end + 1 < resultLength && touched[end + 1]) end++;
    const startTime = calculationPoints[index]?.timeMs ?? null;
    const endTime = calculationPoints[end]?.timeMs ?? null;
    if (startTime !== null && endTime !== null && endTime > startTime) {
      correctionDurationSeconds += (endTime - startTime) / 1000.0;
    }
    for (let k = index + 1; k <= end; k++) {
      if (Geo.isValidCoordinate(result.lat[k - 1] ?? null, result.lon[k - 1] ?? null) &&
          Geo.isValidCoordinate(result.lat[k] ?? null, result.lon[k] ?? null)) {
        correctionDistanceMeters += Geo.distanceMeters(
          result.lat[k - 1], result.lon[k - 1], result.lat[k], result.lon[k]
        );
      }
    }
    index = end + 1;
  }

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

function correctionSummary(result, calculationPoints, calculationHadCoordinates) {
  let correctionDurationSeconds = 0.0;
  let correctionDistanceMeters = 0.0;
  const resultLength = (result.coordinateChanged || []).length;
  const touched = new Array(resultLength).fill(false);
  for (let i = 0; i < resultLength; i++) {
    const changed = result.coordinateChanged[i] || (result.elevationFilled && result.elevationFilled[i]);
    if (!changed) continue;
    if (!calculationHadCoordinates[i]) continue;
    touched[i] = true;
  }
  let index = 0;
  while (index < resultLength) {
    if (!touched[index]) { index++; continue; }
    let end = index;
    while (end + 1 < resultLength && touched[end + 1]) end++;
    const startTime = calculationPoints[index]?.timeMs ?? null;
    const endTime = calculationPoints[end]?.timeMs ?? null;
    if (startTime !== null && endTime !== null && endTime > startTime) {
      correctionDurationSeconds += (endTime - startTime) / 1000.0;
    }
    for (let k = index + 1; k <= end; k++) {
      if (Geo.isValidCoordinate(result.lat[k - 1] ?? null, result.lon[k - 1] ?? null) &&
          Geo.isValidCoordinate(result.lat[k] ?? null, result.lon[k] ?? null)) {
        correctionDistanceMeters += Geo.distanceMeters(
          result.lat[k - 1], result.lon[k - 1], result.lat[k], result.lon[k]
        );
      }
    }
    index = end + 1;
  }
  return { correctionDurationSeconds, correctionDistanceMeters };
}

/**
 * Snap original track to OSM roads/trails and return a GPX result.
 * This can work without a reference file.
 */
export async function processRoadSnap(originalBytes, originalName, settings = {}, options = {}) {
  const original = parseTrack(originalBytes, originalName, { reference: false });
  if (!original.points || original.points.length < 2) {
    throw new GpxException('original track is too short');
  }

  const sourcePoints = original.points.map((point) => ({ ...point }));
  const sourceSegments = segmentIndicesOf(sourcePoints);
  const speedLimit = SpeedLimit.maxMetersPerSecond(sourcePoints, original.type, sourceSegments);
  const pause = settings && settings.detectPauses ? pauseMask(sourcePoints) : [];
  let pausePointsExcluded = 0;
  let pauseSecondsExcluded = 0;
  let calculationPoints = sourcePoints;
  let skipGapAfter = null;
  if (pause.length) {
    pauseSecondsExcluded = pauseSeconds(sourcePoints, pause);
    for (let i = 0; i < sourcePoints.length; i++) {
      if (pause[i]) pausePointsExcluded++;
    }
    if (pausePointsExcluded > 0) {
      original.points = continuousSourceDistance(sourcePoints, pause);
      calculationPoints = original.points;
      skipGapAfter = new Set();
      let previousOriginalIndex = -1;
      let keptIndex = 0;
      for (let i = 0; i < sourcePoints.length; i++) {
        if (pause[i]) continue;
        if (previousOriginalIndex >= 0 && i - previousOriginalIndex > 1) {
          skipGapAfter.add(keptIndex - 1);
        }
        previousOriginalIndex = i;
        keptIndex++;
      }
    }
  }

  const calculationHadCoordinates = calculationPoints.map((point) =>
    Geo.isValidCoordinate(point.lat ?? null, point.lon ?? null)
  );

  const snap = await snapTrackToRoads(calculationPoints, {
    profile: settings.roadSnapProfile || 'auto',
    activityType: original.type ?? null,
    maxDeviationMeters: settings.roadSnapMaxDeviationMeters ?? 10,
    replaceAll: settings.roadSnapReplaceAll === true,
    fillMissingElevation: settings.fillMissingElevation === true,
    maxSpeedMetersPerSecond: settings.maxSpeedMetersPerSecond ?? 60,
    speedLimitMetersPerSecond: speedLimit,
    skipGapAfter,
    signal: options.signal || null,
    onProgress: options.onProgress || null,
    serviceUrl: options.serviceUrl || undefined,
    proxyUrl: options.roadSnapProxyUrl || options.proxyUrl || undefined,
    headers: options.headers || undefined,
    fetchImpl: options.fetchImpl || undefined
  });

  const result = snap.result;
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

  const { correctionDurationSeconds, correctionDistanceMeters } =
    correctionSummary(result, calculationPoints, calculationHadCoordinates);

  return {
    outputText,
    suggestedName: suggestedName(originalName, '_fixed'),
    stats: { ...result.stats, pausePointsExcluded, pauseSecondsExcluded },
    warnings: result.warnings || [],
    referenceLengthMeters: snap.roadReference ? snap.roadReference.totalLength : 0,
    roadPaths: snap.roadReference
      ? snap.roadReference.paths.map((path) =>
          path.vertices.map((vertex) => ({ lat: vertex.lat, lon: vertex.lon }))
        )
      : [],
    correctionDurationSeconds,
    correctionDistanceMeters,
    qualityBefore,
    qualityAfter,
    snap: snap.snap || null,
    roadSnapProfile: snap.profile || null,
    roadSnapService: snap.service || null
  };
}

function segmentIndicesOf(points) {
  return points.map((point) => (point.segmentIndex == null ? 0 : point.segmentIndex));
}
