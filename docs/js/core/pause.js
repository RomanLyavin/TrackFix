// Port of app/src/main/java/com/trackfix/app/core/PauseFilter.kt.
//
// A point is treated as a pause only when the file actually contains cadence
// data and the cadence at that point is unusable: missing, the FIT "invalid"
// sentinel (255) or zero. Watches stop updating cadence while paused and often
// keep writing a stale speed value, so speed is not required to be invalid.
// Callers drop the pause points, so every interval that touches a pause point
// is excluded from the calculations as well.

export const INVALID_CADENCE = 255;

function isBadCadence(cadence) {
  return cadence == null || !Number.isFinite(cadence) ||
    cadence === INVALID_CADENCE || cadence <= 0;
}

function isGoodCadence(cadence) {
  return cadence != null && Number.isFinite(cadence) &&
    cadence !== INVALID_CADENCE && cadence > 0;
}

export function hasCadence(points) {
  return (points || []).some((point) => {
    const cadence = point && point.cadence;
    return cadence != null && Number.isFinite(cadence) &&
      cadence !== INVALID_CADENCE && cadence > 0;
  });
}

export function isPause(point) {
  return Boolean(point) && isBadCadence(point.cadence);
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
  // Only runs between the first and the last valid cadence reading are
  // pauses. A missing sensor at the very start or end of a recording must
  // not cut the track.
  const first = list.findIndex((point) => isGoodCadence(point && point.cadence));
  let last = -1;
  for (let index = list.length - 1; index >= 0; index--) {
    if (isGoodCadence(list[index] && list[index].cadence)) { last = index; break; }
  }
  if (first < 0 || last <= first) return mask;
  for (let index = first; index <= last; index++) {
    mask[index] = isPause(list[index]);
  }
  return mask;
}

/**
 * Seconds of intervals that touch a pause point. They are removed from the
 * elapsed time so the summary can show the moving time.
 */
export function pauseSeconds(points, mask) {
  const list = points || [];
  let seconds = 0;
  for (let index = 1; index < list.length; index++) {
    if (!mask[index - 1] && !mask[index]) continue;
    const first = list[index - 1] && list[index - 1].timeMs;
    const second = list[index] && list[index].timeMs;
    if (!Number.isFinite(first) || !Number.isFinite(second)) continue;
    const delta = (second - first) / 1000;
    if (delta > 0) seconds += delta;
  }
  return Math.round(seconds);
}
