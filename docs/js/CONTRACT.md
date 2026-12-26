# Web core module contract

All modules are browser ES modules. They must not import npm packages or use a build step.

## Common data shapes

- **time**: epoch milliseconds (`number`) or `null`. Never a `Date` in returned data.
- **TrackPoint**: `{ lat, lon, ele, timeMs, speed, distance, cadence, hr, power }`.
- **GpxPoint** extends TrackPoint with `{ index, segmentIndex, timeText, innerXml }`.
  `innerXml` is the serialized original XML inside `<trkpt>` (for example `<time>…</time><extensions>…</extensions>`).
- **GpxFile**: `{ points: GpxPoint[], namespaceUri: string|null, type: string|null, name: string|null }`.
- **RefVertex**: `{ lat, lon, ele }`.
- **Projection**: `{ pathIndex, s, distance, lat, lon, ele }`.

## `core/geo.js`

```js
export const Geo = {
  isValidCoordinate(lat, lon): boolean,
  distanceMeters(lat1, lon1, lat2, lon2): number,
  projectOnSegment(lat, lon, aLat, aLon, bLat, bLon): { t, distance, lat, lon },
  median(values: number[]): number|null,
  formatDistance(meters): string,
  formatDuration(seconds): string,
  secondsBetween(aMs, bMs): number|null
};
export function trackPoint(o): TrackPoint; // fills missing fields with null
```

## `core/gpx.js`

```js
export class GpxException extends Error { constructor(reason, message) }
export function parseGpx(text, { reference = false, sourceName = '' } = {}): GpxFile;
export function serializeGpx(file): string;
export function applyFixes(file, result): GpxFile;
export function removeDistanceExtensions(file): GpxFile;
export function referencePaths(file): RefVertex[][];
export function baseName(name): string;
export function detectTrackType(text): string|null;
```

`applyFixes` must change only `lat`, `lon` and, when requested, `ele`. It must preserve `innerXml`, point count, order and time. `result` has arrays `lat`, `lon`, `ele`, `coordinateChanged`, `elevationFilled`.

`removeDistanceExtensions` drops the cumulative `<distance>` child from every point. It is called by `process` when coordinates changed, because the old number describes the original geometry and makes Strava and similar services distrust the repaired track.

## `core/reference.js`

```js
export class RefPath {
  constructor(rawVertices: RefVertex[]);
  vertices, cumulative, totalLength, closed, repeatLapLength, repeatLapCount;
  candidates(lat, lon, maxDistance): Projection[]; // pathIndex = -1
  nearest(lat, lon, maxDistance): Projection|null;
  nearestCandidates(lat, lon, maxDistance, maxCandidates = 12): Projection[];
  pointAt(s, wrap = true): RefVertex;
  elevationAt(s): number|null;
  forwardLength(sA, sB): number|null;
  backwardLength(sA, sB): number|null;
}
export class ReferencePath {
  constructor(paths: RefVertex[][]);
  paths: RefPath[];
  totalLength: number;
  segmentCount: number;
  nearest(lat, lon, maxDistance): Projection|null;
  nearestCandidates(lat, lon, maxDistance, maxCandidates = 12): Projection[];
  pointAt(pathIndex, s, wrap = true): RefVertex;
}
```

Port `app/src/main/java/com/trackfix/app/core/ReferencePath.kt` exactly, including grid clustering, lap detection and wrapping.

## `core/fit.js`

```js
export function parseFit(bytes: Uint8Array): { records: TrackPoint[], sport: string|null };
export function fitToGpx(file, { sourceName = '', reference = false } = {}): GpxFile;
```

Port `app/src/main/java/com/trackfix/app/core/FitCodec.kt`. `fitToGpx` must produce a `GpxFile` compatible with `core/gpx.js` and write `<type>` from the FIT sport when available.

## `core/trackfixer.js`

```js
export const FIX_WARNINGS = { ... }; // names from Kotlin FixWarning
export function fixTrack(input: TrackPoint[], reference: ReferencePath, settings): FixResult;

FixSettings = {
  maxDeviationMeters: number = 30,
  fillMissingElevation: boolean = true,
  followReference: boolean = false,
  detectPauses: boolean = false,
  maxSpeedMetersPerSecond: number = 60,
  activityType: string|null = null,
  speedLimitMetersPerSecond: number|null = null
};

FixResult = {
  lat: (number|null)[], lon: (number|null)[], ele: (number|null)[],
  coordinateChanged: boolean[], elevationFilled: boolean[],
  stats: FixStats, warnings: string[], inserted: InsertedPoint[]
};
```

Web 1.10.0 implements the reference-priority algorithm described in the
project specification (not a line-by-line port of the old Kotlin code):

- the reference is a continuous polyline; sampling is linear at the source
  cadence. Follow-reference mode uses the reference exactly as given (no
  artificial closing segment between finish and start); repair mode closes the
  seam between the last and first vertex only when crossing it inside repeated
  laps;
- `followReference: true` ("полностью из эталона") scales the source
  cumulative distance to exactly one reference pass (`L / totalD`) and places
  every source point on the reference. If any interval would exceed 45 km/h
  (running) or 100 km/h (cycling), it switches to uniform average speed by
  recording time (stationary intervals excluded);
- `followReference: false` keeps points whose distance to the reference sample
  at the tracked progress is within `maxDeviationMeters`, replaces only
  deviating coordinates (and missing GPS), and handles repeated laps/branches
  with local-window progress tracking (forward or backward direction). A
  nominal one-pass fallback is used for recordings longer than 1.2× an open
  reference or when GPS support is weak;
- a one-pass recording of an open route (`totalD >= 0.8 * L`) aligns its very
  first accepted anchor to the reference start (or end in reverse) when the
  offset is within `max(5 * threshold, 100)` m, so the reference's first
  ~100 m is not dropped when the first recorded point is already an anchor;
- a frozen-GPS tail after the last anchor is laid to the reference end when
  the recorded tail distance scaled to the reference
  (`(D_last - D_lastWp) * L / totalD`) covers at least 95% of the remaining
  distance at a plausible speed; otherwise it is extrapolated as before;
- long intervals (≥ 15 s and ≥ 30 m along the reference) receive intermediate
  points along the reference at up to one point per second (no invented sensor
  data); `inserted` carries `{ afterIndex, lat, lon, ele, timeMs, segmentIndex }`;
- after a long gap since the last accepted waypoint (>15 s) the projection
  window is widened by the plausible distance and near-equal GPS candidates
  are resolved in favour of the one closest to the predicted progress, so
  self-overlapping laps and long GPS dropouts keep the right lap;
- a source point within `maxDeviationMeters` of the nearby reference
  (local window around its interpolated progress) is kept; isolated blocks of
  at most 3 valid points whose deviation does not exceed 1.05 × threshold are
  kept as well to avoid a zigzag at the tolerance boundary; interior points of
  a long stationary gap (<30 m progress over >15 s) stay at the start
  progress instead of crawling along the reference;
- after coordinates are built, fast intervals above the activity limit are
  spread over slower neighbours by re-laying the points inside a time window
  along the reference;
- point count/order/time/sensors/existing elevation of original points are
  preserved; `applyFixes` expands `inserted` entries; gaps caused by removed
  pause points are skipped by the gap filler.

## `core/speed-limit.js`

```js
export const SpeedLimit = {
  factor(activityType, medianMetersPerSecond): number,
  averageMetersPerSecond(points, segmentIndices = null): number,
  medianMetersPerSecond(points, segmentIndices = null): number,
  maxMetersPerSecond(points, activityType, segmentIndices = null): number
};
```

`maxMetersPerSecond` returns the fixed activity limits used by the
reference-priority algorithm and the quality report: 45 km/h for
running/walking and 100 km/h for cycling. Activity type comes from FIT/GPX;
when unknown, a median speed of 15 km/h or more selects cycling.

## `core/quality.js`

```js
export function analyze(points, segmentIndices = null, activityType = null,
                        speedLimitMetersPerSecond = null): TrackQualityReport;
```

Port of the quality report structure from `TrackQuality.kt`. Categories are exclusive: `noGps`, `spikes`, `pauses`, `gaps`, in that order. Each category is `{ runs, meters, seconds, isClean }`; the report also exposes `totalRuns`, `totalMeters`, `totalSeconds`, `isClean` and `maxSpeedRatio` (max interval speed / whole-track average speed, ratio). When a shared `speedLimitMetersPerSecond` is passed, before and after use the same rule (in web 1.10.0: 45 km/h run / 100 km/h cycling).

## `core/fixengine.js`

```js
export function parseTrack(bytes, name, { reference = false } = {}): GpxFile;
export function inspectOriginal(bytes, name): { points, durationSeconds, distanceMeters };
export function process(originalBytes, originalName, referenceBytes, referenceName, settings): ProcessResult;

ProcessResult = {
  outputText: string, suggestedName: string, stats: FixStats,
  warnings: string[], referenceLengthMeters: number,
  correctionDurationSeconds: number, correctionDistanceMeters: number,
  qualityBefore: TrackQualityReport, qualityAfter: TrackQualityReport
};
```

`parseTrack` dispatches by extension (`fit`) or file signature. `process` preserves the source type and writes GPX. With `detectPauses` it drops pause points before fixing and from the output, and reports `stats.pausePointsExcluded` and `stats.pauseSecondsExcluded`; gaps left between retained points by removed pause points are not filled with inserted points (`skipGapAfter`). `correctionDurationSeconds` / `correctionDistanceMeters` are sums over contiguous blocks of source points that had valid GPS coordinates corrected (or elevation filled): elapsed block time and output path length; points without GPS whose coordinates were merely restored are not counted. It computes the activity speed limit (45 km/h run / 100 km/h cycling) from the original recording and uses it both for the repair/smoothing rule and for both quality reports. If any coordinate changed, `process` calls `removeDistanceExtensions` before serializing; `inserted` points from the fix result are expanded into the GPX.

## `core/pause.js`

```js
export const INVALID_CADENCE = 255;
export function hasCadence(points: TrackPoint[]): boolean;
export function isPause(point: TrackPoint): boolean;
export function pauseMask(points: TrackPoint[]): boolean[];
export function pauseSeconds(points: TrackPoint[], mask: boolean[]): number;
```

Port `app/src/main/java/com/trackfix/app/core/PauseFilter.kt`. A point is a pause when the file contains cadence data and its cadence is unusable (missing, FIT invalid sentinel `255`, or zero); a stale speed value does not prevent a pause. Only runs between the first and the last valid cadence reading are pauses, so a missing sensor at the start or end does not cut the track. The mask is all `false` when the file has no cadence data. `pauseSeconds` sums the intervals that touch a pause point.

## `core/merge.js`

```js
export function merge(items: { name, bytes: Uint8Array }[]): MergeResult;

MergeResult = {
  outputText, suggestedName, inputSourceCount, contributedSources,
  totalPoints, trimmedPoints, skippedSources, startTimeMs, endTimeMs,
  distanceMeters, segmentCount
};
```

Port `app/src/main/java/com/trackfix/app/core/MergeEngine.kt`, including preservation of `<type>` from the earliest source. The merged root keeps namespace declarations (`xmlns`, `xmlns:*`) collected from every source, so prefixed extension elements in point `innerXml` (for example `gpxtpx:hr`, `gpxtpx:cad`, `gpxtpx:speed`) remain bound; Android `MergeEngine` already copied them, the web merge was fixed on 22.12.2026.

## `core/activity.js`

```js
export const METRICS = ['MOVING_TIME','DISTANCE','AVERAGE_PACE','AVERAGE_SPEED','AVERAGE_HEART_RATE','AVERAGE_POWER','TOTAL_ASCENT'];
export function calculateStats(file: GpxFile): ActivityStats;
export function supports(stats, metric): boolean;
export function formatMetric(metric, stats): string;
```

Port `app/src/main/java/com/trackfix/app/core/ActivityStats.kt`.

## `photo.js`

```js
export function renderPhotoCard({ image, stats, metrics, typeIcon, logo }): HTMLCanvasElement;
```

Uses canvas. Must mirror `app/src/main/java/com/trackfix/app/PhotoCardRenderer.kt`.

## `preview.js`

```js
export function isValidPreviewPoint(point): boolean;
export function projectTrack(points, options = {}): { paths, frame, validCount };
export function renderTrackPreview(ctx, layers, options = {}): boolean;
export function compareTracks(before, after): { beforeChanged: boolean[], afterChanged: boolean[] };
export const PREVIEW_MIN_ZOOM = 1;
export const PREVIEW_MAX_ZOOM = 8;
export function normalizePreviewView(view, width, height): { zoom, panX, panY };
export function zoomPreviewView(view, factor, anchorX, anchorY, width, height): { zoom, panX, panY };
export function panPreviewView(view, deltaX, deltaY, width, height): { zoom, panX, panY };
export function roadPreviewPoints(roadPaths): Array<{ lat, lon, segmentIndex }>;
```

`compareTracks` pairs points by timestamp and marks `beforeChanged`/`afterChanged` only for pairs whose positions differ. Points present on only one side (pause points removed from the output, intermediate points added in a gap) are not highlighted, so the preview does not paint the whole route as corrected.

`renderTrackPreview` accepts `options.view = { zoom, panX, panY }` (clamped to 1–8, panning limited to the zoomed frame), scales line width/dashes/markers so the drawing stays readable at any zoom, and draws `dashed: true` layers as a dashed polyline. `roadPreviewPoints` flattens `roadPaths` from `processRoadSnap` into preview points, assigning one `segmentIndex` per road path so unrelated OSM pieces are never connected. In `docs/app.js` the result canvas marked `data-preview-zoom` supports mouse wheel zoom around the cursor, pointer/touch drag panning, toolbar buttons «−»/«+»/«Сброс» and keys `+`/`−`/`0`; when road snapping was used, the road geometry is drawn dashed on top of the fixed track with a legend.

`preview.js` itself is point-only geometry: no map, tiles or network. Segment breaks become separate
paths, invalid coordinates are skipped, and long tracks are sampled while
keeping highlighted points. `highlight` can be a `Set`, an array indexed by
point position, or a predicate. `layers` are
`{ points, highlight, color, colorVar, dashed, lineWidth, markers }`; all
layers of one canvas share a single frame, so before/after pairs are aligned.

## `map-preview.js`

OpenStreetMap result map helpers and canvas renderer used by the web app (no third-party JS library or build step; the page requests standard OSM Carto raster tiles on demand):

```js
export const MAP_TILE_SIZE = 256;
export const MAP_TILE_URL = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
export const MAP_ATTRIBUTION_URL = 'https://www.openstreetmap.org/copyright';
export function osmTileUrl(z, x, y): string;
export function latLonToNorm(lat, lon): { x, y };
export function normToLatLon(x, y): { lat, lon };
export function fitMapView(points, width, height, padding = 18): MapView | null;
export function normalizeMapView(view): MapView;
export function resetMapView(view): MapView;
export function mapScreenToNorm(screenX, screenY, view, width, height): { x, y };
export function mapPointToScreen(point, view, width, height): { x, y };
export function zoomMapView(view, factor, anchorX, anchorY, width, height): MapView;
export function panMapView(view, deltaX, deltaY): MapView;
export function mapViewChanged(view): boolean;
export function mapZoomPercent(view): number;
export function projectMapTrack(points, view, width, height, highlight = null): Array<Array<{ x, y, sourceIndex, changed }>>;
export function visibleMapTiles(view, width, height): Array<{ z, x, y, screenX, screenY, size, url }>;
export function drawMapFrame(ctx, options): { drawnTiles, tileCount, paths };
```

`MapView` is normalized Web Mercator `{ zoom, centerX, centerY, fitZoom, fitCenterX, fitCenterY, maxZoom }`: fit zoom is the minimum, max zoom is five levels above fit and capped at 19, `mapZoomPercent` is `100 * 2^(zoom - fitZoom)`. `zoomMapView` treats `factor` as a scale (adds `log2(factor)` levels), keeps the geographical point under the cursor in place and returns the fit view when zooming back to fit; `panMapView` supports dragging only when zoomed in; `visibleMapTiles` picks the nearest integer tile zoom, scales tiles for continuous zoom and wraps X.

`drawMapFrame` fills the background, draws loaded tiles returned by `resolveTile(url)`, then draws layers: white casing, track line, dashed road overlay, changed-point dots, start circle and finish square. The app marks both result canvases (`fix-preview-after`, `merge-preview`) with `data-preview-map`, shows the visible attribution link «© OpenStreetMap contributors» (openstreetmap.org/copyright) over each map, discloses tile loading in the privacy text, caches loaded tiles in memory and schedules redraws when a tile arrives. `bindMapZoom` handles wheel zoom, pointer drag (only when zoomed), keys `+`/`−`/`0`, and toolbar buttons «−»/«+»/«Сброс» (buttons step by one zoom level; wheel ×1.25).


## `core/road-snap.js`

```js
export class RoadSnapError extends Error { code: string; details: any }

export function decodePolyline(encoded: string, precision = 6): Array<{ lat, lon, ele: null }>;

export function simplifyTrace(points: TrackPoint[], validIndices: number[], toleranceMeters: number): number[];

export function snapTrackToRoads(points: TrackPoint[], options?): Promise<{
  result: FixResult,
  roadReference: ReferencePath|null,
  profile: 'pedestrian'|'bicycle'|'auto',
  service: string,
  roadPaths: Array<Array<{ lat: number, lon: number }>>,
  simplify: { toleranceMeters: number, tracePoints: number, simplifiedPoints: number },
  snap: {
    matchedCount: number,
    considered: number,
    changedCount: number,
    averageDeviationBefore: number,
    averageDeviationAfter: number,
    maxDeviationBefore: number,
    maxDeviationAfter: number,
    offRoadBefore: number,
    offRoadAfter: number,
    chunks: number,
    requests: number,
    tracePoints: number,
    simplifiedPoints: number,
    mode: 'trackfixer'|'direct'
  },
  warnings: string[]
}>;
```

- `points`: source track points (the same shape used by `fixTrack`).
- `options`: `profile` (`'auto'|'pedestrian'|'bicycle'|'foot'|'bike'`, default auto by `activityType`), `activityType`, `maxDeviationMeters` (default 10), `replaceAll` (default false), `fillMissingElevation`, `maxSpeedMetersPerSecond`, `speedLimitMetersPerSecond`, `skipGapAfter` (Set of indices), `service` (`'valhalla'|'osrm'`), `serviceUrl`, `proxyUrl`, `fallbackServiceUrl`, `timeoutMs`, `minRequestIntervalMs`, `maxShapePoints`, `chunkOverlap`, `simplifyToleranceMeters` (default 1.5), `maxTracePoints` (default 1200), `fetchImpl` (custom transport for Node), `signal` (AbortSignal), `onProgress`.
- The trace is simplified with Ramer–Douglas–Peucker before sending: public FOSSGIS Valhalla accepts at most ~200 points per `trace_attributes` request, so a 40-minute track (2136 points) becomes ~150 points and fits in one request. If the simplified trace is still longer, it is split into chunks of `maxShapePoints` with `chunkOverlap`.
- Calls Valhalla (FOSSGIS) `trace_attributes` with `shape_match=map_snap`, rate-limited by `minRequestIntervalMs` (1.5 s by default). Only the minimal attribute list (`edge.way_id`, `matched.point`, `matched.type`, `shape`) is requested: the extended list makes the public server hang on long requests.
- The returned `shape` polylines of all chunks are stitched into one continuous `ReferencePath`, then the existing `fixTrack` runs in normal mode (`followReference: false`) so time/order/sensors/existing elevation are preserved and only points deviating more than the threshold are replaced. Long gaps are filled by the existing fixer logic.
- A failed chunk is split in half and retried down to 10 points; remaining failures use the OSRM match fallback when `fallbackServiceUrl` is set. Successful chunks are kept.
- On no match / partial match / chunk failure it returns warnings (`no_road_match`, `partial_road_match`, `points_still_off_road`, `road_service_unavailable`, `chunk_N_failed:<code>`, `chunk_N_partial:<code>`) and keeps original coordinates for unmatched points.
- Network errors, persistent rate limiting and timeouts are service-wide: after the normal retry they reject the whole call instead of splitting the chunk or falling back to OSRM. On the server `/road-snap` pipeline the Valhalla request timeout is 10 s (2 attempts) and a leaf timeout is not split into smaller chunks, so a hanging public service returns 504 quickly instead of keeping the request alive for minutes; the Android client retries transient timeouts/network/5xx answers (up to 3 attempts).
- Network/HTTP/timeout errors throw `RoadSnapError` with codes `network`, `timeout`, `rate_limited`, `server_error`, `bad_request`, `cancelled`.
- `fetchImpl` lets Node callers replace the browser fetch (see `tools/node-fetch.mjs`: fresh connection per request, because FOSSGIS closes keep-alive sockets and Node's undici may hang on them).
- `proxyUrl` sends the Valhalla POST to a forwarding endpoint instead of `serviceUrl` directly. Stable browser use requires it: the public FOSSGIS HTTP/2 endpoint hangs on repeated `trace_attributes` requests, while HTTP/1.1 with `Connection: close` answers in ~0.3 s. The production default in `ROAD_SNAP_DEFAULTS.proxyUrl` is `https://trackfix-road-snap.vercel.app/snap` (Vercel Function forwarding to Valhalla over fresh HTTP/1.1 connections); `?snapProxy=...` or `localStorage['trackfix-road-snap-proxy']` overrides it, and the local development proxy `tools/road-snap-proxy.mjs` exposes the same `POST /snap` on localhost. Empty string means direct requests.

## `../road-snap-config.js`

Exports `ROAD_SNAP_DEFAULTS` (service URL, production Vercel proxy URL `https://trackfix-road-snap.vercel.app/snap`, timeout, rate limit, chunk sizes, default threshold) and `ROAD_SNAP_ATTRIBUTION` (OSM/ODbL/fixthemap/contact). The URLs are kept here so they can be switched without changing the snapping logic.

## `core/fixengine.js` (addition)

```js
export async function processRoadSnap(originalBytes, originalName, settings = {}, options = {}): Promise<ProcessResult & { snap, roadSnapProfile, roadSnapService, roadPaths }>;
```

- Parses the original track, applies the same pause-mask handling as `process()`, calls `snapTrackToRoads()`, applies fixes, removes stale `<distance>`, and returns the same summary shape as `process()` plus `snap` statistics and `roadPaths` (the stitched OSM road/trail geometry from `roadReference`, or `[]` when there is no road reference). The web result preview uses `roadPaths` to draw the used roads/trails as a dashed overlay.
- `settings` additions: `roadSnapMaxDeviationMeters` (default 10), `roadSnapProfile` (`'auto'|'pedestrian'|'bicycle'`), `roadSnapReplaceAll` (default false).
- `options`: `proxyUrl` (or `roadSnapProxyUrl`) overrides `ROAD_SNAP_DEFAULTS.proxyUrl`; `fetchImpl`, `onProgress` and `signal` are forwarded to `snapTrackToRoads`.
