package com.trackfix.app.core

import kotlin.math.max

data class TrackInfo(
    val points: Int,
    val durationSeconds: Long?,
    val distanceMeters: Double
)

data class ReferenceInfo(
    val points: Int,
    val distanceMeters: Double,
    val segments: Int
)

data class ProcessResult(
    val outputBytes: ByteArray,
    val suggestedName: String,
    val stats: FixStats,
    val warnings: Set<FixWarning>,
    val referenceLengthMeters: Double,
    val qualityBefore: TrackQualityReport = TrackQualityReport(),
    val qualityAfter: TrackQualityReport = TrackQualityReport(),
    val correctionDurationSeconds: Double = 0.0,
    val correctionDistanceMeters: Double = 0.0
)

object FixEngine {
    fun inspectOriginal(bytes: ByteArray): TrackInfo {
        val file = parseTrack(bytes, reference = false)
        val points = file.trackPoints()
        val duration = points.firstOrNull { it.time != null }?.time?.let { first ->
            points.lastOrNull { it.time != null }?.time?.let { last ->
                if (last.isBefore(first)) null else java.time.Duration.between(first, last).seconds
            }
        }
        return TrackInfo(
            points = points.size,
            durationSeconds = duration,
            distanceMeters = Geo.distanceOf(points)
        )
    }

    fun inspectReference(bytes: ByteArray): ReferenceInfo {
        val file = parseTrack(bytes, reference = true)
        val paths = GpxCodec.referencePaths(file)
        val reference = try {
            ReferencePath(paths)
        } catch (e: Exception) {
            throw GpxException("reference has fewer than two valid points", e)
        }
        return ReferenceInfo(
            points = file.points.count { Geo.isValidCoordinate(it.lat, it.lon) },
            distanceMeters = reference.totalLength,
            segments = reference.paths.size
        )
    }

    fun process(
        originalBytes: ByteArray,
        originalName: String,
        referenceBytes: ByteArray,
        settings: FixSettings
    ): ProcessResult {
        val original = parseTrack(originalBytes, reference = false, sourceName = originalName)
        val referenceFile = parseTrack(referenceBytes, reference = true)
        if (original.points.size < 2) throw GpxException("original track is too short")
        val paths = GpxCodec.referencePaths(referenceFile)
        val reference = try {
            ReferencePath(paths)
        } catch (e: Exception) {
            throw GpxException("reference has fewer than two valid points", e)
        }

        val originalPoints = original.trackPoints()
        val pauseMask = if (settings.detectPauses) {
            PauseFilter.pauseMask(originalPoints)
        } else {
            BooleanArray(0)
        }
        val pausePointsExcluded = pauseMask.count { it }
        val pauseSecondsExcluded = if (pausePointsExcluded > 0) {
            PauseFilter.pauseSeconds(originalPoints, pauseMask)
        } else {
            0L
        }
        val source = if (pausePointsExcluded > 0) {
            GpxCodec.removePoints(original, pauseMask)
        } else {
            original
        }

        val points = if (pausePointsExcluded > 0) {
            continuousSourceDistance(originalPoints, pauseMask)
        } else {
            source.trackPoints()
        }
        // The workout average is taken from the original recording and is
        // shared by the repair guard and both quality reports. Recomputing it
        // on the repaired track would lower the limit as GPS gaps are restored
        // to "missing", and the same track would be judged by two rules.
        val speedLimit = SpeedLimit.maxMetersPerSecond(
            originalPoints,
            original.type,
            original.points.map { it.segmentIndex }.toIntArray()
        )
        val hasAnyCoordinate = points.any { it.hasCoordinates }
        val result = if (hasAnyCoordinate) {
            TrackFixer(reference, settings, original.type, speedLimit).fix(points)
        } else {
            // A recording without a single GPS fix cannot be repaired by
            // matching points to the reference. Rebuild the whole route from
            // the reference and the source moving time instead.
            val rebuilt = NoGpsReconstructor.reconstruct(
                points,
                reference,
                settings.fillMissingElevation
            )
            rebuilt
        }
        GpxCodec.applyFixes(source, result)
        GpxCodec.applyInsertedPoints(source, result.inserted)
        // A cumulative <distance> describes the original geometry. Once any
        // coordinate changes (or a gap is filled with new points), keeping it
        // makes Strava and similar services trust a stale number.
        val coordinatesChanged = result.coordinateChanged.count { it } > 0
        if (coordinatesChanged || result.inserted.isNotEmpty()) {
            GpxCodec.removeDistanceExtensions(source)
        }
        val output = GpxCodec.serialize(source)
        val name = GpxCodec.suggestedName(originalName, "_fixed")

        val qualityBefore = TrackQuality.analyze(
            originalPoints,
            original.points.map { it.segmentIndex }.toIntArray(),
            original.type,
            speedLimit
        )
        val afterFile = parseTrack(output, reference = false)
        val qualityAfter = TrackQuality.analyze(
            afterFile.trackPoints(),
            afterFile.points.map { it.segmentIndex }.toIntArray(),
            afterFile.type ?: original.type,
            speedLimit
        )

        // Summary of the corrections: the elapsed time span of the points
        // whose coordinates or elevations changed, and the distance the
        // output route gained over the source.
        var firstTouched = -1
        var lastTouched = -1
        for (index in result.coordinateChanged.indices) {
            if (result.coordinateChanged[index] ||
                (index < result.elevationFilled.size && result.elevationFilled[index])
            ) {
                if (firstTouched < 0) firstTouched = index
                lastTouched = index
            }
        }
        var correctionDurationSeconds = 0.0
        if (firstTouched >= 0 && lastTouched >= firstTouched) {
            val startTime = if (firstTouched < points.size) points[firstTouched].time else null
            val endTime = if (lastTouched < points.size) points[lastTouched].time else null
            val span = SourceDistance.secondsBetween(startTime, endTime)
            if (span != null && span > 0.0) correctionDurationSeconds = span
        }
        val correctionDistanceMeters = max(0.0, result.stats.distanceAfter - result.stats.distanceBefore)

        return ProcessResult(
            outputBytes = output,
            suggestedName = name,
            stats = result.stats.copy(
                pausePointsExcluded = pausePointsExcluded,
                pauseSecondsExcluded = pauseSecondsExcluded
            ),
            warnings = result.warnings,
            referenceLengthMeters = reference.totalLength,
            qualityBefore = qualityBefore,
            qualityAfter = qualityAfter,
            correctionDurationSeconds = correctionDurationSeconds,
            correctionDistanceMeters = correctionDistanceMeters
        )
    }

    internal fun parseTrackFile(bytes: ByteArray, sourceName: String? = null): GpxFile {
        return parseTrack(bytes, reference = false, sourceName = sourceName)
    }

    /**
     * The watch keeps accumulating distance while paused, so the first point
     * after a pause would jump forward along the route and the track would cut
     * the corner. Subtract every pause run from the cumulative distance of the
     * following points. Only the calculation copy is changed; the output
     * document keeps its original values.
     */
    private fun continuousSourceDistance(
        points: List<TrackPoint>,
        pauseMask: BooleanArray
    ): List<TrackPoint> {
        val result = ArrayList<TrackPoint>(points.size)
        var offset = 0.0
        var lastDistance: Double? = null
        var pendingPause = false
        for (index in points.indices) {
            val point = points[index]
            if (pauseMask.getOrElse(index) { false }) {
                pendingPause = true
                continue
            }
            val distance = point.cumulativeDistanceMeters
            if (distance == null) {
                pendingPause = false
                result.add(point)
                continue
            }
            if (pendingPause) {
                val previous = lastDistance
                if (previous != null) offset += max(0.0, distance - previous)
                pendingPause = false
            }
            lastDistance = distance
            result.add(
                if (offset > 0.0) {
                    point.copy(cumulativeDistanceMeters = distance - offset)
                } else {
                    point
                }
            )
        }
        return result
    }

    /**
     * Both GPX and FIT are accepted in either slot. FIT is converted to an
     * in-memory GPX document first, so the rest of the pipeline stays the same.
     */
    private fun parseTrack(
        bytes: ByteArray,
        reference: Boolean,
        sourceName: String? = null
    ): GpxFile {
        if (!FitCodec.looksLikeFit(bytes)) {
            return GpxCodec.parse(bytes, reference = reference)
        }
        val fit = FitCodec.parse(bytes)
        return FitCodec.toGpx(fit, reference = reference, sourceName = sourceName)
    }
}
