import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { installDomShim } from './dom-shim.mjs';
import {
  normalizePreviewView,
  panPreviewView,
  renderTrackPreview,
  roadPreviewPoints,
  zoomPreviewView
} from '../js/preview.js';
import { processRoadSnap } from '../js/core/fixengine.js';

installDomShim();

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const readText = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

const html = readText('docs/index.html');
const appJs = readText('docs/app.js');
const css = readText('docs/styles.css');

assert.ok(html.includes('data-preview="fix-preview-after"'));
assert.ok(html.includes('data-preview-zoom'));
assert.ok(html.includes('data-preview-controls'));
assert.ok(html.includes('data-zoom-action="in"'));
assert.ok(html.includes('data-zoom-action="out"'));
assert.ok(html.includes('data-zoom-action="reset"'));
assert.ok(html.includes('data-preview-legend'));
assert.ok(appJs.includes('bindPreviewZoom'));
assert.ok(appJs.includes('roadPreviewPoints'));
assert.ok(css.includes('--preview-roads'));
assert.ok(css.includes('.preview-toolbar'));
assert.ok(css.includes('.preview-legend'));

assert.deepEqual(normalizePreviewView(null, 400, 200), { zoom: 1, panX: 0, panY: 0 });
assert.deepEqual(normalizePreviewView({ zoom: 99, panX: 9999, panY: -9999 }, 400, 200), {
  zoom: 8,
  panX: 1400,
  panY: -700
});
assert.deepEqual(normalizePreviewView({ zoom: 0.2, panX: 30, panY: 20 }, 400, 200), {
  zoom: 1,
  panX: 0,
  panY: 0
});

// Zooming around the cursor keeps the point under the cursor stationary.
const base = normalizePreviewView(null, 400, 200);
const zoomed = zoomPreviewView(base, 2, 300, 100, 400, 200);
assert.equal(zoomed.zoom, 2);
assert.equal(zoomed.panX, -100);
assert.equal(zoomed.panY, 0);
const zoomedCenter = zoomPreviewView(base, 2, 200, 100, 400, 200);
assert.deepEqual(zoomedCenter, { zoom: 2, panX: 0, panY: 0 });
const panned = panPreviewView(zoomed, 40, -20, 400, 200);
assert.deepEqual(panned, { zoom: 2, panX: -60, panY: -20 });
assert.deepEqual(panPreviewView(zoomed, 10000, -10000, 400, 200), {
  zoom: 2,
  panX: 200,
  panY: -100
});
assert.deepEqual(zoomPreviewView(panned, 0.1, 200, 100, 400, 200), {
  zoom: 1,
  panX: 0,
  panY: 0
});
assert.equal(zoomPreviewView(panned, 100, 200, 100, 400, 200).zoom, 8);

const roads = [
  [{ lat: 55.75, lon: 37.62 }, { lat: 55.751, lon: 37.62 }],
  [{ lat: 55.751, lon: 37.62 }, { lat: 'bad', lon: 37.63 }, { lat: 55.752, lon: 37.63 }]
];
const flatRoads = roadPreviewPoints(roads);
assert.equal(flatRoads.length, 4);
assert.deepEqual(flatRoads.map((point) => point.segmentIndex), [0, 0, 1, 1]);
assert.deepEqual(roadPreviewPoints(null), []);
assert.deepEqual(roadPreviewPoints([null, [], [{ lat: NaN, lon: 1 }]]), []);

function createMockContext() {
  const calls = [];
  return {
    calls,
    clearRect() {},
    fillRect() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    stroke() {},
    fill() {},
    arc() {},
    save() { calls.push(['save']); },
    restore() { calls.push(['restore']); },
    translate(x, y) { calls.push(['translate', x, y]); },
    scale(x, y) { calls.push(['scale', x, y]); },
    setLineDash(value) { calls.push(['dash', value]); },
    set fillStyle(value) {},
    set strokeStyle(value) {},
    set lineWidth(value) { calls.push(['lineWidth', value]); },
    set lineJoin(value) {},
    set lineCap(value) {}
  };
}

const ctx = createMockContext();
const trackPoints = [
  { lat: 55.75, lon: 37.62, segmentIndex: 0 },
  { lat: 55.7505, lon: 37.6202, segmentIndex: 0 },
  { lat: 55.751, lon: 37.62, segmentIndex: 0 }
];
assert.equal(renderTrackPreview(ctx, [
  { points: trackPoints, color: '#0b6e4f', markers: true },
  { points: flatRoads, color: '#3f6fb5', dashed: true, markers: false, lineWidth: 1.4 }
], {
  width: 300,
  height: 150,
  palette: { surface: '#ffffff', after: '#0b6e4f' },
  view: { zoom: 2, panX: 10, panY: -5 }
}), true);
assert.ok(ctx.calls.some((call) => call[0] === 'scale' && call[1] === 2 && call[2] === 2));
assert.ok(ctx.calls.some((call) => call[0] === 'translate'));
assert.ok(ctx.calls.some((call) => call[0] === 'dash' && Array.isArray(call[1]) && call[1].length === 2));
assert.equal(ctx.calls.filter((call) => call[0] === 'restore').length, 1);

const gpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx xmlns="http://www.topografix.com/GPX/1/1" version="1.1" creator="test">
  <trk><trkseg>
    <trkpt lat="55.75" lon="37.62"><ele>10</ele><time>2026-01-01T10:00:00Z</time></trkpt>
    <trkpt lat="55.7505" lon="37.6202"><ele>10</ele><time>2026-01-01T10:00:05Z</time></trkpt>
    <trkpt lat="55.751" lon="37.62"><ele>10</ele><time>2026-01-01T10:00:10Z</time></trkpt>
  </trkseg></trk>
</gpx>`;
let fetchCalls = 0;
const snapResult = await processRoadSnap(
  new TextEncoder().encode(gpx),
  'source.gpx',
  {
    maxDeviationMeters: 10,
    fillMissingElevation: false,
    followReference: false,
    detectPauses: false,
    roadSnapMaxDeviationMeters: 10,
    roadSnapProfile: 'pedestrian'
  },
  {
    fetchImpl: async (url, init) => {
      fetchCalls++;
      const body = JSON.parse(String(init.body));
      assert.match(String(url), /^https:\/\//);
      assert.equal(body.costing, 'pedestrian');
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({
            matched_points: [
              { lat: 55.75, lon: 37.62, type: 'matched' },
              { lat: 55.7505, lon: 37.62, type: 'matched' },
              { lat: 55.751, lon: 37.62, type: 'matched' }
            ],
            shape: ''
          });
        }
      };
    }
  }
);
assert.equal(fetchCalls, 1);
assert.equal(snapResult.roadPaths.length, 1);
assert.equal(snapResult.roadPaths[0].length, 3);
assert.ok(Math.abs(snapResult.roadPaths[0][0].lat - 55.75) < 1e-9);
assert.ok(Math.abs(snapResult.roadPaths[0][2].lon - 37.62) < 1e-9);
assert.equal(snapResult.roadPaths[0][0].ele, undefined);
assert.ok(snapResult.outputText.includes('<trkpt'));
const snappedPreview = roadPreviewPoints(snapResult.roadPaths);
assert.equal(snappedPreview.length, 3);
assert.ok(snappedPreview.every((point) => point.segmentIndex === 0));
assert.ok(snapResult.snap && snapResult.snap.matchedCount >= 2);

console.log('PREVIEW_VIEW zoom/pan/roads + processRoadSnap roadPaths PASS');
