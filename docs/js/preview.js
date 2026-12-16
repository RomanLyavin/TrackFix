// Pure, dependency-free helpers for drawing a track as a line of coordinates.
// The preview is intentionally not a map: only point geometry is shown.

const DEFAULT_MAX_POINTS = 3000;
const DEFAULT_PADDING = 12;
export const PREVIEW_MIN_ZOOM = 1;
export const PREVIEW_MAX_ZOOM = 8;

function numberOrNull(value) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function isValidPreviewPoint(point) {
  if (!point) return false;
  const lat = numberOrNull(point.lat);
  const lon = numberOrNull(point.lon);
  return lat != null && lon != null &&
    lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

function segmentOf(point) {
  const value = numberOrNull(point && point.segmentIndex);
  return value == null ? 0 : value;
}

function isHighlighted(highlight, index) {
  if (!highlight) return false;
  if (typeof highlight === 'function') return Boolean(highlight(index));
  if (highlight instanceof Set) return highlight.has(index);
  if (Array.isArray(highlight)) return Boolean(highlight[index]);
  return false;
}

function projectedLon(lon, midLat) {
  return lon * Math.cos((midLat * Math.PI) / 180);
}

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * Clamp a preview viewport to the available canvas and keep panning inside the
 * zoomed frame. At zoom 1 the track is always centered.
 */
export function normalizePreviewView(view, width, height) {
  const w = Math.max(0, numberOrNull(width) || 0);
  const h = Math.max(0, numberOrNull(height) || 0);
  const rawZoom = numberOrNull(view && view.zoom);
  const zoom = clampNumber(rawZoom == null ? PREVIEW_MIN_ZOOM : rawZoom, PREVIEW_MIN_ZOOM, PREVIEW_MAX_ZOOM);
  if (zoom <= PREVIEW_MIN_ZOOM) return { zoom: PREVIEW_MIN_ZOOM, panX: 0, panY: 0 };
  const maxPanX = (w * (zoom - 1)) / 2;
  const maxPanY = (h * (zoom - 1)) / 2;
  const panX = clampNumber(numberOrNull(view && view.panX) || 0, -maxPanX, maxPanX);
  const panY = clampNumber(numberOrNull(view && view.panY) || 0, -maxPanY, maxPanY);
  return { zoom, panX, panY };
}

/**
 * Zoom around a canvas-local anchor (cursor position). Returns a clamped view.
 */
export function zoomPreviewView(view, factor, anchorX, anchorY, width, height) {
  const w = Math.max(1, numberOrNull(width) || 1);
  const h = Math.max(1, numberOrNull(height) || 1);
  const current = normalizePreviewView(view, w, h);
  const multiplier = numberOrNull(factor);
  const nextZoom = clampNumber(
    multiplier == null || multiplier <= 0 ? current.zoom : current.zoom * multiplier,
    PREVIEW_MIN_ZOOM,
    PREVIEW_MAX_ZOOM
  );
  if (nextZoom <= PREVIEW_MIN_ZOOM) return { zoom: PREVIEW_MIN_ZOOM, panX: 0, panY: 0 };
  const ax = numberOrNull(anchorX) ?? w / 2;
  const ay = numberOrNull(anchorY) ?? h / 2;
  const cx = w / 2;
  const cy = h / 2;
  const ratio = nextZoom / current.zoom;
  return normalizePreviewView({
    zoom: nextZoom,
    panX: ax - cx - ratio * (ax - cx - current.panX),
    panY: ay - cy - ratio * (ay - cy - current.panY)
  }, w, h);
}

/** Move an already zoomed preview by screen pixels. */
export function panPreviewView(view, deltaX, deltaY, width, height) {
  const current = normalizePreviewView(view, width, height);
  return normalizePreviewView({
    zoom: current.zoom,
    panX: current.panX + (numberOrNull(deltaX) || 0),
    panY: current.panY + (numberOrNull(deltaY) || 0)
  }, width, height);
}

/**
 * Flatten road geometry paths returned by processRoadSnap into preview points.
 * Every road path gets its own segmentIndex so the canvas never connects
 * unrelated pieces of the road network.
 */
export function roadPreviewPoints(roadPaths) {
  const points = [];
  if (!Array.isArray(roadPaths)) return points;
  roadPaths.forEach((path, pathIndex) => {
    if (!Array.isArray(path)) return;
    for (const vertex of path) {
      if (!isValidPreviewPoint(vertex)) continue;
      points.push({
        lat: Number(vertex.lat),
        lon: Number(vertex.lon),
        segmentIndex: pathIndex
      });
    }
  });
  return points;
}

function computeFrame(layers, options) {
  const width = Math.max(1, numberOrNull(options.width) || 1);
  const height = Math.max(1, numberOrNull(options.height) || 1);
  const padding = Math.max(0, numberOrNull(options.padding) ?? DEFAULT_PADDING);
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let latSum = 0;
  let latCount = 0;

  for (const layer of layers) {
    const points = layer && Array.isArray(layer.points) ? layer.points : [];
    for (let index = 0; index < points.length; index++) {
      const point = points[index];
      if (!isValidPreviewPoint(point)) continue;
      const lat = Number(point.lat);
      const x = projectedLon(Number(point.lon), 0);
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (lat < minY) minY = lat;
      if (lat > maxY) maxY = lat;
      latSum += lat;
      latCount++;
    }
  }

  if (!latCount) return null;

  // Longitudes are scaled once around the middle latitude of the whole view,
  // so every layer in a before/after pair uses exactly the same frame.
  const midLat = latCount ? latSum / latCount : 0;
  const xScale = Math.cos((midLat * Math.PI) / 180);
  minX *= xScale;
  maxX *= xScale;

  const innerWidth = Math.max(1, width - padding * 2);
  const innerHeight = Math.max(1, height - padding * 2);
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const scaleX = spanX > 0 ? innerWidth / spanX : Infinity;
  const scaleY = spanY > 0 ? innerHeight / spanY : Infinity;
  const scale = Math.min(scaleX, scaleY);
  const safeScale = Number.isFinite(scale) ? scale : 1;
  const usedWidth = spanX * safeScale;
  const usedHeight = spanY * safeScale;

  return {
    width,
    height,
    midLat,
    scale: safeScale,
    offsetX: (width - usedWidth) / 2 - minX * safeScale,
    offsetY: (height - usedHeight) / 2 + maxY * safeScale
  };
}

function pickIndices(points, maxPoints, highlight) {
  const valid = [];
  for (let index = 0; index < points.length; index++) {
    if (isValidPreviewPoint(points[index])) valid.push(index);
  }
  if (valid.length <= maxPoints) return valid;

  const highlighted = valid.filter((index) => isHighlighted(highlight, index));
  const keep = new Set();
  if (highlighted.length >= maxPoints) {
    for (let slot = 0; slot < maxPoints; slot++) {
      keep.add(highlighted[Math.round((slot * (highlighted.length - 1)) / Math.max(1, maxPoints - 1))]);
    }
    return Array.from(keep).sort((a, b) => a - b);
  }

  highlighted.forEach((index) => keep.add(index));
  const others = valid.filter((index) => !isHighlighted(highlight, index));
  const remaining = maxPoints - keep.size;
  for (let slot = 0; slot < remaining && others.length; slot++) {
    keep.add(others[Math.round((slot * (others.length - 1)) / Math.max(1, remaining - 1))]);
  }
  return Array.from(keep).sort((a, b) => a - b);
}

/**
 * Project track points into canvas coordinates. Returns separate paths for
 * segmentIndex changes, skips invalid coordinates and keeps highlighted
 * points when a long track has to be downsampled.
 */
export function projectTrack(points, options = {}) {
  const list = Array.isArray(points) ? points : [];
  const maxPoints = Math.max(1, numberOrNull(options.maxPoints) || DEFAULT_MAX_POINTS);
  const highlight = options.highlight || null;
  const frame = options.frame || computeFrame([{ points: list }], options);
  if (!frame) return { paths: [], frame: null, validCount: 0 };

  const indices = pickIndices(list, maxPoints, highlight);
  const paths = [];
  let current = [];
  let currentSegment = null;
  let previousIndex = -2;

  const flush = () => {
    if (current.length) paths.push({ points: current, segmentIndex: currentSegment });
    current = [];
  };

  for (const index of indices) {
    const point = list[index];
    if (!isValidPreviewPoint(point)) continue;
    const segment = segmentOf(point);
    if (current.length && (segment !== currentSegment || index !== previousIndex + 1)) flush();
    current.push({
      x: projectedLon(Number(point.lon), frame.midLat) * frame.scale + frame.offsetX,
      y: frame.offsetY - Number(point.lat) * frame.scale,
      sourceIndex: index,
      changed: isHighlighted(highlight, index)
    });
    currentSegment = segment;
    previousIndex = index;
  }
  flush();

  return { paths, frame, validCount: indices.length };
}

function drawMarkers(ctx, projected, palette, zoom = 1) {
  const paths = projected.paths.filter((path) => path.points.length);
  if (!paths.length) return;
  const start = paths[0].points[0];
  const finish = paths[paths.length - 1].points[paths[paths.length - 1].points.length - 1];

  ctx.setLineDash([]);
  ctx.lineWidth = 2 / zoom;
  ctx.fillStyle = palette.start || '#127a55';
  ctx.beginPath();
  ctx.arc(start.x, start.y, 4 / zoom, 0, Math.PI * 2);
  ctx.fill();

  const size = 7 / zoom;
  ctx.fillStyle = palette.finish || '#b3261e';
  ctx.fillRect(finish.x - size / 2, finish.y - size / 2, size, size);
}

/** Draw one or more projected layers into a 2D canvas context. */
export function renderTrackPreview(ctx, layers, options = {}) {
  if (!ctx || !Array.isArray(layers) || !layers.length) return false;
  const width = Math.max(1, numberOrNull(options.width) || 1);
  const height = Math.max(1, numberOrNull(options.height) || 1);
  const palette = options.palette || {};
  const frame = computeFrame(layers, options);

  ctx.clearRect(0, 0, width, height);
  if (!frame) return false;
  if (palette.surface) {
    ctx.fillStyle = palette.surface;
    ctx.fillRect(0, 0, width, height);
  }
  const view = normalizePreviewView(options.view, width, height);
  const zoom = view.zoom;
  ctx.save();
  if (zoom !== 1 || view.panX !== 0 || view.panY !== 0) {
    ctx.translate(width / 2 + view.panX, height / 2 + view.panY);
    ctx.scale(zoom, zoom);
    ctx.translate(-width / 2, -height / 2);
  }

  for (const layer of layers) {
    if (!layer || !Array.isArray(layer.points)) continue;
    const projected = projectTrack(layer.points, { ...options, frame, highlight: layer.highlight });
    const color = layer.color || palette.after || '#0b6e4f';
    ctx.strokeStyle = color;
    ctx.lineWidth = (numberOrNull(layer.lineWidth) || 1.8) / zoom;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.setLineDash(layer.dashed ? [5 / zoom, 4 / zoom] : []);
    ctx.beginPath();
    for (const path of projected.paths) {
      if (!path.points.length) continue;
      ctx.moveTo(path.points[0].x, path.points[0].y);
      for (let index = 1; index < path.points.length; index++) {
        ctx.lineTo(path.points[index].x, path.points[index].y);
      }
    }
    ctx.stroke();
    ctx.setLineDash([]);

    if (layer.highlight) {
      ctx.fillStyle = palette.changed || '#e8a317';
      for (const path of projected.paths) {
        for (const point of path.points) {
          if (!point.changed) continue;
          ctx.beginPath();
          ctx.arc(point.x, point.y, 2.6 / zoom, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }

    if (layer.markers !== false) drawMarkers(ctx, projected, palette, zoom);
  }
  ctx.restore();

  return true;
}

function timeKey(point, index) {
  const time = point && numberOrNull(point.timeMs);
  return time == null ? `@${index}` : `t${time}`;
}

function samePosition(a, b) {
  const latA = numberOrNull(a && a.lat);
  const lonA = numberOrNull(a && a.lon);
  const latB = numberOrNull(b && b.lat);
  const lonB = numberOrNull(b && b.lon);
  if (latA == null || lonA == null || latB == null || lonB == null) return false;
  const midLat = ((latA + latB) / 2) * Math.PI / 180;
  const dx = (lonA - lonB) * Math.cos(midLat);
  const dy = latA - latB;
  return dx * dx + dy * dy < 1e-10;
}

/**
 * Highlight points whose coordinates changed. Points present on only one side
 * (pause points removed from the output, intermediate points added in a long
 * gap) are not treated as corrections: otherwise removing pauses would paint
 * almost the whole route as changed.
 */
export function compareTracks(before, after) {
  const previous = Array.isArray(before) ? before : [];
  const current = Array.isArray(after) ? after : [];
  const beforeChanged = previous.map(() => false);
  const afterChanged = current.map(() => false);
  const afterByTime = new Map();

  current.forEach((point, index) => {
    const key = timeKey(point, index);
    if (!afterByTime.has(key)) afterByTime.set(key, []);
    afterByTime.get(key).push(index);
  });

  const used = new Set();
  previous.forEach((point, index) => {
    const candidates = afterByTime.get(timeKey(point, index)) || [];
    const match = candidates.find((candidate) => !used.has(candidate));
    if (match == null) return;
    used.add(match);
    if (!samePosition(point, current[match])) {
      beforeChanged[index] = true;
      afterChanged[match] = true;
    }
  });
  return { beforeChanged, afterChanged };
}
