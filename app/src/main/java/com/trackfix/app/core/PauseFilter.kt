package com.trackfix.app.core

/**
 * Pause detection for recorded tracks.
 *
 * A point is treated as a pause only when the file actually contains cadence
 * data and both the speed and the cadence at that point are unusable: missing,
 * the FIT "invalid" sentinels (65535 for speed, 255 for cadence) or zero.
 *
 * Callers drop the pause points, so every interval that touches a pause point
 * is excluded from the calculations as well.
 */
object PauseFilter {
    const val INVALID_CADENCE = 255
    const val INVALID_SPEED_METERS_PER_SECOND = 65.0

    fun hasCadence(points: List<TrackPoint>): Boolean =
        points.any { point ->
            val cadence = point.cadence
            cadence != null && cadence != INVALID_CADENCE && cadence > 0
        }

    fun isPause(point: TrackPoint): Boolean =
        isBadCadence(point.cadence) && isBadSpeed(point.speedMetersPerSecond)

    /**
     * Points to drop. The whole mask stays false when the file has no cadence
     * data at all, because then there is nothing to distinguish a pause from a
     * missing sensor.
     */
    fun pauseMask(points: List<TrackPoint>): BooleanArray {
        val mask = BooleanArray(points.size)
        if (!hasCadence(points)) return mask
        for (index in points.indices) {
            mask[index] = isPause(points[index])
        }
        return mask
    }

    private fun isBadCadence(cadence: Int?): Boolean =
        cadence == null || cadence == INVALID_CADENCE || cadence <= 0

    private fun isBadSpeed(speed: Double?): Boolean =
        speed == null || !speed.isFinite() || speed <= 0.0 ||
            speed >= INVALID_SPEED_METERS_PER_SECOND
}
