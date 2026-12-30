package com.trackfix.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The 29.11.2026 GPX recording has three long intervals without points.
 * Follow-reference mode must not turn an unrecorded 3.2 km stretch into one
 * chord across the reference; the finished track must cover the whole route.
 */
class Bug20261129RegressionTest {

    private fun resource(name: String): ByteArray {
        val stream = javaClass.classLoader!!.getResourceAsStream(name)
            ?: throw AssertionError("Test fixture $name is not available")
        return stream.use { it.readBytes() }
    }

    private fun repair(followReference: Boolean): ProcessResult = FixEngine.process(
        originalBytes = resource("bug_20261129_source.gpx"),
        originalName = "bug_20261129_source.gpx",
        referenceBytes = resource("bug_20261129_reference.gpx"),
        settings = FixSettings(
            30.0,
            fillMissingElevation = false,
            followReference = followReference
        )
    )

    @Test
    fun followReferenceCoversTheWholeReferenceDespiteGpsGaps() {
        val sourceTimes = GpxCodec.parse(resource("bug_20261129_source.gpx"))
            .points.mapNotNull { it.time }
        val result = repair(followReference = true)
        val output = GpxCodec.parse(result.outputBytes)

        assertEquals(5270 + result.stats.insertedPoints, result.stats.totalPoints)
        assertEquals(result.stats.totalPoints, output.points.size)
        assertTrue("long gaps get intermediate points", result.stats.insertedPoints > 0)
        assertPreservedTimes(sourceTimes, output)
        assertEquals(0, result.stats.unresolvedPoints)
        assertEquals(24812.090058276273, result.referenceLengthMeters, 0.01)

        assertTrue(
            "distance ${result.stats.distanceAfter} must cover reference ${result.referenceLengthMeters}",
            result.stats.distanceAfter >= result.referenceLengthMeters * 0.95 &&
                result.stats.distanceAfter <= result.referenceLengthMeters * 1.05
        )
        var maxStep = 0.0
        for (index in 1 until output.points.size) {
            val previous = output.points[index - 1]
            val current = output.points[index]
            maxStep = maxOf(
                maxStep,
                Geo.distanceMeters(previous.lat!!, previous.lon!!, current.lat!!, current.lon!!)
            )
        }
        assertTrue("max step $maxStep m must not bridge a whole GPS gap", maxStep < 50.0)
        assertSpeedsWithin45(output)
    }

    @Test
    fun normalRepairRemovesUnrecordedGapsInsteadOfInventingPoints() {
        val sourceTimes = GpxCodec.parse(resource("bug_20261129_source.gpx"))
            .points.mapNotNull { it.time }
        val result = repair(followReference = false)
        val output = GpxCodec.parse(result.outputBytes)

        // A sensor-bearing track must not get synthetic sensor-less points:
        // unrecorded gaps are removed and the output is split into segments.
        assertEquals(0, result.stats.insertedPoints)
        assertEquals(5270, result.stats.totalPoints)
        assertEquals(result.stats.totalPoints, output.points.size)
        assertPreservedTimes(sourceTimes, output)
        assertTrue(
            "gaps split the track into segments",
            output.points.map { it.segmentIndex }.distinct().size > 1
        )
        var segmentDistance = 0.0
        for (index in 1 until output.points.size) {
            val previous = output.points[index - 1]
            val current = output.points[index]
            if (previous.segmentIndex != current.segmentIndex) continue
            segmentDistance += Geo.distanceMeters(
                previous.lat!!, previous.lon!!, current.lat!!, current.lon!!
            )
        }
        assertEquals(result.stats.distanceAfter, segmentDistance, 1.0)
        assertTrue(
            "normal distance ${result.stats.distanceAfter} excludes removed gaps",
            result.stats.distanceAfter < result.referenceLengthMeters * 0.8
        )
        assertSpeedsWithin45(output)
    }

    private fun assertPreservedTimes(sourceTimes: List<java.time.Instant>, output: GpxFile) {
        val outputTimes = output.points.mapNotNull { it.time }
        var cursor = 0
        for (time in sourceTimes) {
            var found = -1
            for (index in cursor until outputTimes.size) {
                if (outputTimes[index] == time) { found = index; break }
            }
            assertTrue("source time $time must be preserved in order", found >= 0)
            cursor = found + 1
        }
    }

    private fun assertSpeedsWithin45(output: GpxFile) {
        for (index in 1 until output.points.size) {
            val previous = output.points[index - 1]
            val current = output.points[index]
            if (previous.segmentIndex != current.segmentIndex) continue
            val seconds = SourceDistance.secondsBetween(previous.time, current.time) ?: continue
            if (seconds <= 0.0) continue
            val meters = Geo.distanceMeters(previous.lat!!, previous.lon!!, current.lat!!, current.lon!!)
            assertTrue("speed ${meters / seconds * 3.6} km/h", meters / seconds <= 45.0 / 3.6 + 1e-6)
        }
    }
}
