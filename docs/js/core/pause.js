// Port of app/src/main/java/com/trackfix/app/core/PauseFilter.kt.
//
// A point is treated as a pause only when the file actually contains cadence
// data and both the speed and the cadence at that point are unusable: missing,
// the FIT "invalid" sentinels (65535 for speed, 255 for cadence) or zero.
// Callers drop the pause points, so every interval that touches a pause point
// is excluded from the calculations as well.

export const INVALID_CADENCE = 255;
export const INVALID_SPEED_METERS_PER_SECOND = 65.0;

function isBadCadence(cadence) {
  return cadence == null || !Number.isFinite(cadence) ||
    cadence === INVALID_CADENCE || cadence <= 0;
}

function isBadSpeed(speed) {
  return speed == null || !Number.isFinite(speed) || speed <= 0 ||
    speed >= INVALID_SPEED_METERS_PER_SECOND;
}

export function hasCadence(points) {
  return (points || []).some((point) => {
    const cadence = point && point.cadence;
    return cadence != null && Number.isFinite(cadence) &&
      cadence !== INVALID_CADENCE && cadence > 0;
  });
}

export function isPause(point) {
  if (!point) return false;
  return isBadCadence(point.cadence) && isBadSpeed(point.speed);
}

/**
 * Points to drop. The whole mask stays false when the file has no cadence data
 * at all, because then there is nothing to distinguish a pause from a missing
 * sensor.
 */
export function pauseMask(points) {
  const list = points || [];
  const mask = new Array(list.length).fill(false);
  if (!hasCadence(list)) return mask;
  for (let index = 0; index < list.length; index++) {
    mask[index] = isPause(list[index]);
  }
  return mask;
}
