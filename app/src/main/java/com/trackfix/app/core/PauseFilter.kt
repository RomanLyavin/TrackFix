package com.trackfix.app.core

/**
 * Pause detection for recorded tracks.
 *
 * A point is treated as a pause only when the file actually contains cadence
 * data and the cadence at that point is unusable: missing, the FIT "invalid"
 * sentinel (255) or zero. Watches stop updating cadence while paused and often
 * keep writing a stale speed value, so speed is not required to be invalid.
 *
 * Callers drop the pause points, so every interval that touches a pause point
 * is excluded from the calculations as well.
 */
object PauseFilter {
    const val INVALID_CADENCE = 255

    fun hasCadence(points: List<TrackPoint>): Boolean =
        points.any { point ->
            val cadence = point.cadence
            cadence != null && cadence != INVALID_CADENCE && cadence > 0
        }

    fun isPause(point: TrackPoint): Boolean = isBadCadence(point.cadence)

    /**
     * Points to drop. The whole mask stays false when the file has no cadence
     * data at all, because then there is nothing to distinguish a pause from a
     * missing sensor.
     */
    fun pauseMask(points: List<TrackPoint>): BooleanArray {
        val mask = BooleanArray(points.size)
        if (!hasCadence(points)) return mask
        // Only runs between the first and the last valid cadence reading are
        // pauses. A missing sensor at the very start or end of a recording
        // must not cut the track.
        val first = points.indexOfFirst { isGoodCadence(it.cadence) }
        val last = points.indexOfLast { isGoodCadence(it.cadence) }
        if (first < 0 || last <= first) return mask
        for (index in first..last) {
            mask[index] = isPause(points[index])
        }
        return mask
    }

    /**
     * Seconds of intervals that touch a pause point. They are removed from the
     * elapsed time so the summary can show the moving time.
     */
    fun pauseSeconds(points: List<TrackPoint>, mask: BooleanArray): Long {
        var seconds = 0.0
        for (index in 1 until points.size) {
            if (!mask[index - 1] && !mask[index]) continue
            val first = points[index - 1].time ?: continue
            val second = points[index].time ?: continue
            val delta = java.time.Duration.between(first, second).toMillis() / 1000.0
            if (delta > 0.0) seconds += delta
        }
        return Math.round(seconds)
    }

    private fun isBadCadence(cadence: Int?): Boolean =
        cadence == null || cadence == INVALID_CADENCE || cadence <= 0

    private fun isGoodCadence(cadence: Int?): Boolean =
        cadence != null && cadence != INVALID_CADENCE && cadence > 0
}
