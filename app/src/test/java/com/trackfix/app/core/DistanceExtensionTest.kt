package com.trackfix.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DistanceExtensionTest {

    private val settings = FixSettings(30.0, fillMissingElevation = false)

    private fun gpx(points: List<Triple<Double, Double, Double>>): ByteArray {
        val xml = StringBuilder()
        xml.append("""<?xml version="1.0" encoding="UTF-8"?>""")
        xml.append("""<gpx version="1.1" creator="test" xmlns="http://www.topografix.com/GPX/1/1">""")
        xml.append("<trk><trkseg>")
        points.forEachIndexed { index, point ->
            val lat = if (point.first.isFinite()) point.first.toString() else ""
            val lon = if (point.second.isFinite()) point.second.toString() else ""
            xml.append("<trkpt lat=\"").append(lat)
                .append("\" lon=\"").append(lon).append("\">")
            xml.append("<time>2026-01-01T10:00:")
                .append("%02d".format(index * 10))
                .append("Z</time>")
            xml.append("<extensions><distance>")
                .append(point.third)
                .append("</distance></extensions>")
            xml.append("</trkpt>")
        }
        xml.append("</trkseg></trk></gpx>")
        return xml.toString().toByteArray()
    }

    private fun distanceCount(file: GpxFile): Int =
        file.points.sumOf { it.element.getElementsByTagNameNS("*", "distance").length }

    @Test
    fun staleDistanceIsRemovedWhenCoordinatesChange() {
        val reference = gpx(
            listOf(
                Triple(45.0, 39.0, 0.0),
                Triple(45.0, 39.0005, 50.0),
                Triple(45.0, 39.001, 100.0)
            )
        )
        val original = gpx(
            listOf(
                Triple(45.0, 39.0, 0.0),
                Triple(Double.NaN, Double.NaN, 50.0),
                Triple(45.0, 39.001, 100.0)
            )
        )

        val result = FixEngine.process(original, "track.gpx", reference, settings)

        assertTrue("the missing point must be repaired", result.stats.fixedCoordinates > 0)
        assertEquals(0, distanceCount(GpxCodec.parse(result.outputBytes)))
    }

    @Test
    fun cleanTrackKeepsItsDistanceExtensions() {
        val source = gpx(
            listOf(
                Triple(45.0, 39.0, 0.0),
                Triple(45.0, 39.0005, 50.0),
                Triple(45.0, 39.001, 100.0)
            )
        )

        val result = FixEngine.process(source, "track.gpx", source, settings)

        assertEquals(0, result.stats.fixedCoordinates)
        assertEquals(3, distanceCount(GpxCodec.parse(result.outputBytes)))
    }
}
