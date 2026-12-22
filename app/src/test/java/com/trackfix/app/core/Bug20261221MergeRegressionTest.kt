package com.trackfix.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test

/**
 * Regression for the 21.12.2026 merge report: merging the two fixed GPX
 * tracks (0946 and 1732) must keep every gpxtpx namespace declared and the
 * resulting GPX valid XML. The website merge lost xmlns:gpxtpx, so XML
 * parsers rejected the file and intervals.icu answered "Invalid 'gpx' input".
 */
class Bug20261221MergeRegressionTest {

    private fun resource(name: String): ByteArray {
        val stream = javaClass.classLoader!!.getResourceAsStream(name)
        assumeTrue("Test fixture $name is not available", stream != null)
        return stream!!.use { it.readBytes() }
    }

    @Test
    fun mergedFixed2121TracksKeepGpxtpxNamespaceAndAllPoints() {
        val gpxtpxUri = "http://www.garmin.com/xmlschemas/TrackPointExtension/v2"
        val a = resource("bug_20261221_0946_fixed.gpx")
        val b = resource("bug_20261221_1732_fixed.gpx")
        val inputA = GpxCodec.parse(a)
        val inputB = GpxCodec.parse(b)
        assertEquals(1915, inputA.points.size)
        assertEquals(2099, inputB.points.size)
        assertEquals(10, inputA.points.map { it.segmentIndex }.distinct().size)
        assertEquals(7, inputB.points.map { it.segmentIndex }.distinct().size)

        val result = MergeEngine.merge(
            listOf(
                MergeItem("SuperCycle-ride-20261221-0946_fixed.gpx", a),
                MergeItem("SuperCycle-ride-20261221-1732_fixed.gpx", b)
            )
        )
        assertEquals(2, result.inputSourceCount)
        assertEquals(2, result.contributedSources)
        assertEquals(4014, result.totalPoints)
        assertEquals(0, result.trimmedPoints)
        assertEquals(17, result.segmentCount)
        assertTrue(result.skippedSources.isEmpty())
        assertEquals("SuperCycle-ride-20261221-0946_fixed_merged.gpx", result.suggestedName)

        // Strict JVM XML parsing (DocumentBuilder) fails on an unbound prefix.
        val output = GpxCodec.parse(result.outputBytes)
        assertEquals(4014, output.points.size)
        assertEquals(17, output.points.map { it.segmentIndex }.distinct().size)
        assertEquals(inputA.points.first().time, output.points.first().time)
        assertEquals(inputB.points.last().time, output.points.last().time)

        val root = output.document.documentElement
        assertEquals("gpx", GpxCodec.localName(root))
        assertEquals("http://www.topografix.com/GPX/1/1", root.namespaceURI)
        val xmlnsNamespace = "http://www.w3.org/2000/xmlns/"
        assertEquals(gpxtpxUri, root.getAttributeNS(xmlnsNamespace, "gpxtpx"))

        val text = String(result.outputBytes, Charsets.UTF_8)
        assertTrue(text.contains("xmlns:gpxtpx=\"$gpxtpxUri\""))

        // Sensor extensions from both sources survive with the bound prefix.
        val firstHr = output.points.first().element
            .getElementsByTagNameNS(gpxtpxUri, "hr")
        assertTrue(firstHr.length > 0)
        assertNotNull(firstHr.item(0).textContent)

        val secondSourceFirstHr = output.points[1915].element
            .getElementsByTagNameNS(gpxtpxUri, "hr")
        assertTrue(secondSourceFirstHr.length > 0)
        assertNotNull(secondSourceFirstHr.item(0).textContent)

        // Reversed selection order still merges chronologically into valid GPX.
        val reversed = MergeEngine.merge(
            listOf(
                MergeItem("SuperCycle-ride-20261221-1732_fixed.gpx", b),
                MergeItem("SuperCycle-ride-20261221-0946_fixed.gpx", a)
            )
        )
        val reversedOutput = GpxCodec.parse(reversed.outputBytes)
        assertEquals(4014, reversedOutput.points.size)
        assertEquals(inputA.points.first().time, reversedOutput.points.first().time)
        assertEquals(inputB.points.last().time, reversedOutput.points.last().time)
    }
}
