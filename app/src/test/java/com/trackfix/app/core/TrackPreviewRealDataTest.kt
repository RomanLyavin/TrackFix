package com.trackfix.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Assume.assumeTrue
import org.junit.Test

/**
 * Three preview scenarios on real files: a normal FIT recording, a closed
 * stadium loop, and a broken file. Previewing must never affect the fix.
 */
class TrackPreviewRealDataTest {

    private fun resource(name: String): ByteArray {
        val stream = javaClass.classLoader!!.getResourceAsStream(name)
        assumeTrue("Test fixture $name is not available", stream != null)
        return stream!!.use { it.readBytes() }
    }

    @Test
    fun previewIsBuiltFromRealFitSource() {
        val bytes = resource("supercycle_broken.fit")
        val preview = TrackPreviewBuilder.fromBytes(bytes)
        assertNotNull(preview)
        assertEquals(2119, preview!!.totalPoints)
        assertTrue(preview.points.isNotEmpty())
        assertTrue(preview.maxX > preview.minX)
        assertTrue(preview.maxY > preview.minY)
    }

    @Test
    fun previewIsBuiltFromClosedLoopReference() {
        val bytes = resource("fix_20261110_reference.gpx")
        val preview = TrackPreviewBuilder.fromReferenceBytes(bytes)
        assertNotNull(preview)
        assertTrue(preview!!.totalPoints > 100)
        assertTrue(preview.points.isNotEmpty())
        val segments = preview.points.map { it.segmentIndex }.distinct()
        assertTrue("closed loop must keep its segments", segments.isNotEmpty())
    }

    @Test
    fun fixResultPreviewHighlightsChangedCoordinatesWithoutChangingTheFix() {
        val source = resource("supercycle_broken.fit")
        val reference = resource("supercycle_reference.fit")
        val result = FixEngine.process(
            originalBytes = source,
            originalName = "SuperCycle-ride-20261103-1746.fit",
            referenceBytes = reference,
            settings = FixSettings(30.0, fillMissingElevation = true)
        )
        assertEquals(2119 + result.stats.insertedPoints, result.stats.totalPoints)

        val preview = TrackPreviewBuilder.fromFixResult(source, result.outputBytes)
        assertNotNull(preview)
        assertEquals(result.stats.totalPoints, preview!!.totalPoints)
        val changedInPreview = preview.points.count { it.changed }
        val before = FixEngine.parseTrackFile(source).points
        val after = FixEngine.parseTrackFile(result.outputBytes).points
        val expectedChangedAt = BooleanArray(after.size)
        var sourceIndex = 0
        for (i in after.indices) {
            if (sourceIndex >= before.size) break
            val original = before[sourceIndex]
            val current = after[i]
            if (original.time != current.time) continue
            expectedChangedAt[i] = original.lat != current.lat || original.lon != current.lon
            sourceIndex++
        }
        assertEquals("all source points are present in order", before.size, sourceIndex)
        assertTrue("repaired points must be highlighted", changedInPreview > 0)
        assertTrue("coordinates actually changed", expectedChangedAt.any { it })
        val mismatches = preview.points.count { sampled ->
            sampled.changed != expectedChangedAt[sampled.index]
        }
        assertEquals(0, mismatches)
    }

    @Test
    fun invalidFileHasNoPreview() {
        try {
            TrackPreviewBuilder.fromBytes("this is not a GPX or FIT file".toByteArray())
            fail("invalid file must not produce a preview")
        } catch (e: GpxException) {
            assertNotNull(e.message)
        }
    }
}
