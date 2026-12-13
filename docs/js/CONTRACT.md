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
  stats: FixStats, warnings: string[]
};
```

Port `app/src/main/java/com/trackfix/app/core/TrackFixer.kt` exactly, including 1.7.9 fixes (`MAX_REPAIRED_FAR_RUN_POINTS`, frozen filtering, wider edge anchor). After a normal-mode repair, changed points that create an interval faster than the workout limit are reverted to the source coordinates: a missing GPS block stays a gap instead of becoming a false "rounded lap" with 200–340 km/h boundary jumps. Correct original points are never moved, and follow-reference mode is not throttled because it deliberately maps the recording onto the reference.

## `core/speed-limit.js`

```js
export const SpeedLimit = {
  factor(activityType, medianMetersPerSecond): number,
  averageMetersPerSecond(points, segmentIndices = null): number,
  medianMetersPerSecond(points, segmentIndices = null): number,
  maxMetersPerSecond(points, activityType, segmentIndices = null): number
};
```

Port `app/src/main/java/com/trackfix/app/core/SpeedLimit.kt`. The limit is the moving average speed times 3 for running/walking and times 5 for cycling, clamped to `[6, 45] m/s`. Activity type comes from FIT/GPX; when it is unknown, a median speed of 15 km/h or more selects cycling. Stationary intervals and single absurd jumps are ignored when computing the average, so pauses and one bad point do not distort the limit.

## `core/quality.js`

```js
export function analyze(points, segmentIndices = null, activityType = null,
                        speedLimitMetersPerSecond = null): TrackQualityReport;
```

Port `app/src/main/java/com/trackfix/app/core/TrackQuality.kt`. Categories are exclusive: `noGps`, `spikes`, `pauses`, `gaps`, in that order. Each category is `{ runs, meters, seconds, isClean }`; the report also exposes `totalRuns`, `totalMeters`, `totalSeconds`, `isClean` and `maxSpeedDeviation` (max |interval speed - whole-track average speed|, m/s). When a shared `speedLimitMetersPerSecond` is passed, before and after use the same rule.

## `core/fixengine.js`

```js
export function parseTrack(bytes, name, { reference = false } = {}): GpxFile;
export function inspectOriginal(bytes, name): { points, durationSeconds, distanceMeters };
export function process(originalBytes, originalName, referenceBytes, referenceName, settings): ProcessResult;

ProcessResult = {
  outputText: string, suggestedName: string, stats: FixStats,
  warnings: string[], referenceLengthMeters: number,
  qualityBefore: TrackQualityReport, qualityAfter: TrackQualityReport
};
```

`parseTrack` dispatches by extension (`fit`) or file signature. `process` preserves the source type and writes GPX. With `detectPauses` it drops pause points before fixing and from the output, and reports `stats.pausePointsExcluded` and `stats.pauseSecondsExcluded`. It computes one workout speed limit from the original recording and uses it both for the repair guard and for both quality reports; a repaired track that lost half of its fixes must not be judged by a lower limit than its source. If any coordinate changed, `process` calls `removeDistanceExtensions` before serializing.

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

Port `app/src/main/java/com/trackfix/app/core/MergeEngine.kt`, including preservation of `<type>` from the earliest source.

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
```

Point-only geometry: no map, tiles or network. Segment breaks become separate
paths, invalid coordinates are skipped, and long tracks are sampled while
keeping highlighted points. `highlight` can be a `Set`, an array indexed by
point position, or a predicate. `layers` are
`{ points, highlight, color, colorVar, dashed, lineWidth, markers }`; all
layers of one canvas share a single frame, so before/after pairs are aligned.
