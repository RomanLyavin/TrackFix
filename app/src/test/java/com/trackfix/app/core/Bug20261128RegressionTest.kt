package com.trackfix.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The 28.11.2026 recording lost GPS for a long interval, so its sensor distance
 * is 3.6 km while the reference route is 5.3 km. Follow-reference mode must
 * align the finished track to the reference, not to the impaired source.
 */
class Bug20261128RegressionTest {

    private fun resource(name: String): ByteArray {
        val stream = javaClass.classLoader!!.getResourceAsStream(name)
            ?: throw AssertionError("Test fixture $name is not available")
        return stream.use { it.readBytes() }
    }

    private fun repair(followReference: Boolean): ProcessResult = FixEngine.process(
        originalBytes = resource("bug_20261128_source.fit"),
        originalName = "bug_20261128_source.fit",
        referenceBytes = resource("bug_20261128_reference.gpx"),
        settings = FixSettings(
            30.0,
            fillMissingElevation = false,
            followReference = followReference
        )
    )

    @Test
    fun followReferenceMatchesTheReferenceDistanceAndKeepsTheWorkoutValid() {
        val sourceTimes = FitCodec.parse(resource("bug_20261128_source.fit"))
            .records.mapNotNull { it.timestamp }
        val result = repair(followReference = true)
        val output = GpxCodec.parse(result.outputBytes)

        assertEquals(1269 + result.stats.insertedPoints, result.stats.totalPoints)
        assertEquals(result.stats.totalPoints, output.points.size)
        assertPreservedTimes(sourceTimes, output)
        assertEquals(0, result.stats.unresolvedPoints)
        assertEquals(5328.274132276553, result.referenceLengthMeters, 0.01)

        assertTrue(
            "distance ${result.stats.distanceAfter} must stay close to " +
                "reference ${result.referenceLengthMeters}",
            result.stats.distanceAfter >= result.referenceLengthMeters * 0.8 &&
                result.stats.distanceAfter <= result.referenceLengthMeters * 1.2
        )
        assertTrue("distance ${result.stats.distanceAfter}", result.stats.distanceAfter > 5000.0)

        // The reference is a closed loop. Choosing the phase by GPS proximity
        // rotates the lap: the old output started 675 m from the reference
        // start even though its total distance was correct.
        val referencePoints = GpxCodec.parse(resource("bug_20261128_reference.gpx")).points
        val firstGap = Geo.distanceMeters(
            output.points.first().lat!!, output.points.first().lon!!,
            referencePoints.first().lat!!, referencePoints.first().lon!!
        )
        val referenceLast = referencePoints.last()
        val finishGap = Geo.distanceMeters(
            output.points.last().lat!!, output.points.last().lon!!,
            referenceLast.lat!!, referenceLast.lon!!
        )
        assertTrue("start $firstGap m from the reference start", firstGap < 0.01)
        assertTrue("finish $finishGap m from the reference finish", finishGap < 0.01)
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

    @Test
    fun normalRepairAlsoWritesParseableGpx() {
        val sourceTimes = FitCodec.parse(resource("bug_20261128_source.fit"))
            .records.mapNotNull { it.timestamp }
        val result = repair(followReference = false)
        val output = GpxCodec.parse(result.outputBytes)

        assertEquals(1269 + result.stats.insertedPoints, result.stats.totalPoints)
        assertEquals(result.stats.totalPoints, output.points.size)
        assertPreservedTimes(sourceTimes, output)
    }
}
