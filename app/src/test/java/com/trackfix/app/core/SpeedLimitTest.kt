package com.trackfix.app.core

import org.junit.Assert.assertEquals
import org.junit.Test
import java.time.Instant

class SpeedLimitTest {

    private val start = Instant.parse("2026-01-01T10:00:00Z")

    private fun track(speedMetersPerSecond: Double, count: Int = 20): List<TrackPoint> {
        val step = speedMetersPerSecond * 10.0
        val delta = step / 111_132.0
        return (0 until count).map { index ->
            TrackPoint(
                lat = 55.0 + index * delta,
                lon = 37.0,
                ele = null,
                time = start.plusSeconds(index * 10L)
            )
        }
    }

    @Test
    fun runningLimitIsFortyFiveKilometersPerHour() {
        val points = track(3.0)

        assertEquals(3.0, SpeedLimit.averageMetersPerSecond(points), 0.01)
        assertEquals(45.0 / 3.6, SpeedLimit.maxMetersPerSecond(points, "Running"), 0.001)
    }

    @Test
    fun cyclingLimitIsOneHundredKilometersPerHour() {
        val points = track(5.5)

        assertEquals(100.0 / 3.6, SpeedLimit.maxMetersPerSecond(points, "Biking"), 0.001)
    }

    @Test
    fun unknownTypeUsesMedianSpeedToPickCycling() {
        val points = track(6.0)

        // 21.6 km/h is faster than a normal run, so the cycling limit wins.
        assertEquals(100.0 / 3.6, SpeedLimit.maxMetersPerSecond(points, null), 0.001)
    }

    @Test
    fun absurdSingleJumpDoesNotRaiseTheAverage() {
        val points = track(3.0).toMutableList()
        points[10] = points[10].copy(lat = points[10].lat!! + 0.01)

        // A 1.1 km jump in 10 s is sensor garbage, not a speed sample.
        assertEquals(3.0, SpeedLimit.averageMetersPerSecond(points), 0.05)
    }
}
