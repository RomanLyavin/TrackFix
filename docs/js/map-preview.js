// Dependency-free OpenStreetMap raster map helpers and canvas renderer for
// TrackFix result previews.  Tiles are requested on demand from the public
// OpenStreetMap Carto tile service (roads, footways, paths and cycleways are
// part of the base map).  The module contains only pure math/rendering and
// does not load images itself; the app resolves loaded tile images.

export const MAP_TILE_SIZE = 256;
export const MAP_MIN_ZOOM = 1;
export const MAP_MAX_ZOOM = 19;
export const MAP_FIT_MAX_ZOOM = 17;
export const MAP_EXTRA_ZOOM_LEVELS = 5;
export const MAP_PADDING = 18;
export const MAP_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
export const MAP_ATTRIBUTION_URL = 'https://www.openstreetmap.org/copyright';

const MAP_BACKGROUND = '#e7ebee';

function numberOrNull(value) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function finiteOr(value, fallback) {
  const parsed = numberOrNull(value);
  return parsed == null ? fallback : parsed;
}

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function wrapUnit(value) {
  return ((value % 1) + 1) % 1;
}

export function isValidMapPoint(point) {
  if (!point) return false;
  const lat = numberOrNull(point.lat);
  const lon = numberOrNull(point.lon);
  return lat != null && lon != null && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180;
}

export function osmTileUrl(z, x, y) {
  return MAP_TILE_URL
    .replace('{z}', String(z))
    .replace('{x}', String(x))
    .replace('{y}', String(y));
}

/** Convert WGS84 latitude/longitude to normalized Web Mercator [0..1]. */
export function latLonToNorm(lat, lon) {
  const safeLat = clampNumber(Number(lat), -85.05112878, 85.05112878);
  const latRad = (safeLat * Math.PI) / 180;
  const x = (Number(lon) + 180) / 360;
  const y = 0.5 - Math.log((1 + Math.sin(latRad)) / (1 - Math.sin(latRad))) / (4 * Math.PI);
  return { x: wrapUnit(x), y: clampNumber(y, 0, 1) };
}

/** Convert normalized Web Mercator [0..1] back to WGS84 degrees. */
export function normToLatLon(x, y) {
  const nx = wrapUnit(Number(x));
  const ny = clampNumber(Number(y), 0, 1);
  const lon = nx * 360 - 180;
  const n = Math.PI - 2 * Math.PI * ny;
  const lat = (Math.atan(Math.sinh(n)) * 180) / Math.PI;
  return { lat, lon };
}

/**
 * Fit an open map to all valid points of the result.  Padding (px) keeps the
 * whole track visible at zoom 100%; zooming in is allowed up to five levels
 * (max 800..3200% depending on the fit level) and capped at tile zoom 19.
 */
export function fitMapView(points, width, height, padding = MAP_PADDING) {
  const w = Math.max(1, finiteOr(width, 1));
  const h = Math.max(1, finiteOr(height, 1));
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let count = 0;
  for (const point of Array.isArray(points) ? points : []) {
    if (!isValidMapPoint(point)) continue;
    const norm = latLonToNorm(point.lat, point.lon);
    if (norm.x < minX) minX = norm.x;
    if (norm.x > maxX) maxX = norm.x;
    if (norm.y < minY) minY = norm.y;
    if (norm.y > maxY) maxY = norm.y;
    count++;
  }
  if (!count) return null;

  const pad = clampNumber(finiteOr(padding, MAP_PADDING), 0, Math.max(0, Math.min(w, h) / 2 - 1));
  const innerW = Math.max(1, w - pad * 2);
  const innerH = Math.max(1, h - pad * 2);
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const zoomX = spanX > 1e-12 ? Math.log2(innerW / (spanX * MAP_TILE_SIZE)) : Infinity;
  const zoomY = spanY > 1e-12 ? Math.log2(innerH / (spanY * MAP_TILE_SIZE)) : Infinity;
  let zoom = Math.min(zoomX, zoomY);
  if (!Number.isFinite(zoom)) zoom = MAP_FIT_MAX_ZOOM;
  zoom = clampNumber(zoom, MAP_MIN_ZOOM, MAP_FIT_MAX_ZOOM);

  const centerX = wrapUnit((minX + maxX) / 2);
  const centerY = clampNumber((minY + maxY) / 2, 0, 1);
  return {
    zoom,
    centerX,
    centerY,
    fitZoom: zoom,
    fitCenterX: centerX,
    fitCenterY: centerY,
    maxZoom: Math.min(MAP_MAX_ZOOM, zoom + MAP_EXTRA_ZOOM_LEVELS)
  };
}

/** Normalize any map view to the fit range; the fit view is the minimum zoom. */
export function normalizeMapView(view) {
  const source = view || {};
  const fitZoom = clampNumber(
    finiteOr(source.fitZoom, finiteOr(source.zoom, MAP_MIN_ZOOM)),
    MAP_MIN_ZOOM,
    MAP_MAX_ZOOM
  );
  const fitCenterX = wrapUnit(finiteOr(source.fitCenterX, finiteOr(source.centerX, 0.5)));
  const fitCenterY = clampNumber(finiteOr(source.fitCenterY, finiteOr(source.centerY, 0.5)), 0, 1);
  const maxZoom = Math.max(
    fitZoom,
    Math.min(
      MAP_MAX_ZOOM,
      finiteOr(source.maxZoom, Math.min(MAP_MAX_ZOOM, fitZoom + MAP_EXTRA_ZOOM_LEVELS))
    )
  );
  const zoom = clampNumber(finiteOr(source.zoom, fitZoom), fitZoom, maxZoom);
  const centerX = wrapUnit(finiteOr(source.centerX, fitCenterX));
  const centerY = clampNumber(finiteOr(source.centerY, fitCenterY), 0, 1);
  return { zoom, centerX, centerY, fitZoom, fitCenterX, fitCenterY, maxZoom };
}

export function resetMapView(view) {
  const current = normalizeMapView(view);
  return { ...current, zoom: current.fitZoom, centerX: current.fitCenterX, centerY: current.fitCenterY };
}

/** Convert a canvas point to normalized Web Mercator coordinates. */
export function mapScreenToNorm(screenX, screenY, view, width, height) {
  const current = normalizeMapView(view);
  const w = Math.max(1, finiteOr(width, 1));
  const h = Math.max(1, finiteOr(height, 1));
  const worldSize = MAP_TILE_SIZE * 2 ** current.zoom;
  return {
    x: current.centerX + (finiteOr(screenX, 0) - w / 2) / worldSize,
    y: current.centerY + (finiteOr(screenY, 0) - h / 2) / worldSize
  };
}

/** Project a WGS84 point to canvas pixels for the current map view. */
export function mapPointToScreen(point, view, width, height) {
  const current = normalizeMapView(view);
  const w = Math.max(1, finiteOr(width, 1));
  const h = Math.max(1, finiteOr(height, 1));
  const worldSize = MAP_TILE_SIZE * 2 ** current.zoom;
  const norm = latLonToNorm(point.lat, point.lon);
  return {
    x: w / 2 + (norm.x - current.centerX) * worldSize,
    y: h / 2 + (norm.y - current.centerY) * worldSize
  };
}

/**
 * Zoom around a canvas anchor: the geographical point under the cursor stays
 * in place.  Zooming out to the fit view resets the center and pan.
 */
export function zoomMapView(view, factor, anchorX, anchorY, width, height) {
  const current = normalizeMapView(view);
  const multiplier = numberOrNull(factor);
  // Map zoom levels are logarithmic, so a scale factor becomes a level delta.
  const delta = multiplier != null && multiplier > 0 ? Math.log2(multiplier) : 0;
  const nextZoom = clampNumber(current.zoom + delta, current.fitZoom, current.maxZoom);
  if (nextZoom <= current.fitZoom + 1e-9) return resetMapView(current);
  if (Math.abs(nextZoom - current.zoom) <= 1e-9) return current;

  const w = Math.max(1, finiteOr(width, 1));
  const h = Math.max(1, finiteOr(height, 1));
  const ax = clampNumber(finiteOr(anchorX, w / 2), 0, w);
  const ay = clampNumber(finiteOr(anchorY, h / 2), 0, h);
  const anchor = mapScreenToNorm(ax, ay, current, w, h);
  const nextWorld = MAP_TILE_SIZE * 2 ** nextZoom;
  return normalizeMapView({
    ...current,
    zoom: nextZoom,
    centerX: anchor.x - (ax - w / 2) / nextWorld,
    centerY: anchor.y - (ay - h / 2) / nextWorld
  });
}

/** Drag the map by screen pixels; panning is disabled at the fit view. */
export function panMapView(view, deltaX, deltaY) {
  const current = normalizeMapView(view);
  if (current.zoom <= current.fitZoom + 1e-9) return resetMapView(current);
  const worldSize = MAP_TILE_SIZE * 2 ** current.zoom;
  return normalizeMapView({
    ...current,
    centerX: current.centerX - finiteOr(deltaX, 0) / worldSize,
    centerY: current.centerY - finiteOr(deltaY, 0) / worldSize
  });
}

export function mapViewChanged(view) {
  const current = normalizeMapView(view);
  if (current.zoom > current.fitZoom + 1e-9) return true;
  const worldSize = MAP_TILE_SIZE * 2 ** current.zoom;
  return Math.abs(current.centerX - current.fitCenterX) * worldSize > 0.5 ||
    Math.abs(current.centerY - current.fitCenterY) * worldSize > 0.5;
}

/** Zoom label shown in the existing preview toolbar: fit = 100%. */
export function mapZoomPercent(view) {
  const current = normalizeMapView(view);
  return Math.max(100, Math.round(100 * 2 ** (current.zoom - current.fitZoom)));
}

/**
 * Raster tiles visible at the current view.  tileZ is the nearest integer
 * zoom; tiles are scaled by 2^(zoom - tileZ) for continuous wheel zooming.
 * X wraps around the antimeridian; Y outside the world is skipped.
 */
export function visibleMapTiles(view, width, height) {
  const current = normalizeMapView(view);
  const w = Math.max(1, finiteOr(width, 1));
  const h = Math.max(1, finiteOr(height, 1));
  const tileZ = clampNumber(Math.round(current.zoom), 0, MAP_MAX_ZOOM);
  const scale = 2 ** (current.zoom - tileZ);
  const tileSize = MAP_TILE_SIZE * scale;
  const worldSize = MAP_TILE_SIZE * 2 ** current.zoom;
  const left = current.centerX * worldSize - w / 2;
  const top = current.centerY * worldSize - h / 2;
  const firstX = Math.floor(left / tileSize);
  const lastX = Math.floor((left + w - 1e-7) / tileSize);
  const firstY = Math.floor(top / tileSize);
  const lastY = Math.floor((top + h - 1e-7) / tileSize);
  const countX = 2 ** tileZ;
  const countY = 2 ** tileZ;
  const tiles = [];
  for (let x = firstX; x <= lastX; x++) {
    for (let y = firstY; y <= lastY; y++) {
      if (y < 0 || y >= countY) continue;
      const wrappedX = ((x % countX) + countX) % countX;
      tiles.push({
        z: tileZ,
        x: wrappedX,
        y,
        screenX: x * tileSize - left,
        screenY: y * tileSize - top,
        size: tileSize,
        url: osmTileUrl(tileZ, wrappedX, y)
      });
    }
  }
  return tiles;
}

function isHighlighted(highlight, index) {
  if (!highlight) return false;
  if (typeof highlight === 'function') return Boolean(highlight(index));
  if (Array.isArray(highlight)) return Boolean(highlight[index]);
  if (typeof highlight.has === 'function') return highlight.has(index);
  return false;
}

/**
 * Project points into canvas coordinates, splitting paths on segmentIndex
 * changes and invalid coordinates so separate recordings are never joined.
 */
export function projectMapTrack(points, view, width, height, highlight = null) {
  const current = normalizeMapView(view);
  const w = Math.max(1, finiteOr(width, 1));
  const h = Math.max(1, finiteOr(height, 1));
  const worldSize = MAP_TILE_SIZE * 2 ** current.zoom;
  const paths = [];
  let path = [];
  let segment = null;

  const flush = () => {
    if (path.length) paths.push(path);
    path = [];
  };

  const list = Array.isArray(points) ? points : [];
  for (let index = 0; index < list.length; index++) {
    const point = list[index];
    if (!isValidMapPoint(point)) {
      flush();
      segment = null;
      continue;
    }
    const rawSegment = numberOrNull(point.segmentIndex);
    const pointSegment = rawSegment == null ? 0 : rawSegment;
    if (path.length && pointSegment !== segment) flush();
    const norm = latLonToNorm(point.lat, point.lon);
    path.push({
      x: w / 2 + (norm.x - current.centerX) * worldSize,
      y: h / 2 + (norm.y - current.centerY) * worldSize,
      sourceIndex: index,
      changed: isHighlighted(highlight, index)
    });
    segment = pointSegment;
  }
  flush();
  return paths;
}

function strokePaths(ctx, paths) {
  ctx.beginPath();
  for (const path of paths) {
    if (!path.length) continue;
    ctx.moveTo(path[0].x, path[0].y);
    for (let index = 1; index < path.length; index++) {
      ctx.lineTo(path[index].x, path[index].y);
    }
  }
  ctx.stroke();
}

/**
 * Draw the OSM tile base and the track layers into a 2D canvas context.
 * resolveTile(url) returns a loaded image (HTMLImageElement) or null when the
 * tile is still loading/failed; the app schedules a redraw when it arrives.
 */
export function drawMapFrame(ctx, options = {}) {
  if (!ctx) return { drawnTiles: 0, tileCount: 0, paths: 0 };
  const width = Math.max(1, finiteOr(options.width, 1));
  const height = Math.max(1, finiteOr(options.height, 1));
  const view = normalizeMapView(options.view || {});
  const palette = options.palette || {};
  const resolveTile = typeof options.resolveTile === 'function' ? options.resolveTile : null;

  ctx.clearRect(0, 0, width, height);
  ctx.fillStyle = palette.mapBackground || MAP_BACKGROUND;
  ctx.fillRect(0, 0, width, height);

  const tiles = visibleMapTiles(view, width, height);
  let drawnTiles = 0;
  if (resolveTile) {
    for (const tile of tiles) {
      const image = resolveTile(tile.url);
      if (!image) continue;
      ctx.drawImage(image, tile.screenX, tile.screenY, tile.size + 0.75, tile.size + 0.75);
      drawnTiles++;
    }
  }

  const layers = Array.isArray(options.layers) ? options.layers : [];
  let pathCount = 0;
  let markerPaths = null;
  for (const layer of layers) {
    if (!layer || !Array.isArray(layer.points)) continue;
    const paths = projectMapTrack(layer.points, view, width, height, layer.highlight || null);
    if (!paths.length) continue;

    const lineWidth = clampNumber(finiteOr(layer.lineWidth, 3.2), 0.5, 12);
    ctx.save();
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';

    // White casing keeps the track readable over dense OSM streets.
    ctx.setLineDash([]);
    ctx.strokeStyle = palette.mapHalo || 'rgba(255,255,255,0.92)';
    ctx.lineWidth = lineWidth + 2.6;
    strokePaths(ctx, paths);

    ctx.setLineDash(layer.dashed ? [8, 6] : []);
    ctx.strokeStyle = layer.color || palette.after || '#0b6e4f';
    ctx.lineWidth = lineWidth;
    strokePaths(ctx, paths);
    ctx.setLineDash([]);

    if (layer.highlight) {
      ctx.fillStyle = palette.changed || '#e8a317';
      for (const path of paths) {
        for (const point of path) {
          if (!point.changed) continue;
          ctx.beginPath();
          ctx.arc(point.x, point.y, 2.4, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
    ctx.restore();

    pathCount += paths.length;
    if (layer.markers !== false && !markerPaths) markerPaths = paths;
  }

  if (markerPaths && markerPaths.length) {
    const firstPath = markerPaths[0];
    const lastPath = markerPaths[markerPaths.length - 1];
    const start = firstPath[0];
    const finish = lastPath[lastPath.length - 1];
    if (start) {
      ctx.beginPath();
      ctx.fillStyle = palette.mapHalo || 'rgba(255,255,255,0.92)';
      ctx.arc(start.x, start.y, 6.4, 0, Math.PI * 2);
      ctx.fill();
      ctx.beginPath();
      ctx.fillStyle = palette.start || '#127a55';
      ctx.arc(start.x, start.y, 4.2, 0, Math.PI * 2);
      ctx.fill();
    }
    if (finish) {
      ctx.fillStyle = palette.mapHalo || 'rgba(255,255,255,0.92)';
      ctx.fillRect(finish.x - 5.2, finish.y - 5.2, 10.4, 10.4);
      ctx.fillStyle = palette.finish || '#b3261e';
      ctx.fillRect(finish.x - 3.6, finish.y - 3.6, 7.2, 7.2);
    }
  }

  return { drawnTiles, tileCount: tiles.length, paths: pathCount };
}
