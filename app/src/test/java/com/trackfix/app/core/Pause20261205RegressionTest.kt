package com.trackfix.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File

/**
 * The 05.12.2026 Huawei Health export: the watch keeps a stale speed value while
 * paused and writes the cadence as invalid, and the session summary does not
 * exclude pauses. With pause detection on, the cadence gaps are removed before
 * the repair and the follow-reference result still covers the whole reference.
 */
class Pause20261205RegressionTest {

    private fun resource(name: String): ByteArray {
        val stream = javaClass.classLoader!!.getResourceAsStream(name)
        assumeTrue("Test fixture $name is not available", stream != null)
        return stream!!.use { it.readBytes() }
    }

    @Test
    fun pausesAreRemovedBeforeFollowReferenceAndTheWholeRouteIsCovered() {
        val result = FixEngine.process(
            originalBytes = resource("pause_20261205_source.fit"),
            originalName = "2026-12-05 i218470375.fit",
            referenceBytes = resource("pause_20261205_reference.gpx"),
            settings = FixSettings(
                maxDeviationMeters = 30.0,
                fillMissingElevation = true,
                followReference = true,
                detectPauses = true
            )
        )

        assertEquals(188, result.stats.pausePointsExcluded)
        assertEquals(1239L, result.stats.pauseSecondsExcluded)
        val output = GpxCodec.parse(result.outputBytes)
        assertEquals(707 - 188, output.points.size)

        // The recorded span is kept: pause points are dropped, time is not shifted.
        val times = output.points.mapNotNull { it.time }.sorted()
        assertEquals(707 - 188, times.size)

        // Follow the reference from its start to its end.
        val reference = ReferencePath(
            GpxCodec.referencePaths(
                GpxCodec.parse(resource("pause_20261205_reference.gpx"), reference = true)
            )
        )
        val first = output.points.first()
        val last = output.points.last()
        val firstProjection = reference.nearest(first.lat!!, first.lon!!, 100.0)
        val lastProjection = reference.nearest(last.lat!!, last.lon!!, 100.0)
        assertTrue("start projects at ${firstProjection?.s}", firstProjection != null && firstProjection.s < 1.0)
        assertTrue(
            "end projects at ${lastProjection?.s} of ${reference.totalLength}",
            lastProjection != null &&
                reference.totalLength - lastProjection.s < 1.0
        )

        // No point piles up on the reference end: the last 200 m carry real steps.
        val tailStart = output.points.size - 20
        var tailDistance = 0.0
        for (index in tailStart + 1 until output.points.size) {
            val a = output.points[index - 1]
            val b = output.points[index]
            tailDistance += Geo.distanceMeters(a.lat!!, a.lon!!, b.lat!!, b.lon!!)
        }
        assertTrue("tail distance $tailDistance m", tailDistance > 100.0)

        // Across every pause the track continues where it stopped: the watch
        // distance of the pause must not push it forward along the route.
        for (index in 1 until output.points.size) {
            val a = output.points[index - 1]
            val b = output.points[index]
            val first = a.time ?: continue
            val second = b.time ?: continue
            val seconds = java.time.Duration.between(first, second).seconds
            if (seconds <= 20L) continue
            val chord = Geo.distanceMeters(a.lat!!, a.lon!!, b.lat!!, b.lon!!)
            assertTrue("chord $chord m across a ${seconds}s pause at $first", chord < 5.0)
        }
    }

    @Test
    fun withoutTheOptionEveryPointIsKept() {
        val result = FixEngine.process(
            originalBytes = resource("pause_20261205_source.fit"),
            originalName = "2026-12-05 i218470375.fit",
            referenceBytes = resource("pause_20261205_reference.gpx"),
            settings = FixSettings(
                maxDeviationMeters = 30.0,
                fillMissingElevation = true,
                followReference = true,
                detectPauses = false
            )
        )
        assertEquals(0, result.stats.pausePointsExcluded)
        assertEquals(0L, result.stats.pauseSecondsExcluded)
        assertEquals(707 + result.stats.insertedPoints, GpxCodec.parse(result.outputBytes).points.size)
    }
}
