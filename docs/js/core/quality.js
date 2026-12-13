// Port of app/src/main/java/com/trackfix/app/core/TrackQuality.kt.
// Browser ES module, no dependencies except the sibling geo.js and
// speed-limit.js modules.

import { Geo } from './geo.js';
import { SpeedLimit } from './speed-limit.js';

const GAP_MIN_SECONDS = 30.0;
const PAUSE_MAX_SPEED_METERS_PER_SECOND = 0.5;

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function secondsBetween(firstMs, secondMs) {
  if (!finite(firstMs) || !finite(secondMs)) return null;
  return (secondMs - firstMs) / 1000.0;
}

function segment(runs = 0, meters = 0.0, seconds = 0) {
  return { runs, meters, seconds, isClean: runs === 0 };
}

function emptyReport() {
  const report = {
    gaps: segment(),
    spikes: segment(),
    pauses: segment(),
    noGps: segment(),
    maxSpeedRatio: 1.0
  };
  decorate(report);
  return report;
}

function decorate(report) {
  Object.defineProperties(report, {
    totalRuns: {
      enumerable: true,
      get() {
        return this.gaps.runs + this.spikes.runs + this.pauses.runs + this.noGps.runs;
      }
    },
    totalMeters: {
      enumerable: true,
      get() {
        return this.gaps.meters + this.spikes.meters + this.pauses.meters + this.noGps.meters;
      }
    },
    totalSeconds: {
      enumerable: true,
      get() {
        return this.gaps.seconds + this.spikes.seconds + this.pauses.seconds + this.noGps.seconds;
      }
    },
    isClean: {
      enumerable: true,
      get() {
        return this.totalRuns === 0;
      }
    }
  });
  return report;
}

/**
 * Finds the stretches a runner would call broken: a long recording gap, a
 * coordinate spike, a pause, or missing GPS. Categories are exclusive and
 * every interval is classified once, in this order: no GPS, speed spike,
 * pause, recording gap.
 */
export function analyze(points, segmentIndices = null, activityType = null, speedLimitMetersPerSecond = null) {
  if (!points || points.length < 2) return emptyReport();
  if (segmentIndices && segmentIndices.length !== points.length) {
    throw new Error('segmentIndices must match points');
  }

  const speedLimit = finite(speedLimitMetersPerSecond) && speedLimitMetersPerSecond > 0.0
    ? speedLimitMetersPerSecond
    : SpeedLimit.maxMetersPerSecond(points, activityType, segmentIndices);

  let gapRuns = 0;
  let gapMeters = 0.0;
  let gapSeconds = 0;
  let spikeRuns = 0;
  let spikeMeters = 0.0;
  let spikeSeconds = 0;
  let pauseRuns = 0;
  let pauseMeters = 0.0;
  let pauseSeconds = 0;
  let noGpsRuns = 0;
  let noGpsMeters = 0.0;
  let noGpsSeconds = 0;

  let previousCategory = null;
  for (let index = 1; index < points.length; index++) {
    if (segmentIndices &&
        segmentIndices[index] !== segmentIndices[index - 1]) {
      previousCategory = null;
      continue;
    }
    const previous = points[index - 1];
    const current = points[index];
    const seconds = secondsBetween(previous.timeMs, current.timeMs);
    const hasCoordinates = Geo.isValidCoordinate(previous.lat ?? null, previous.lon ?? null) &&
      Geo.isValidCoordinate(current.lat ?? null, current.lon ?? null);
    const distance = hasCoordinates
      ? Geo.distanceMeters(previous.lat, previous.lon, current.lat, current.lon)
      : null;
    const speed = distance !== null && seconds !== null && seconds > 0.0
      ? distance / seconds
      : null;

    let category = null;
    if (!hasCoordinates) {
      category = 'NO_GPS';
    } else if (seconds === null || seconds <= 0.0) {
      category = null;
    } else if (speed !== null && speed > speedLimit) {
      category = 'SPIKE';
    } else if (seconds >= GAP_MIN_SECONDS &&
        speed !== null &&
        speed <= PAUSE_MAX_SPEED_METERS_PER_SECOND) {
      category = 'PAUSE';
    } else if (seconds > GAP_MIN_SECONDS) {
      category = 'GAP';
    }
    if (category === null) {
      previousCategory = null;
      continue;
    }

    const newRun = category !== previousCategory;
    const meters = distance ?? 0.0;
    const duration = seconds === null ? 0 : Math.max(0, Math.round(seconds));
    if (category === 'GAP') {
      if (newRun) gapRuns++;
      gapMeters += meters;
      gapSeconds += duration;
    } else if (category === 'SPIKE') {
      if (newRun) spikeRuns++;
      spikeMeters += meters;
      spikeSeconds += duration;
    } else if (category === 'PAUSE') {
      if (newRun) pauseRuns++;
      pauseMeters += meters;
      pauseSeconds += duration;
    } else {
      if (newRun) noGpsRuns++;
      noGpsMeters += meters;
      noGpsSeconds += duration;
    }
    previousCategory = category;
  }

  const report = {
    gaps: segment(gapRuns, gapMeters, gapSeconds),
    spikes: segment(spikeRuns, spikeMeters, spikeSeconds),
    pauses: segment(pauseRuns, pauseMeters, pauseSeconds),
    noGps: segment(noGpsRuns, noGpsMeters, noGpsSeconds)
  };
  report.maxSpeedRatio = computeMaxSpeedRatio(points, segmentIndices);
  decorate(report);
  return report;
}

/**
 * Maximum over all intervals with real movement of intervalSpeed / averageSpeed.
 * Intervals without coordinates, zero time or absurd single jumps are skipped,
 * matching the intervals used for the average.
 */
function computeMaxSpeedRatio(points, segmentIndices) {
  const average = SpeedLimit.averageMetersPerSecond(points, segmentIndices);
  if (average <= 0.0) return 1.0;
  let maximum = 0.0;
  for (let index = 1; index < points.length; index++) {
    if (segmentIndices &&
        segmentIndices[index] !== segmentIndices[index - 1]) continue;
    const previous = points[index - 1];
    const current = points[index];
    if (!Geo.isValidCoordinate(previous.lat ?? null, previous.lon ?? null) ||
        !Geo.isValidCoordinate(current.lat ?? null, current.lon ?? null)) continue;
    const seconds = secondsBetween(previous.timeMs, current.timeMs);
    if (seconds === null || seconds <= 0.0) continue;
    const distance = Geo.distanceMeters(previous.lat, previous.lon, current.lat, current.lon);
    if (distance < SpeedLimit.MIN_MOVING_STEP_METERS) continue;
    const speed = distance / seconds;
    if (speed > SpeedLimit.MAX_PLAUSIBLE_INTERVAL_SPEED) continue;
    const ratio = speed / average;
    if (ratio > maximum) maximum = ratio;
  }
  return maximum > 0.0 ? maximum : 1.0;
}
