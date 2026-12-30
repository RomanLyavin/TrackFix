package com.trackfix.app.core

import kotlin.math.cos
import kotlin.math.roundToInt

/**
 * One coordinate as it comes from a GPX/FIT file. Kept separate from the DOM
 * so preview building stays a pure, JVM-testable function.
 */
data class TrackPreviewSourcePoint(
    val lat: Double?,
    val lon: Double?,
    val segmentIndex: Int = 0,
    val sourceIndex: Int = 0,
    val index: Int = 0
)

/**
 * A sampled point projected into a local equirectangular space:
 * x = lon * cos(midLat), y = lat. The View applies the final uniform scale.
 */
data class TrackPreviewPoint(
    val x: Double,
    val y: Double,
    val segmentIndex: Int,
    val sourceIndex: Int,
    val index: Int,
    val changed: Boolean
)

data class TrackPreview(
    val points: List<TrackPreviewPoint>,
    val minX: Double,
    val maxX: Double,
    val minY: Double,
    val maxY: Double,
    val totalPoints: Int
) {
    val isEmpty: Boolean get() = points.isEmpty()
}

/**
 * Builds a point-only route silhouette. No map, no tiles, no network.
 * The source data is never modified — previews are strictly read-only.
 */
object TrackPreviewBuilder {
    private const val MAX_SAMPLED_POINTS = 2500

    fun build(
        sources: List<TrackPreviewSourcePoint>,
        changedIndices: Set<Int> = emptySet()
    ): TrackPreview? {
        val valid = sources.filter { Geo.isValidCoordinate(it.lat, it.lon) }
        if (valid.isEmpty()) return null

        val midLat = valid.sumOf { requireNotNull(it.lat) } / valid.size
        val lonScale = cos(Math.toRadians(midLat)).coerceAtLeast(0.05)
        val xs = valid.map { requireNotNull(it.lon) * lonScale }
        val ys = valid.map { requireNotNull(it.lat) }
        val minX = xs.minOrNull()!!
        val maxX = xs.maxOrNull()!!
        val minY = ys.minOrNull()!!
        val maxY = ys.maxOrNull()!!

        val groupSizes = valid.groupingBy { it.sourceIndex to it.segmentIndex }.eachCount()
        val quotaPerGroup = maxOf(2, MAX_SAMPLED_POINTS / maxOf(1, groupSizes.size))
        val keepPositions = groupSizes.mapValues { (_, size) ->
            if (size <= quotaPerGroup) {
                (0 until size).toSet()
            } else {
                val quota = minOf(size, quotaPerGroup)
                val step = (size - 1).toDouble() / (quota - 1)
                val positions = mutableSetOf<Int>()
                for (i in 0 until quota) {
                    positions.add((i * step).roundToInt().coerceIn(0, size - 1))
                }
                positions.add(0)
                positions.add(size - 1)
                positions
            }
        }

        val counters = mutableMapOf<Pair<Int, Int>, Int>()
        val sampled = mutableListOf<TrackPreviewPoint>()
        for (point in valid) {
            val key = point.sourceIndex to point.segmentIndex
            val position = counters.getOrDefault(key, 0)
            counters[key] = position + 1
            if (position !in keepPositions.getValue(key)) continue
            sampled.add(
                TrackPreviewPoint(
                    x = requireNotNull(point.lon) * lonScale,
                    y = requireNotNull(point.lat),
                    segmentIndex = point.segmentIndex,
                    sourceIndex = point.sourceIndex,
                    index = point.index,
                    changed = point.sourceIndex == 0 && point.index in changedIndices
                )
            )
        }
        if (sampled.isEmpty()) return null

        return TrackPreview(
            points = sampled,
            minX = minX,
            maxX = maxX,
            minY = minY,
            maxY = maxY,
            totalPoints = valid.size
        )
    }

    fun fromGpxPoints(points: List<GpxPoint>, changedIndices: Set<Int> = emptySet()): TrackPreview? =
        build(
            points.map {
                TrackPreviewSourcePoint(
                    lat = it.lat,
                    lon = it.lon,
                    segmentIndex = it.segmentIndex,
                    index = it.index
                )
            },
            changedIndices
        )

    fun fromBytes(bytes: ByteArray): TrackPreview? =
        fromGpxPoints(FixEngine.parseTrackFile(bytes).points)

    fun fromReferenceBytes(bytes: ByteArray): TrackPreview? {
        val file = if (FitCodec.looksLikeFit(bytes)) {
            FitCodec.toGpx(FitCodec.parse(bytes), reference = true)
        } else {
            GpxCodec.parse(bytes, reference = true)
        }
        return fromGpxPoints(file.points)
    }

    /** "After" preview with coordinates that changed during the fix highlighted. */
    fun fromFixResult(originalBytes: ByteArray, outputBytes: ByteArray): TrackPreview? {
        val before = FixEngine.parseTrackFile(originalBytes)
        val after = FixEngine.parseTrackFile(outputBytes)
        // Inserted auto-pause points shift the indices, so source points are
        // matched to the original by time in order.
        val changed = HashSet<Int>()
        var sourceIndex = 0
        for (i in after.points.indices) {
            if (sourceIndex >= before.points.size) break
            val original = before.points[sourceIndex]
            val current = after.points[i]
            if (original.time != current.time) continue
            if (original.lat != current.lat || original.lon != current.lon) {
                changed.add(i)
            }
            sourceIndex++
        }
        return fromGpxPoints(after.points, changed)
    }

    /** All merge inputs overlaid as separate paths for the "before" preview. */
    fun fromInputList(sources: List<ByteArray>): TrackPreview? {
        val points = mutableListOf<TrackPreviewSourcePoint>()
        sources.forEachIndexed { sourceIndex, bytes ->
            FixEngine.parseTrackFile(bytes).points.forEach { point ->
                points.add(
                    TrackPreviewSourcePoint(
                        lat = point.lat,
                        lon = point.lon,
                        segmentIndex = point.segmentIndex,
                        sourceIndex = sourceIndex,
                        index = point.index
                    )
                )
            }
        }
        return build(points)
    }
}
