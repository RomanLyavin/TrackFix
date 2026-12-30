// Regression checks for the OpenStreetMap result map (fix + merge):
// - page wiring has map canvases, zoom controls and OSM attribution;
// - Web Mercator fit, zoom-around-cursor, pan, reset and tile URLs work;
// - the canvas renderer draws OSM tiles, track/road layers and markers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  drawMapFrame,
  fitMapView,
  latLonToNorm,
  mapPointToScreen,
  mapScreenToNorm,
  mapViewChanged,
  mapZoomPercent,
  normToLatLon,
  normalizeMapView,
  osmTileUrl,
  panMapView,
  projectMapTrack,
  resetMapView,
  visibleMapTiles,
  zoomMapView,
  MAP_ATTRIBUTION_URL,
  MAP_MAX_ZOOM,
  MAP_TILE_URL
} from '../js/map-preview.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const readText = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

const html = readText('docs/index.html');
const appJs = readText('docs/app.js');
const css = readText('docs/styles.css');

// --- Page wiring: original, reference and result previews are OSM maps -----
const mapHints = {
  original: 'original-preview-zoom-hint',
  reference: 'reference-preview-zoom-hint',
  'fix-preview-before': 'fix-preview-before-zoom-hint',
  'fix-preview-after': 'fix-preview-zoom-hint',
  'merge-preview': 'merge-preview-zoom-hint'
};
for (const [name, hintId] of Object.entries(mapHints)) {
  const canvas = (html.match(new RegExp(`<canvas[^>]*data-preview="${name}"[^>]*>`)) || [''])[0];
  assert.ok(canvas.includes('data-preview-map'), `${name} canvas must be a map`);
  assert.ok(canvas.includes('data-preview-zoom'), `${name} map keeps zoom controls`);
  assert.ok(html.includes(`id="${hintId}"`), `${name} map has zoom/pan hint`);
}
assert.equal((html.match(/class="map-attribution"/g) || []).length, 5, 'OSM attribution on all maps');
assert.ok(html.includes(MAP_ATTRIBUTION_URL), 'OSM copyright link');
assert.ok(html.includes('tile.openstreetmap.org'), 'tile host is disclosed in privacy text');
assert.equal((html.match(/data-preview-controls/g) || []).length, 5, 'five map toolbars');
for (const action of ['out', 'in', 'reset', 'pan-left', 'pan-up', 'pan-down', 'pan-right']) {
  assert.ok(html.includes(`data-zoom-action="${action}"`), `map toolbar has ${action}`);
}
// The original/reference map previews sit outside the file-picker labels so
// their buttons and drag gestures do not open the file dialog.
const originalLabel = html.slice(html.indexOf('id="drop-original"'), html.indexOf('data-preview-box="original"'));
assert.ok(originalLabel.includes('</label>'), 'original drop zone label closes before its map preview');
const referenceLabel = html.slice(html.indexOf('id="drop-reference"'), html.indexOf('data-preview-box="reference"'));
assert.ok(referenceLabel.includes('</label>'), 'reference drop zone label closes before its map preview');
assert.ok(appJs.includes("pan-left"), 'map pan buttons are wired');
assert.ok(appJs.includes('preview-pan'), 'map pan controls are styled/wired');
assert.ok(html.includes('app.js?v=1.10.7-map1'), 'cache-busted app script');
assert.ok(appJs.includes('map-preview.js'), 'app imports map helpers');
assert.ok(appJs.includes('bindMapZoom'), 'app binds map interaction');
assert.ok(appJs.includes('drawMapFrame'), 'app draws maps');
assert.ok(appJs.includes('resolveMapTile'), 'app loads OSM tiles');
assert.ok(css.includes('.map-attribution'), 'attribution styles');
assert.ok(css.includes('.map-frame'), 'map frame styles');
assert.ok(css.includes('canvas[data-preview-map]'), 'map canvas styles');
assert.ok(css.includes('--map-background'), 'map background variable');
assert.ok(MAP_TILE_URL.startsWith('https://tile.openstreetmap.org/'));

// --- Web Mercator and tile URLs ---------------------------------------------
assert.equal(osmTileUrl(12, 123, 456), 'https://tile.openstreetmap.org/12/123/456.png');
const norm = latLonToNorm(45.05, 39.03);
const back = normToLatLon(norm.x, norm.y);
assert.ok(Math.abs(back.lat - 45.05) < 1e-7, `lat roundtrip ${back.lat}`);
assert.ok(Math.abs(back.lon - 39.03) < 1e-7, `lon roundtrip ${back.lon}`);
assert.ok(norm.x > 0 && norm.x < 1 && norm.y > 0 && norm.y < 1);
assert.ok(latLonToNorm(0, 0).x === 0.5 && Math.abs(latLonToNorm(0, 0).y - 0.5) < 1e-12);

// --- Fit, projection, zoom around cursor, pan, reset ------------------------
const W = 600;
const H = 300;
const trackPoints = [
  { lat: 45.03, lon: 39.00, segmentIndex: 0 },
  { lat: 45.06, lon: 39.04, segmentIndex: 0 },
  { lat: 45.10, lon: 39.10, segmentIndex: 0 }
];
const view = fitMapView(trackPoints, W, H);
assert.ok(view, 'fit result');
assert.ok(view.zoom >= 1 && view.zoom <= 17, `fit zoom ${view.zoom}`);
assert.ok(view.maxZoom >= view.zoom && view.maxZoom <= MAP_MAX_ZOOM);
assert.deepEqual(fitMapView([], W, H), null, 'empty track has no map view');
assert.deepEqual(resetMapView(view), view, 'reset at fit is the fit view');

for (const point of trackPoints) {
  const screen = mapPointToScreen(point, view, W, H);
  assert.ok(screen.x >= 0 && screen.x <= W, `point x=${screen.x}`);
  assert.ok(screen.y >= 0 && screen.y <= H, `point y=${screen.y}`);
  const restored = mapScreenToNorm(screen.x, screen.y, view, W, H);
  const p = latLonToNorm(point.lat, point.lon);
  assert.ok(Math.abs(restored.x - p.x) < 1e-9, 'screen -> norm x');
  assert.ok(Math.abs(restored.y - p.y) < 1e-9, 'screen -> norm y');
}

const anchorX = 430;
const anchorY = 90;
const anchorBefore = mapScreenToNorm(anchorX, anchorY, view, W, H);
const zoomed = zoomMapView(view, 2, anchorX, anchorY, W, H);
assert.ok(zoomed.zoom > view.zoom, 'zoom factor 2 adds one map level');
assert.ok(Math.abs(zoomed.zoom - view.zoom - 1) < 1e-9, 'one level delta');
assert.equal(mapZoomPercent(zoomed), 200, 'zoom label 200%');
const anchorAfter = mapScreenToNorm(anchorX, anchorY, zoomed, W, H);
assert.ok(Math.abs(anchorAfter.x - anchorBefore.x) < 1e-9, 'cursor geo point x stays');
assert.ok(Math.abs(anchorAfter.y - anchorBefore.y) < 1e-9, 'cursor geo point y stays');
assert.equal(mapViewChanged(zoomed), true);
assert.equal(mapViewChanged(view), false);

const panned = panMapView(zoomed, 24, -16);
const world = 256 * 2 ** zoomed.zoom;
assert.ok(Math.abs(panned.centerX - (zoomed.centerX - 24 / world)) < 1e-9, 'pan x');
assert.ok(Math.abs(panned.centerY - (zoomed.centerY + 16 / world)) < 1e-9, 'pan y');
assert.deepEqual(panMapView(view, 24, -16), view, 'fit view cannot be panned');

const maxed = zoomMapView(view, 1e6, W / 2, H / 2, W, H);
assert.equal(maxed.zoom, view.maxZoom);
assert.equal(
  mapZoomPercent(maxed),
  Math.round(100 * 2 ** (view.maxZoom - view.fitZoom)),
  'max zoom label'
);
assert.deepEqual(zoomMapView(maxed, 1e6, W / 2, H / 2, W, H), maxed, 'max zoom clamped');
const zoomedOut = zoomMapView(zoomed, 0.01, W / 2, H / 2, W, H);
assert.equal(zoomedOut.zoom, view.fitZoom, 'min zoom is fit');
assert.equal(zoomedOut.centerX, view.fitCenterX, 'min zoom recenters x');
assert.equal(zoomedOut.centerY, view.fitCenterY, 'min zoom recenters y');
const normalized = normalizeMapView({
  zoom: 99, centerX: 0.2, centerY: 2, fitZoom: 10, fitCenterX: 0.5, fitCenterY: 0.5, maxZoom: 15
});
assert.equal(normalized.zoom, 15);
assert.equal(normalized.fitZoom, 10);
assert.equal(normalized.fitCenterX, 0.5);
assert.equal(normalized.fitCenterY, 0.5);
assert.equal(normalized.maxZoom, 15);
assert.ok(Math.abs(normalized.centerX - 0.2) < 1e-12);
assert.equal(normalized.centerY, 1);

// --- Visible tiles -----------------------------------------------------------
const tiles = visibleMapTiles(view, W, H);
assert.ok(tiles.length > 0 && tiles.length <= 120, `tiles ${tiles.length}`);
for (const tile of tiles) {
  assert.equal(tile.url, osmTileUrl(tile.z, tile.x, tile.y));
  const count = 2 ** tile.z;
  assert.ok(tile.x >= 0 && tile.x < count, 'tile x in world');
  assert.ok(tile.y >= 0 && tile.y < count, 'tile y in world');
  assert.ok(tile.screenX < W && tile.screenX + tile.size > 0, 'tile x on canvas');
  assert.ok(tile.screenY < H && tile.screenY + tile.size > 0, 'tile y on canvas');
}
// Tiles cover the whole canvas at the fit view.
let covered = 0;
for (const tile of tiles) {
  const x0 = Math.max(0, tile.screenX);
  const x1 = Math.min(W, tile.screenX + tile.size);
  const y0 = Math.max(0, tile.screenY);
  const y1 = Math.min(H, tile.screenY + tile.size);
  covered += Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
}
assert.ok(covered >= W * H * 0.98, `tile coverage ${covered}/${W * H}`);

// --- Track projection, highlight and segment breaks -------------------------
const sample = [
  { lat: 45.03, lon: 39.00, segmentIndex: 0 },
  { lat: 45.04, lon: 39.01, segmentIndex: 0 },
  { lat: 'bad', lon: 39.02, segmentIndex: 0 },
  { lat: 45.05, lon: 39.03, segmentIndex: 1 },
  { lat: 45.06, lon: 39.04, segmentIndex: 1 }
];
const paths = projectMapTrack(sample, view, W, H, [true, false, false, true, false]);
assert.equal(paths.length, 2, 'invalid point and segment split paths');
assert.equal(paths[0].length, 2);
assert.equal(paths[1].length, 2);
assert.equal(paths[0][0].changed, true);
assert.equal(paths[0][1].changed, false);
assert.equal(paths[1][0].changed, true);
assert.equal(paths[1][0].sourceIndex, 3);

// --- Canvas renderer ---------------------------------------------------------
function mockContext() {
  const calls = [];
  return {
    calls,
    clearRect() { calls.push(['clearRect']); },
    fillRect() { calls.push(['fillRect']); },
    drawImage(image, x, y, w, h) { calls.push(['drawImage', image.url, x, y, w, h]); },
    save() { calls.push(['save']); },
    restore() { calls.push(['restore']); },
    setLineDash(value) { calls.push(['dash', value]); },
    beginPath() { calls.push(['beginPath']); },
    moveTo() { calls.push(['moveTo']); },
    lineTo() { calls.push(['lineTo']); },
    stroke() { calls.push(['stroke']); },
    arc() { calls.push(['arc']); },
    fill() { calls.push(['fill']); },
    set fillStyle(value) {},
    set strokeStyle(value) {},
    set lineWidth(value) { calls.push(['lineWidth', value]); },
    set lineJoin(value) {},
    set lineCap(value) {}
  };
}

const ctx = mockContext();
const roads = [
  { lat: 45.031, lon: 39.001 },
  { lat: 45.041, lon: 39.011 }
];
const frame = drawMapFrame(ctx, {
  width: W,
  height: H,
  view,
  layers: [
    { points: sample, highlight: [true, false, false, false, false], color: '#0b6e4f', markers: true },
    { points: roads, color: '#3f6fb5', dashed: true, markers: false, lineWidth: 2.2 }
  ],
  palette: {
    after: '#0b6e4f', changed: '#e8a317', start: '#127a55', finish: '#b3261e',
    mapBackground: '#e7ebee', mapHalo: '#ffffff'
  },
  resolveTile: (url) => ({ url })
});
assert.equal(frame.tileCount, tiles.length);
assert.equal(frame.drawnTiles, frame.tileCount);
assert.equal(ctx.calls.filter((call) => call[0] === 'drawImage').length, frame.tileCount);
assert.ok(ctx.calls.filter((call) => call[0] === 'stroke').length >= 4, 'track + roads casing/stroke');
assert.ok(ctx.calls.some((call) => call[0] === 'dash' && Array.isArray(call[1]) && call[1].length === 2), 'dashed road overlay');
assert.ok(ctx.calls.some((call) => call[0] === 'arc'), 'start marker / changed dot');
assert.ok(ctx.calls.some((call) => call[0] === 'fillRect'), 'map background / finish marker');
const saves = ctx.calls.filter((call) => call[0] === 'save').length;
const restores = ctx.calls.filter((call) => call[0] === 'restore').length;
assert.equal(saves, restores, 'canvas state balanced');
assert.equal(saves, 2, 'save/restore per layer');

const noTilesCtx = mockContext();
const noTiles = drawMapFrame(noTilesCtx, {
  width: W,
  height: H,
  view,
  layers: [{ points: trackPoints, color: '#0b6e4f', markers: true }],
  resolveTile: () => null
});
assert.equal(noTiles.drawnTiles, 0);
assert.ok(noTiles.tileCount > 0);
assert.ok(noTilesCtx.calls.some((call) => call[0] === 'stroke'), 'track is drawn even without tiles');
assert.deepEqual(drawMapFrame(null, {}), { drawnTiles: 0, tileCount: 0, paths: 0 });

console.log(
  `MAP_PREVIEW fit=${view.zoom.toFixed(2)} max=${view.maxZoom.toFixed(2)} ` +
  `tiles=${tiles.length} paths=${paths.length} rendered=${frame.drawnTiles}`
);
