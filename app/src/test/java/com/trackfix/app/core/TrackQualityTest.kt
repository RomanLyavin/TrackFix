package com.trackfix.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

class TrackQualityTest {

    private val start = Instant.parse("2026-01-01T10:00:00Z")

    private fun point(
        index: Int,
        lat: Double? = 55.0,
        lon: Double? = 37.0,
        secondsStep: Long = 10
    ): TrackPoint = TrackPoint(
        lat = lat,
        lon = lon,
        ele = null,
        time = start.plusSeconds(index * secondsStep)
    )

    /**
     * A straight line of points ~[stepMeters] apart, moved by degrees that
     * approximately match the requested distance near Moscow.
     */
    private fun line(
        count: Int,
        stepMeters: Double = 20.0,
        secondsStep: Long = 10
    ): List<TrackPoint> {
        // 1 degree of latitude is ~111_132 m.
        val delta = stepMeters / 111_132.0
        return (0 until count).map { index ->
            point(index, lat = 55.0 + index * delta, secondsStep = secondsStep)
        }
    }

    @Test
    fun cleanTrackHasNoProblemSegments() {
        val report = TrackQuality.analyze(line(10))

        assertTrue(report.isClean)
        assertEquals(0, report.totalRuns)
        assertEquals(0.0, report.totalMeters, 1e-9)
        assertEquals(0L, report.totalSeconds)
    }

    @Test
    fun longRecordingGapIsReportedInMetersAndSeconds() {
        val points = listOf(
            point(0, lat = 55.0),
            point(1, lat = 55.001, secondsStep = 60)
        )

        val report = TrackQuality.analyze(points)

        assertEquals(1, report.gaps.runs)
        assertEquals(60L, report.gaps.seconds)
        assertEquals(111.0, report.gaps.meters, 5.0)
        assertTrue(report.totalMeters > 0.0)
    }

    @Test
    fun speedSpikeIsReportedSeparatelyFromAGap() {
        // Four normal 10-second intervals at ~2 m/s, then one 400 m jump.
        val points = line(5).toMutableList()
        points[4] = point(4, lat = 55.0036)

        val report = TrackQuality.analyze(points)

        assertEquals(1, report.spikes.runs)
        assertTrue("spike length is reported", report.spikes.meters > 0.0)
        assertEquals(10L, report.spikes.seconds)
    }

    @Test
    fun pauseIsNotCountedAsAGap() {
        val points = listOf(
            point(0),
            point(1, secondsStep = 60),
            point(2, secondsStep = 60)
        )

        val report = TrackQuality.analyze(points)

        assertEquals(1, report.pauses.runs)
        assertEquals(120L, report.pauses.seconds)
        assertEquals(0.0, report.pauses.meters, 1e-9)
        assertTrue(report.gaps.isClean)
    }

    @Test
    fun missingCoordinatesBecomeNoGpsSegment() {
        val points = listOf(
            point(0),
            point(1, lat = null, lon = null),
            point(2, lat = null, lon = null)
        )

        val report = TrackQuality.analyze(points)

        assertEquals(1, report.noGps.runs)
        assertEquals(20L, report.noGps.seconds)
        assertEquals(0.0, report.noGps.meters, 1e-9)
    }

    @Test
    fun segmentBoundaryIsNotTreatedAsAGap() {
        val points = listOf(
            point(0),
            point(1, secondsStep = 300)
        )
        val segments = intArrayOf(0, 1)

        val report = TrackQuality.analyze(points, segments)

        assertTrue(report.gaps.isClean)
        assertTrue(report.isClean)
    }

    @Test
    fun categoriesAreExclusiveAndTotalsAddUp() {
        val points = line(4).toMutableList()
        points.add(3, point(9, lat = null, lon = null))
        val report = TrackQuality.analyze(points)

        assertFalse(report.isClean)
        assertEquals(
            report.gaps.runs + report.spikes.runs + report.pauses.runs + report.noGps.runs,
            report.totalRuns
        )
    }
}
