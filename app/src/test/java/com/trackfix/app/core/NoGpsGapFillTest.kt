package com.trackfix.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.w3c.dom.Element
import java.io.File
import java.time.Instant

/**
 * Regression for a FIT recording without GPS that contains long gaps between
 * records.
 *
 * The recorded points carry sensor readings (speed/heart rate/cadence) and
 * must be reconstructed along the reference route. The gaps themselves have
 * no readings at all: they are removed instead of being filled with synthetic
 * sensor-less points, and the output is split into segments so no chord is
 * drawn across a gap. The reported distance must match the geometry that is
 * actually written to the output GPX (without gaps).
 */
class NoGpsGapFillTest {

    private fun resource(name: String): ByteArray {
        val stream = javaClass.classLoader!!.getResourceAsStream(name)
        assumeTrue("Test fixture $name is not available", stream != null)
        return stream!!.use { it.readBytes() }
    }

    private fun extensionValue(element: Element, tag: String): String? {
        val nodes = element.getElementsByTagNameNS("*", tag)
        return if (nodes.length > 0) nodes.item(0).textContent else null
    }

    @Test
    fun gapsWithoutReadingsAreRemovedAndRecordedPointsAreReconstructed() {
        val sourceBytes = resource("no_gps_gap_source.fit")
        val referenceBytes = resource("no_gps_gap_reference.gpx")

        val result = FixEngine.process(
            sourceBytes,
            "i206833920.fit",
            referenceBytes,
            FixSettings(30.0, fillMissingElevation = true)
        )

        val output = GpxCodec.parse(result.outputBytes)
        val outputFile = File("build/test-output/i206833920-fixed.gpx")
        outputFile.parentFile?.mkdirs()
        outputFile.writeBytes(result.outputBytes)

        val source = FitCodec.toGpx(FitCodec.parse(sourceBytes))
        assertEquals("no synthetic points in sensor-less gaps", 0, result.stats.insertedPoints)
        assertEquals(528, result.stats.reconstructedCoordinates)
        assertEquals(528, result.stats.totalPoints)
        assertEquals(528, output.points.size)
        assertTrue(output.points.all { Geo.isValidCoordinate(it.lat, it.lon) })

        val referenceFile = GpxCodec.parse(referenceBytes, reference = true)
        val reference = ReferencePath(GpxCodec.referencePaths(referenceFile))
        val referenceLength = reference.paths.maxByOrNull { it.totalLength }!!.totalLength

        // Two long unrecorded gaps split the output into three segments.
        val segmentCount = output.points.map { it.segmentIndex }.distinct().size
        assertEquals(3, segmentCount)

        var segmentDistance = 0.0
        var maxStep = 0.0
        for (index in 1 until output.points.size) {
            val previous = output.points[index - 1]
            val current = output.points[index]
            if (previous.segmentIndex != current.segmentIndex) continue
            val step = Geo.distanceMeters(
                previous.lat!!, previous.lon!!, current.lat!!, current.lon!!
            )
            segmentDistance += step
            maxStep = maxOf(maxStep, step)
        }
        assertEquals(segmentDistance, result.stats.distanceAfter, 0.05)
        assertTrue("max step inside a segment $maxStep m", maxStep < 50.0)
        assertTrue(
            "distance $segmentDistance must cover the recorded sections ($referenceLength)",
            segmentDistance > referenceLength * 0.7 && segmentDistance < referenceLength * 0.95
        )

        assertEquals(Instant.parse("2026-11-07T06:00:50Z"), output.points.first().time)
        assertEquals(Instant.parse("2026-11-07T06:47:24Z"), output.points.last().time)

        // All reconstructed points lie on the reference route.
        for (point in output.points) {
            val projection = reference.nearest(point.lat!!, point.lon!!, 5.0)
            assertTrue(
                "point ${point.time} is not on the reference route",
                projection != null && projection.distance < 1.0
            )
        }

        // Original points stay in order and keep their time and sensors.
        for (index in source.points.indices) {
            val before = source.points[index]
            val after = output.points[index]
            assertEquals(before.time, after.time)
            assertEquals(before.cadence, after.cadence)
            assertEquals(
                extensionValue(before.element, "hr"),
                extensionValue(after.element, "hr")
            )
        }

        // The stale cumulative distance from FIT must not survive.
        for (point in output.points) {
            assertEquals(
                0,
                point.element.getElementsByTagNameNS("*", "distance").length
            )
            assertEquals(0, point.element.getElementsByTagName("distance").length)
        }
    }
}
