package com.trackfix.app.core

import kotlin.math.roundToLong

/**
 * One kind of problematic stretch in a track.
 *
 * [meters] is the physical length of the flagged intervals (the straight chord
 * for a recording gap) and [seconds] is the time those intervals cover.
 */
data class QualitySegment(
    val runs: Int = 0,
    val meters: Double = 0.0,
    val seconds: Long = 0L
) {
    val isClean: Boolean get() = runs == 0
}

/**
 * A compact "track health" report used before and after a repair.
 *
 * The categories are deliberately exclusive: every interval is classified
 * once, in this order: no GPS, speed spike, pause, recording gap. That keeps
 * the totals honest instead of counting one bad interval in several buckets.
 */
data class TrackQualityReport(
    val gaps: QualitySegment = QualitySegment(),
    val spikes: QualitySegment = QualitySegment(),
    val pauses: QualitySegment = QualitySegment(),
    val noGps: QualitySegment = QualitySegment(),
    /**
     * Maximum deviation of any interval speed from the average speed of the
     * whole track, in meters per second.
     */
    val maxSpeedDeviation: Double = 0.0
) {
    val totalRuns: Int get() = gaps.runs + spikes.runs + pauses.runs + noGps.runs
    val totalMeters: Double
        get() = gaps.meters + spikes.meters + pauses.meters + noGps.meters
    val totalSeconds: Long
        get() = gaps.seconds + spikes.seconds + pauses.seconds + noGps.seconds
    val isClean: Boolean get() = totalRuns == 0
}

/**
 * Finds the stretches a runner would call broken: a long recording gap, a
 * coordinate spike, a pause, or missing GPS. It does not repair anything; it
 * only describes the input so the result card can show "before → after".
 */
object TrackQuality {
    private const val GAP_MIN_SECONDS = 30.0
    private const val PAUSE_MAX_SPEED_METERS_PER_SECOND = 0.5

    fun analyze(
        points: List<TrackPoint>,
        segmentIndices: IntArray? = null,
        activityType: String? = null,
        speedLimitMetersPerSecond: Double? = null
    ): TrackQualityReport {
        if (points.size < 2) return TrackQualityReport()
        require(segmentIndices == null || segmentIndices.size == points.size) {
            "segmentIndices must match points"
        }

        val speedLimit = speedLimitMetersPerSecond?.takeIf { it > 0.0 }
            ?: SpeedLimit.maxMetersPerSecond(points, activityType, segmentIndices)
        var gapRuns = 0
        var gapMeters = 0.0
        var gapSeconds = 0L
        var spikeRuns = 0
        var spikeMeters = 0.0
        var spikeSeconds = 0L
        var pauseRuns = 0
        var pauseMeters = 0.0
        var pauseSeconds = 0L
        var noGpsRuns = 0
        var noGpsMeters = 0.0
        var noGpsSeconds = 0L

        var previousCategory: Category? = null
        for (index in 1 until points.size) {
            if (segmentIndices != null && segmentIndices[index] != segmentIndices[index - 1]) {
                previousCategory = null
                continue
            }
            val previous = points[index - 1]
            val current = points[index]
            val seconds = SourceDistance.secondsBetween(previous.time, current.time)
            val hasCoordinates = previous.hasCoordinates && current.hasCoordinates
            val distance = if (hasCoordinates) {
                Geo.distanceMeters(
                    previous.lat!!, previous.lon!!, current.lat!!, current.lon!!
                )
            } else {
                null
            }
            val speed = if (distance != null && seconds != null && seconds > 0.0) {
                distance / seconds
            } else {
                null
            }

            val category = when {
                !hasCoordinates -> Category.NO_GPS
                seconds == null || seconds <= 0.0 -> null
                speed != null && speed > speedLimit -> Category.SPIKE
                seconds >= GAP_MIN_SECONDS &&
                    speed != null &&
                    speed <= PAUSE_MAX_SPEED_METERS_PER_SECOND -> Category.PAUSE
                seconds > GAP_MIN_SECONDS -> Category.GAP
                else -> null
            }
            if (category == null) {
                previousCategory = null
                continue
            }

            val newRun = category != previousCategory
            val meters = distance ?: 0.0
            val duration = seconds?.roundToLong()?.coerceAtLeast(0L) ?: 0L
            when (category) {
                Category.GAP -> {
                    if (newRun) gapRuns++
                    gapMeters += meters
                    gapSeconds += duration
                }
                Category.SPIKE -> {
                    if (newRun) spikeRuns++
                    spikeMeters += meters
                    spikeSeconds += duration
                }
                Category.PAUSE -> {
                    if (newRun) pauseRuns++
                    pauseMeters += meters
                    pauseSeconds += duration
                }
                Category.NO_GPS -> {
                    if (newRun) noGpsRuns++
                    noGpsMeters += meters
                    noGpsSeconds += duration
                }
            }
            previousCategory = category
        }

        val maxSpeedDeviation = computeMaxSpeedDeviation(points, segmentIndices)
        return TrackQualityReport(
            gaps = QualitySegment(gapRuns, gapMeters, gapSeconds),
            spikes = QualitySegment(spikeRuns, spikeMeters, spikeSeconds),
            pauses = QualitySegment(pauseRuns, pauseMeters, pauseSeconds),
            noGps = QualitySegment(noGpsRuns, noGpsMeters, noGpsSeconds),
            maxSpeedDeviation = maxSpeedDeviation
        )
    }

    /**
     * Maximum over all intervals with real movement of
     * |intervalSpeed - averageSpeed|. Intervals without coordinates, zero
     * time or over MAX_PLAUSIBLE_INTERVAL_SPEED are skipped, matching the
     * intervals used for the average.
     */
    private fun computeMaxSpeedDeviation(
        points: List<TrackPoint>,
        segmentIndices: IntArray?
    ): Double {
        val average = SpeedLimit.averageMetersPerSecond(points, segmentIndices)
        var maximum = 0.0
        for (index in 1 until points.size) {
            if (segmentIndices != null && segmentIndices[index] != segmentIndices[index - 1]) {
                continue
            }
            val previous = points[index - 1]
            val current = points[index]
            if (!previous.hasCoordinates || !current.hasCoordinates) continue
            val seconds = SourceDistance.secondsBetween(previous.time, current.time) ?: continue
            if (seconds <= 0.0) continue
            val distance = Geo.distanceMeters(
                previous.lat!!, previous.lon!!,
                current.lat!!, current.lon!!
            )
            if (distance < SpeedLimit.MIN_MOVING_STEP_METERS) continue
            if (distance / seconds > SpeedLimit.MAX_PLAUSIBLE_INTERVAL_SPEED) continue
            val deviation = kotlin.math.abs(distance / seconds - average)
            if (deviation > maximum) maximum = deviation
        }
        return maximum
    }

    private enum class Category { GAP, SPIKE, PAUSE, NO_GPS }
}
