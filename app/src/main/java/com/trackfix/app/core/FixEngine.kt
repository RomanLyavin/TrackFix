package com.trackfix.app.core

import com.trackfix.app.roadsnap.RoadSnapAttempt
import com.trackfix.app.roadsnap.RoadSnapClient
import com.trackfix.app.roadsnap.RoadSnapException
import com.trackfix.app.roadsnap.RoadSnapResponse
import com.trackfix.app.roadsnap.RoadSnapSummary
import com.trackfix.app.roadsnap.RoadSnapTransport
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

data class RoadSnapProcessResult(
    val result: ProcessResult,
    val snap: RoadSnapSummary,
    val warnings: List<String>
)

private data class RoadSnapPrepared(
    val original: GpxFile,
    val originalName: String,
    val originalPoints: List<TrackPoint>,
    val source: GpxFile,
    val points: List<TrackPoint>,
    val pausePointsExcluded: Int,
    val pauseSecondsExcluded: Long,
    val skipGapAfter: BooleanArray?,
    val hadCoordinates: List<Boolean>,
    val speedLimit: Double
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
        // Do not invent intermediate points across gaps left by removed pause
        // points: the pause time must stay excluded from the output.
        val skipGapAfter = if (pausePointsExcluded > 0) {
            val keptOriginal = ArrayList<Int>(points.size)
            for (index in originalPoints.indices) {
                if (!pauseMask[index]) keptOriginal.add(index)
            }
            BooleanArray(points.size).also { flags ->
                for (k in 1 until keptOriginal.size) {
                    if (keptOriginal[k] - keptOriginal[k - 1] > 1) flags[k - 1] = true
                }
            }
        } else {
            null
        }
        // Validity is taken before the repair (and before pause points are
        // removed), so the correction summary can tell restored GPS gaps from
        // real coordinate corrections.
        val hadCoordinates = points.map { it.hasCoordinates }
        // The workout average is taken from the original recording and is
        // shared by the repair guard and both quality reports. Recomputing it
        // on the repaired track would lower the limit as GPS gaps are restored
        // to "missing", and the same track would be judged by two rules.
        val speedLimit = SpeedLimit.maxMetersPerSecond(
            originalPoints,
            original.type,
            original.points.map { it.segmentIndex }.toIntArray()
        )
        // The reference-priority fixer handles both recordings with GPS and
        // recordings without any GPS fix (one-pass distance layout + gaps).
        val result = TrackFixer(
            reference, settings, original.type, speedLimit, skipGapAfter
        ).fix(points)
        GpxCodec.applyFixes(source, result)
        GpxCodec.applyInsertedPoints(source, result.inserted)
        GpxCodec.applySegmentBreaks(source, result.segmentBreaks)
        // A cumulative <distance> describes the original geometry. Once any
        // coordinate changes (or a gap is filled with new points), keeping it
        // makes Strava and similar services trust a stale number.
        val coordinatesChanged = result.coordinateChanged.count { it } > 0
        if (coordinatesChanged || result.inserted.isNotEmpty() || result.segmentBreaks.isNotEmpty()) {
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

        // Summary of the corrections: sum of the elapsed durations and the
        // output path lengths over contiguous blocks of source points that had
        // valid coordinates corrected. Points without GPS whose coordinates
        // were merely restored are not counted as a corrected segment.
        val correction = correctionSummary(points, hadCoordinates, result)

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
            correctionDurationSeconds = correction.first,
            correctionDistanceMeters = correction.second
        )
    }

    /**
     * Road snapping for Android: simplify the track with RDP, send it to the
     * road-snap server (Valhalla/OSRM proxy), receive road geometry and apply
     * it with the existing TrackFixer so time/sensors/elevation stay local.
     */
    fun processRoadSnap(
        originalBytes: ByteArray,
        originalName: String,
        settings: FixSettings,
        endpoint: String,
        transport: RoadSnapTransport? = null,
        onAttempt: ((RoadSnapAttempt) -> Unit)? = null
    ): RoadSnapProcessResult {
        val prepared = prepareRoadSnap(originalBytes, originalName, settings)
        val response = RoadSnapClient.snap(
            endpoint = endpoint,
            points = prepared.points,
            profile = settings.roadSnapProfile,
            activityType = prepared.original.type,
            transport = transport,
            onAttempt = onAttempt
        )
        return finishRoadSnap(prepared, settings, response)
    }

    /**
     * Same as [processRoadSnap] but with an already received road geometry.
     * Used by unit tests and when the geometry is supplied by another client.
     */
    fun processRoadSnapWithGeometry(
        originalBytes: ByteArray,
        originalName: String,
        settings: FixSettings,
        response: RoadSnapResponse
    ): RoadSnapProcessResult {
        val prepared = prepareRoadSnap(originalBytes, originalName, settings)
        return finishRoadSnap(prepared, settings, response)
    }

    private fun prepareRoadSnap(
        originalBytes: ByteArray,
        originalName: String,
        settings: FixSettings
    ): RoadSnapPrepared {
        val original = parseTrack(originalBytes, reference = false, sourceName = originalName)
        if (original.points.size < 2) throw GpxException("original track is too short")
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
        val skipGapAfter = if (pausePointsExcluded > 0) {
            val keptOriginal = ArrayList<Int>(points.size)
            for (index in originalPoints.indices) {
                if (!pauseMask[index]) keptOriginal.add(index)
            }
            BooleanArray(points.size).also { flags ->
                for (k in 1 until keptOriginal.size) {
                    if (keptOriginal[k] - keptOriginal[k - 1] > 1) flags[k - 1] = true
                }
            }
        } else {
            null
        }
        val hadCoordinates = points.map { it.hasCoordinates }
        val speedLimit = SpeedLimit.maxMetersPerSecond(
            originalPoints,
            original.type,
            original.points.map { it.segmentIndex }.toIntArray()
        )
        return RoadSnapPrepared(
            original = original,
            originalName = originalName,
            originalPoints = originalPoints,
            source = source,
            points = points,
            pausePointsExcluded = pausePointsExcluded,
            pauseSecondsExcluded = pauseSecondsExcluded,
            skipGapAfter = skipGapAfter,
            hadCoordinates = hadCoordinates,
            speedLimit = speedLimit
        )
    }

    private fun finishRoadSnap(
        prepared: RoadSnapPrepared,
        settings: FixSettings,
        response: RoadSnapResponse
    ): RoadSnapProcessResult {
        val rawPaths = response.paths.map { path ->
            path.filter { Geo.isValidCoordinate(it.lat, it.lon) }
                .map { RefVertex(it.lat, it.lon, it.ele) }
        }.filter { it.size >= 2 }
        if (rawPaths.isEmpty()) {
            throw RoadSnapException("no_match", "Road service returned no road geometry.")
        }
        val reference = try {
            ReferencePath(rawPaths)
        } catch (e: Exception) {
            throw RoadSnapException("no_match", "Road geometry is unusable.")
        }
        val roadThreshold = if (settings.roadSnapMaxDeviationMeters.isFinite()) {
            settings.roadSnapMaxDeviationMeters.coerceAtLeast(0.0)
        } else {
            10.0
        }
        val fixerSettings = settings.copy(
            maxDeviationMeters = if (settings.roadSnapReplaceAll) 0.0 else roadThreshold,
            followReference = false,
            detectPauses = false
        )
        val result = TrackFixer(
            reference,
            fixerSettings,
            prepared.original.type,
            prepared.speedLimit,
            prepared.skipGapAfter
        ).fix(prepared.points)
        GpxCodec.applyFixes(prepared.source, result)
        GpxCodec.applyInsertedPoints(prepared.source, result.inserted)
        GpxCodec.applySegmentBreaks(prepared.source, result.segmentBreaks)
        val coordinatesChanged = result.coordinateChanged.any { it }
        if (coordinatesChanged || result.inserted.isNotEmpty() || result.segmentBreaks.isNotEmpty()) {
            GpxCodec.removeDistanceExtensions(prepared.source)
        }
        val output = GpxCodec.serialize(prepared.source)
        val name = GpxCodec.suggestedName(prepared.originalName, "_fixed")
        val qualityBefore = TrackQuality.analyze(
            prepared.originalPoints,
            prepared.original.points.map { it.segmentIndex }.toIntArray(),
            prepared.original.type,
            prepared.speedLimit
        )
        val afterFile = parseTrack(output, reference = false)
        val qualityAfter = TrackQuality.analyze(
            afterFile.trackPoints(),
            afterFile.points.map { it.segmentIndex }.toIntArray(),
            afterFile.type ?: prepared.original.type,
            prepared.speedLimit
        )
        val correction = correctionSummary(prepared.points, prepared.hadCoordinates, result)

        val validIndices = prepared.points.indices.filter { prepared.points[it].hasCoordinates }
        val radius = max(500.0, roadThreshold * 6.0)
        var sumBefore = 0.0
        var sumAfter = 0.0
        var maxBefore = 0.0
        var maxAfter = 0.0
        var offRoadBefore = 0
        var offRoadAfter = 0
        for (index in validIndices) {
            val point = prepared.points[index]
            val before = reference.nearest(point.lat!!, point.lon!!, radius)
            val beforeDistance = before?.distance ?: radius
            sumBefore += beforeDistance
            if (beforeDistance > maxBefore) maxBefore = beforeDistance
            if (beforeDistance > roadThreshold) offRoadBefore++
            val afterLat = result.lat[index]
            val afterLon = result.lon[index]
            val afterDistance = if (Geo.isValidCoordinate(afterLat, afterLon)) {
                reference.nearest(afterLat!!, afterLon!!, radius)?.distance ?: radius
            } else {
                radius
            }
            sumAfter += afterDistance
            if (afterDistance > maxAfter) maxAfter = afterDistance
            if (afterDistance > roadThreshold) offRoadAfter++
        }
        val considered = validIndices.size
        val simplifiedPoints = if (response.stats.simplifiedPoints > 0) {
            response.stats.simplifiedPoints
        } else {
            considered
        }
        val summary = RoadSnapSummary(
            profile = response.profile,
            service = response.service,
            matchedCount = response.stats.matchedCount,
            considered = simplifiedPoints,
            changedCount = result.coordinateChanged.count { it },
            averageDeviationBefore = if (considered > 0) sumBefore / considered else 0.0,
            averageDeviationAfter = if (considered > 0) sumAfter / considered else 0.0,
            maxDeviationBefore = maxBefore,
            maxDeviationAfter = maxAfter,
            offRoadBefore = offRoadBefore,
            offRoadAfter = offRoadAfter,
            chunks = response.stats.chunks,
            requests = response.stats.requests,
            tracePoints = response.stats.validPoints,
            simplifiedPoints = response.stats.simplifiedPoints
        )
        val process = ProcessResult(
            outputBytes = output,
            suggestedName = name,
            stats = result.stats.copy(
                pausePointsExcluded = prepared.pausePointsExcluded,
                pauseSecondsExcluded = prepared.pauseSecondsExcluded
            ),
            warnings = result.warnings,
            referenceLengthMeters = reference.totalLength,
            qualityBefore = qualityBefore,
            qualityAfter = qualityAfter,
            correctionDurationSeconds = correction.first,
            correctionDistanceMeters = correction.second
        )
        return RoadSnapProcessResult(
            result = process,
            snap = summary,
            warnings = response.warnings.toList()
        )
    }

    private fun correctionSummary(
        points: List<TrackPoint>,
        hadCoordinates: List<Boolean>,
        result: FixResult
    ): Pair<Double, Double> {
        var duration = 0.0
        var distance = 0.0
        val changedFlags = BooleanArray(result.coordinateChanged.size)
        for (index in changedFlags.indices) {
            val changed = result.coordinateChanged[index] ||
                (index < result.elevationFilled.size && result.elevationFilled[index])
            changedFlags[index] = changed && index < hadCoordinates.size && hadCoordinates[index]
        }
        var blockIndex = 0
        while (blockIndex < changedFlags.size) {
            if (!changedFlags[blockIndex]) { blockIndex++; continue }
            var blockEnd = blockIndex
            while (blockEnd + 1 < changedFlags.size && changedFlags[blockEnd + 1]) blockEnd++
            val startTime = points.getOrNull(blockIndex)?.time
            val endTime = points.getOrNull(blockEnd)?.time
            val span = SourceDistance.secondsBetween(startTime, endTime)
            if (span != null && span > 0.0) duration += span
            for (k in blockIndex + 1..blockEnd) {
                val aLat = result.lat[k - 1]
                val aLon = result.lon[k - 1]
                val bLat = result.lat[k]
                val bLon = result.lon[k]
                if (Geo.isValidCoordinate(aLat, aLon) && Geo.isValidCoordinate(bLat, bLon)) {
                    distance += Geo.distanceMeters(aLat!!, aLon!!, bLat!!, bLon!!)
                }
            }
            blockIndex = blockEnd + 1
        }
        return duration to distance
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
