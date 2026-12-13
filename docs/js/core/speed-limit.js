// Port of app/src/main/java/com/trackfix/app/core/SpeedLimit.kt.
// Browser ES module, no dependencies except the sibling geo.js module.

import { Geo } from './geo.js';

function finite(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function secondsBetween(firstMs, secondMs) {
  if (!finite(firstMs) || !finite(secondMs)) return null;
  return (secondMs - firstMs) / 1000.0;
}

function validCoordinate(lat, lon) {
  return Geo.isValidCoordinate(lat ?? null, lon ?? null);
}

function intervalSpeed(points, index) {
  const previous = points[index - 1];
  const current = points[index];
  if (!previous || !current) return null;
  if (!validCoordinate(previous.lat, previous.lon) ||
      !validCoordinate(current.lat, current.lon)) return null;
  const seconds = secondsBetween(previous.timeMs, current.timeMs);
  if (seconds === null || seconds <= 0.0) return null;
  const meters = Geo.distanceMeters(previous.lat, previous.lon, current.lat, current.lon);
  return { meters, seconds };
}

/**
 * Plausible speed limit for one workout.
 *
 * A repaired point must not create an interval much faster than the average
 * speed of the whole activity. The factor is 3 for running and walking and 5
 * for cycling. The FIT or GPX activity type is used when it is available;
 * otherwise a fast median speed is treated as cycling.
 */
export const SpeedLimit = {
  RUNNING_FACTOR: 3.0,
  CYCLING_FACTOR: 5.0,
  MIN_AVERAGE_METERS_PER_SECOND: 2.0,
  MAX_PLAUSIBLE_INTERVAL_SPEED: 45.0,
  MAX_LIMIT_METERS_PER_SECOND: 45.0,
  MIN_MOVING_STEP_METERS: 0.5,

  factor(activityType, medianMetersPerSecond) {
    const type = String(activityType ?? '').toLowerCase();
    if (type.includes('bik') || type.includes('cycl') || type.includes('ride')) {
      return this.CYCLING_FACTOR;
    }
    if (type.includes('run') || type.includes('walk')) return this.RUNNING_FACTOR;
    // An unknown GPX type is usually a run. The median keeps one absurd jump
    // from making a run look like a bike ride.
    return medianMetersPerSecond * 3.6 >= 15.0 ? this.CYCLING_FACTOR : this.RUNNING_FACTOR;
  },

  /**
   * Average speed over the intervals that have real movement. Long pauses and
   * stationary samples do not drag the limit down to zero, and single absurd
   * jumps are ignored so one broken point cannot raise the limit.
   */
  averageMetersPerSecond(points, segmentIndices = null) {
    let distance = 0.0;
    let seconds = 0.0;
    for (let index = 1; index < points.length; index++) {
      if (segmentIndices &&
          segmentIndices[index] !== segmentIndices[index - 1]) continue;
      const interval = intervalSpeed(points, index);
      if (interval === null) continue;
      if (interval.meters < this.MIN_MOVING_STEP_METERS) continue;
      if (interval.meters / interval.seconds > this.MAX_PLAUSIBLE_INTERVAL_SPEED) continue;
      distance += interval.meters;
      seconds += interval.seconds;
    }
    return seconds > 0.0 ? distance / seconds : 0.0;
  },

  medianMetersPerSecond(points, segmentIndices = null) {
    const speeds = [];
    for (let index = 1; index < points.length; index++) {
      if (segmentIndices &&
          segmentIndices[index] !== segmentIndices[index - 1]) continue;
      const interval = intervalSpeed(points, index);
      if (interval === null) continue;
      if (interval.meters < this.MIN_MOVING_STEP_METERS) continue;
      const speed = interval.meters / interval.seconds;
      if (speed <= this.MAX_PLAUSIBLE_INTERVAL_SPEED) speeds.push(speed);
    }
    return Geo.median(speeds) ?? 0.0;
  },

  maxMetersPerSecond(points, activityType, segmentIndices = null) {
    const average = this.averageMetersPerSecond(points, segmentIndices);
    const median = this.medianMetersPerSecond(points, segmentIndices);
    const limit = Math.max(average, this.MIN_AVERAGE_METERS_PER_SECOND) *
      this.factor(activityType, median);
    return Math.min(limit, this.MAX_LIMIT_METERS_PER_SECOND);
  }
};
