package com.trackfix.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

class PauseFilterTest {

    private val start = Instant.parse("2026-01-01T10:00:00Z")

    private fun point(
        second: Long,
        speed: Double? = null,
        cadence: Int? = null
    ) = TrackPoint(
        lat = 45.0 + second * 0.0001,
        lon = 39.0,
        ele = 100.0,
        time = start.plusSeconds(second),
        speedMetersPerSecond = speed,
        cadence = cadence
    )

    @Test
    fun fileWithoutCadenceNeverHasPauses() {
        val points = listOf(
            point(0, speed = 65.535),
            point(1, speed = null),
            point(2, speed = 0.0)
        )
        assertFalse(PauseFilter.hasCadence(points))
        assertTrue(PauseFilter.pauseMask(points).none { it })
    }

    @Test
    fun pauseIsDecidedByCadenceWhenTheFileHasCadence() {
        val points = listOf(
            point(0, speed = 3.0, cadence = 85),
            point(1, speed = null, cadence = 255),
            point(2, speed = 65.535, cadence = null),
            point(3, speed = 0.0, cadence = 0),
            point(4, speed = 3.0, cadence = 255),
            point(5, speed = null, cadence = 85)
        )
        val mask = PauseFilter.pauseMask(points)
        assertEquals(
            listOf(false, true, true, true, true, false),
            mask.toList()
        )
        // Intervals that touch a pause point: 0-1, 1-2, 2-3, 3-4, 4-5.
        assertEquals(5L, PauseFilter.pauseSeconds(points, mask))
    }

    @Test
    fun removePointsDropsPauseElementsAndReindexes() {
        val xml = """
            <?xml version="1.0"?>
            <gpx xmlns="http://www.topografix.com/GPX/1/1" version="1.1">
              <trk><trkseg>
                <trkpt lat="45.0" lon="39.0"><time>2026-01-01T10:00:00Z</time><extensions><speed>3.0</speed><cad>85</cad></extensions></trkpt>
                <trkpt lat="45.001" lon="39.0"><time>2026-01-01T10:00:05Z</time><extensions><speed>65.535</speed><cad>255</cad></extensions></trkpt>
                <trkpt lat="45.002" lon="39.0"><time>2026-01-01T10:00:10Z</time><extensions><speed>3.0</speed><cad>85</cad></extensions></trkpt>
              </trkseg></trk>
            </gpx>
        """.trimIndent().toByteArray()
        val file = GpxCodec.parse(xml)
        val mask = PauseFilter.pauseMask(file.trackPoints())
        assertEquals(listOf(false, true, false), mask.toList())

        val filtered = GpxCodec.removePoints(file, mask)
        assertEquals(2, filtered.points.size)
        assertEquals(listOf(0, 1), filtered.points.map { it.index })

        val output = String(GpxCodec.serialize(filtered))
        assertFalse(output.contains("10:00:05"))
        assertTrue(output.contains("10:00:10"))
    }
}
