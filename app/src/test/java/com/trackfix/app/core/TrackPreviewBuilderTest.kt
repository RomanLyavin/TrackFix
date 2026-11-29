package com.trackfix.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TrackPreviewBuilderTest {

    private fun point(
        index: Int,
        lat: Double?,
        lon: Double?,
        segment: Int = 0,
        source: Int = 0
    ) = TrackPreviewSourcePoint(
        lat = lat,
        lon = lon,
        segmentIndex = segment,
        sourceIndex = source,
        index = index
    )

    @Test
    fun buildsOvalShapeWithBounds() {
        val points = listOf(
            point(0, 55.0, 37.0),
            point(1, 55.0, 37.001),
            point(2, 55.001, 37.001),
            point(3, 55.001, 37.0),
            point(4, 55.0, 37.0)
        )
        val preview = TrackPreviewBuilder.build(points)
        assertNotNull(preview)
        assertEquals(5, preview!!.totalPoints)
        assertEquals(5, preview.points.size)
        assertEquals(55.0, preview.minY, 1e-9)
        assertEquals(55.001, preview.maxY, 1e-9)
        assertTrue(preview.maxX > preview.minX)
    }

    @Test
    fun rejectsTracksWithoutValidCoordinates() {
        val preview = TrackPreviewBuilder.build(
            listOf(
                point(0, null, null),
                point(1, 0.0, 0.0),
                point(2, Double.NaN, 37.0)
            )
        )
        assertEquals(null, preview)
    }

    @Test
    fun keepsSegmentBreaksSeparate() {
        val preview = TrackPreviewBuilder.build(
            listOf(
                point(0, 55.0, 37.0, segment = 0),
                point(1, 55.001, 37.001, segment = 0),
                point(2, 55.002, 37.002, segment = 1),
                point(3, 55.003, 37.003, segment = 1)
            )
        )
        assertNotNull(preview)
        assertEquals(listOf(0, 0, 1, 1), preview!!.points.map { it.segmentIndex })
    }

    @Test
    fun samplesLongTracksButKeepsFirstAndLast() {
        val points = (0 until 3000).map { i ->
            point(i, 55.0 + (i % 100) * 0.00001, 37.0 + i * 0.000001)
        }
        val preview = TrackPreviewBuilder.build(points)
        assertNotNull(preview)
        assertTrue(preview!!.points.size <= 2500)
        assertEquals(0, preview.points.first().index)
        assertEquals(2999, preview.points.last().index)
    }

    @Test
    fun marksChangedPointsOnlyInTheFirstSource() {
        val preview = TrackPreviewBuilder.build(
            listOf(
                point(0, 55.0, 37.0, source = 0),
                point(1, 55.001, 37.001, source = 0),
                point(2, 55.002, 37.002, source = 1)
            ),
            changedIndices = setOf(1, 2)
        )
        assertNotNull(preview)
        assertFalse(preview!!.points[0].changed)
        assertTrue(preview.points[1].changed)
        assertFalse(preview.points[2].changed)
    }

    @Test
    fun parsesGpxBytesForPreviews() {
        val gpx = """
            <gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">
              <trk><name>oval</name><trkseg>
                <trkpt lat="55.0" lon="37.0"><time>2026-01-01T10:00:00Z</time></trkpt>
                <trkpt lat="55.0" lon="37.001"><time>2026-01-01T10:00:10Z</time></trkpt>
                <trkpt lat="55.001" lon="37.001"><time>2026-01-01T10:00:20Z</time></trkpt>
              </trkseg></trk>
            </gpx>
        """.trimIndent()
        val preview = TrackPreviewBuilder.fromBytes(gpx.toByteArray())
        assertNotNull(preview)
        assertEquals(3, preview!!.totalPoints)
        assertEquals(3, preview.points.size)
    }
}
