package com.trackfix.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.time.Instant

/**
 * 12.12.2026 recording repaired against the corrected 8.3 km reference:
 * - the result summary covers only the corrected blocks, not the whole span;
 * - gap-boundary points and isolated near-threshold points keep source
 *   coordinates (no unexplained jumps), no speed spikes after repair;
 * - the elevation checkbox changes nothing because the reference has no ele;
 * - with pause detection no points are invented inside removed pause gaps.
 */
class Bug20261212RegressionTest {

    private fun resource(name: String): ByteArray {
        val stream = javaClass.classLoader!!.getResourceAsStream(name)
        assumeTrue("Test fixture $name is not available", stream != null)
        return stream!!.use { it.readBytes() }
    }

    private fun repair(detectPauses: Boolean = false, fillElevation: Boolean = true): ProcessResult =
        FixEngine.process(
            originalBytes = resource("bug_20261212_source.fit"),
            originalName = "2026-12-12 i221562828.fit",
            referenceBytes = resource("bug_20261212_reference.gpx"),
            settings = FixSettings(
                maxDeviationMeters = 10.0,
                fillMissingElevation = fillElevation,
                followReference = false,
                detectPauses = detectPauses
            )
        )

    @Test
    fun normalRepairHasSmallCorrectionSummaryAndNoBoundaryJumps() {
        val source = FixEngine.parseTrackFile(resource("bug_20261212_source.fit"))
        val result = repair()
        val output = GpxCodec.parse(result.outputBytes)

        assertEquals(2226, output.points.size)
        assertEquals(284, result.stats.missingCoordinates)
        assertEquals(0, result.stats.insertedPoints)
        assertTrue("unexpected warnings ${result.warnings}", result.warnings.isEmpty())
        assertTrue(
            "fixed ${result.stats.fixedCoordinates}",
            result.stats.fixedCoordinates in 1..449
        )
        assertEquals(94.0, result.correctionDurationSeconds, 1.0)
        assertEquals(317.2, result.correctionDistanceMeters, 2.0)
        assertEquals(0, result.qualityAfter.spikes.runs)
        assertEquals(0, result.qualityAfter.gaps.runs)

        val sourceByTime = source.points.associateBy { it.time }
        val outputByTime = output.points.associateBy { it.time }
        val times = listOf(
            "2026-12-12T06:24:08Z", "2026-12-12T06:24:09Z", "2026-12-12T06:24:10Z",
            "2026-12-12T06:31:32Z", "2026-12-12T06:31:33Z", "2026-12-12T06:31:34Z",
            "2026-12-12T06:31:35Z", "2026-12-12T06:27:57Z", "2026-12-12T06:27:58Z",
            "2026-12-12T06:27:59Z"
        )
        for (iso in times) {
            val instant = Instant.parse(iso)
            val a = sourceByTime[instant] ?: error("source point $iso missing")
            val b = outputByTime[instant] ?: error("output point $iso missing")
            val shift = Geo.distanceMeters(a.lat!!, a.lon!!, b.lat!!, b.lon!!)
            assertTrue("point $iso shifted by $shift m", shift < 0.5)
        }

        val withoutElevation = repair(fillElevation = false)
        assertTrue(
            "elevation checkbox must not change a reference without ele",
            result.outputBytes.contentEquals(withoutElevation.outputBytes)
        )
    }

    @Test
    fun pausesDoNotAddPointsInsideRemovedGaps() {
        val result = repair(detectPauses = true)
        val output = GpxCodec.parse(result.outputBytes)

        assertEquals(408, result.stats.pausePointsExcluded)
        assertEquals(0, result.stats.insertedPoints)
        assertEquals(2226 - 408, result.stats.totalPoints)
        assertEquals(2226 - 408, output.points.size)
        assertTrue("unexpected warnings ${result.warnings}", result.warnings.isEmpty())
        assertEquals(40.0, result.correctionDurationSeconds, 1.0)
        assertEquals(136.4, result.correctionDistanceMeters, 2.0)
    }
}
