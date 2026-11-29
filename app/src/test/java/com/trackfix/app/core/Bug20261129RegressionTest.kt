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

        assertEquals(5270, result.stats.totalPoints)
        assertEquals(5270, output.points.size)
        assertEquals(sourceTimes, output.points.mapNotNull { it.time })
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
    }

    @Test
    fun normalRepairKeepsTheRecordedDistance() {
        val sourceTimes = GpxCodec.parse(resource("bug_20261129_source.gpx"))
            .points.mapNotNull { it.time }
        val result = repair(followReference = false)
        val output = GpxCodec.parse(result.outputBytes)

        assertEquals(5270, result.stats.totalPoints)
        assertEquals(5270, output.points.size)
        assertEquals(sourceTimes, output.points.mapNotNull { it.time })
        assertTrue(
            "normal distance ${result.stats.distanceAfter} must stay below the reference",
            result.stats.distanceAfter < result.referenceLengthMeters * 0.85
        )
    }
}
