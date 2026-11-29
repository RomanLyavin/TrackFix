// Small shared formatter for the text shown under a coordinate preview.
// The numbers are identical to the Android app: elapsed time and distance.

import { Geo } from './core/geo.js';

export function formatDistance(meters) {
  const value = Number(meters);
  if (!Number.isFinite(value)) return '\u2014';
  return Geo.formatDistance(value);
}

export function formatDuration(seconds) {
  return Geo.formatDuration(seconds);
}

export function previewInfoText(points) {
  const items = Array.isArray(points) ? points : [];
  if (!items.length) return '';

  const times = items
    .map((point) => point && point.timeMs)
    .filter((time) => typeof time === 'number' && Number.isFinite(time));
  let durationSeconds = null;
  if (times.length) {
    const first = times[0];
    const last = times[times.length - 1];
    if (last >= first) durationSeconds = Math.floor((last - first) / 1000);
  }

  let distanceMeters = 0;
  for (let index = 1; index < items.length; index++) {
    const previous = items[index - 1];
    const current = items[index];
    if (!previous || !current) continue;
    if (!Geo.isValidCoordinate(previous.lat ?? null, previous.lon ?? null) ||
        !Geo.isValidCoordinate(current.lat ?? null, current.lon ?? null)) continue;
    distanceMeters += Geo.distanceMeters(previous.lat, previous.lon, current.lat, current.lon);
  }

  const parts = [];
  if (durationSeconds != null) parts.push(formatDuration(durationSeconds));
  parts.push(formatDistance(distanceMeters));
  return parts.join(' \u00b7 ');
}
