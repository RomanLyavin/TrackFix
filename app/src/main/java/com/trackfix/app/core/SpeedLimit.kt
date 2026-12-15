package com.trackfix.app.core

import kotlin.math.max

/**
 * Plausible speed limit for one workout.
 *
 * A repaired point must not create an interval much faster than the average
 * speed of the whole activity. The factor is 3 for running and walking and 5
 * for cycling, as agreed for the reported "rounded lap" defects. The FIT or
 * GPX activity type is used when it is available; otherwise a fast average
 * speed is treated as cycling.
 */
object SpeedLimit {
    const val RUNNING_FACTOR = 3.0
    const val CYCLING_FACTOR = 5.0

    private const val MIN_AVERAGE_METERS_PER_SECOND = 2.0
    const val MAX_PLAUSIBLE_INTERVAL_SPEED = 45.0
    private const val MAX_LIMIT_METERS_PER_SECOND = 45.0
    const val MIN_MOVING_STEP_METERS = 0.5

    fun factor(activityType: String?, medianMetersPerSecond: Double): Double {
        val type = activityType?.lowercase().orEmpty()
        return when {
            type.contains("bik") || type.contains("cycl") || type.contains("ride") ->
                CYCLING_FACTOR
            type.contains("run") || type.contains("walk") -> RUNNING_FACTOR
            // An unknown GPX type is usually a run. The median keeps one
            // absurd jump from making a run look like a bike ride.
            medianMetersPerSecond * 3.6 >= 15.0 -> CYCLING_FACTOR
            else -> RUNNING_FACTOR
        }
    }

    /**
     * Average speed over the intervals that have real movement. Long pauses
     * and stationary samples do not drag the limit down to zero, and single
     * absurd jumps are ignored so one broken point cannot raise the limit.
     */
    fun averageMetersPerSecond(
        points: List<TrackPoint>,
        segmentIndices: IntArray? = null
    ): Double {
        var distance = 0.0
        var seconds = 0.0
        for (index in 1 until points.size) {
            if (segmentIndices != null && segmentIndices[index] != segmentIndices[index - 1]) {
                continue
            }
            val previous = points[index - 1]
            val current = points[index]
            if (!previous.hasCoordinates || !current.hasCoordinates) continue
            val intervalSeconds = SourceDistance.secondsBetween(previous.time, current.time) ?: continue
            if (intervalSeconds <= 0.0) continue
            val intervalMeters = Geo.distanceMeters(
                previous.lat!!, previous.lon!!, current.lat!!, current.lon!!
            )
            if (intervalMeters < MIN_MOVING_STEP_METERS) continue
            if (intervalMeters / intervalSeconds > MAX_PLAUSIBLE_INTERVAL_SPEED) continue
            distance += intervalMeters
            seconds += intervalSeconds
        }
        return if (seconds > 0.0) distance / seconds else 0.0
    }

    fun medianMetersPerSecond(
        points: List<TrackPoint>,
        segmentIndices: IntArray? = null
    ): Double {
        val speeds = ArrayList<Double>()
        for (index in 1 until points.size) {
            if (segmentIndices != null && segmentIndices[index] != segmentIndices[index - 1]) {
                continue
            }
            val previous = points[index - 1]
            val current = points[index]
            if (!previous.hasCoordinates || !current.hasCoordinates) continue
            val intervalSeconds = SourceDistance.secondsBetween(previous.time, current.time) ?: continue
            if (intervalSeconds <= 0.0) continue
            val intervalMeters = Geo.distanceMeters(
                previous.lat!!, previous.lon!!, current.lat!!, current.lon!!
            )
            if (intervalMeters < MIN_MOVING_STEP_METERS) continue
            val speed = intervalMeters / intervalSeconds
            if (speed <= MAX_PLAUSIBLE_INTERVAL_SPEED) speeds.add(speed)
        }
        return Geo.median(speeds) ?: 0.0
    }

    fun maxMetersPerSecond(
        points: List<TrackPoint>,
        activityType: String?,
        segmentIndices: IntArray? = null
    ): Double {
        // Fixed activity limits of the reference-priority algorithm:
        // running/walking 45 km/h, cycling 100 km/h.
        val median = medianMetersPerSecond(points, segmentIndices)
        return if (factor(activityType, median) == CYCLING_FACTOR) {
            100.0 / 3.6
        } else {
            45.0 / 3.6
        }
    }
}
