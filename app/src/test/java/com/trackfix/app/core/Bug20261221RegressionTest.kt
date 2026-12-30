package com.trackfix.app.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.time.Instant

/**
 * Regression for the 21.12.2026 report (SuperCycle-ride-20261221-1732.fit,
 * reference "с работы домой.gpx"). The last 938 points (14:54:54–15:10:33)
 * keep frozen GPS coordinates while the recorded distance/speed keep growing.
 * With the 30 m tolerance and "elevation from reference" enabled, the repaired
 * track must cover the whole open 11.73 km reference: start at its start,
 * finish at its end and match the reference length within 50 m (it used to
 * stop at ~11.05 km, cutting off the last ~600 m).
 */
class Bug20261221RegressionTest {

    private fun resource(name: String): ByteArray {
        val stream = javaClass.classLoader!!.getResourceAsStream(name)
        assumeTrue("Test fixture $name is not available", stream != null)
        return stream!!.use { it.readBytes() }
    }

    private fun pathLength(points: List<GpxPoint>): Double {
        var total = 0.0
        for (i in 1 until points.size) {
            val a = points[i - 1]
            val b = points[i]
            total += Geo.distanceMeters(a.lat!!, a.lon!!, b.lat!!, b.lon!!)
        }
        return total
    }

    @Test
    fun frozenTailIsSpreadToTheReferenceFinishAndTheWholeRouteIsCovered() {
        val sourceBytes = resource("bug_20261221_source.fit")
        val referenceBytes = resource("bug_20261221_reference.gpx")
        val source = FixEngine.parseTrackFile(sourceBytes)
        val referenceFile = GpxCodec.parse(referenceBytes, reference = true)
        val reference = ReferencePath(GpxCodec.referencePaths(referenceFile))

        val frozenStart = 1161
        assertEquals(2099, source.points.size)
        assertEquals(Instant.parse("2026-12-21T15:10:33Z"), source.points[2098].time)
        for (i in frozenStart + 1 until source.points.size) {
            val d = Geo.distanceMeters(
                source.points[frozenStart].lat!!, source.points[frozenStart].lon!!,
                source.points[i].lat!!, source.points[i].lon!!
            )
            assertTrue("source point $i must still be frozen (moved $d m)", d <= 0.5)
        }
        assertTrue(
            "recorded distance grows during the frozen GPS tail",
            source.points[2098].cumulativeDistanceMeters!! -
                source.points[frozenStart - 1].cumulativeDistanceMeters!! > 5000.0
        )

        val result = FixEngine.process(
            originalBytes = sourceBytes,
            originalName = "SuperCycle-ride-20261221-1732.fit",
            referenceBytes = referenceBytes,
            settings = FixSettings(
                maxDeviationMeters = 30.0,
                fillMissingElevation = true,
                followReference = false,
                detectPauses = false
            )
        )
        val output = GpxCodec.parse(result.outputBytes)
        val outputLength = pathLength(output.points)
        val referenceLength = result.referenceLengthMeters

        assertEquals(2099 + result.stats.insertedPoints, output.points.size)
        assertEquals(0, result.stats.filledElevations)
        assertEquals(0, result.stats.missingCoordinates)
        assertTrue("unexpected warnings ${result.warnings}", result.warnings.isEmpty())
        assertTrue(
            "fixed coordinates ${result.stats.fixedCoordinates}",
            result.stats.fixedCoordinates in (2099 - frozenStart)..1199
        )
        assertEquals(11731.79, referenceLength, 0.1)
        assertTrue(
            "output $outputLength m vs reference $referenceLength m",
            kotlin.math.abs(outputLength - referenceLength) <= 50.0
        )

        val outputFirst = output.points.first()
        val outputLast = output.points.last()
        val referenceFirst = referenceFile.points.first()
        val referenceLast = referenceFile.points.last()
        assertTrue(
            "output must start at the reference start",
            Geo.distanceMeters(
                outputFirst.lat!!, outputFirst.lon!!,
                referenceFirst.lat!!, referenceFirst.lon!!
            ) <= 1.0
        )
        assertTrue(
            "output must end at the reference end",
            Geo.distanceMeters(
                outputLast.lat!!, outputLast.lon!!,
                referenceLast.lat!!, referenceLast.lon!!
            ) <= 1.0
        )

        // Frozen tail is spread along the reference up to its finish. Inserted
        // auto-pause points shift indices, so tail points are selected by time.
        var previousS = -1.0
        var tailChecked = 0
        val frozenTime = source.points[frozenStart].time!!
        for (point in output.points) {
            val time = point.time ?: continue
            if (time.isBefore(frozenTime)) continue
            tailChecked++
            val projection = reference.nearest(point.lat!!, point.lon!!, 5.0)
            assertNotNull("tail point $tailChecked must lie on the reference", projection)
            assertTrue(
                "tail point $tailChecked is ${projection!!.distance} m off the reference",
                projection.distance < 1.0
            )
            assertTrue(
                "tail point $tailChecked moves backwards along the reference",
                projection.s >= previousS - 0.01
            )
            previousS = projection.s
        }
        assertTrue(
            "all frozen tail points are present",
            tailChecked >= source.points.size - frozenStart
        )
        assertTrue(
            "tail finishes at $previousS m instead of $referenceLength m",
            kotlin.math.abs(previousS - referenceLength) <= 1.0
        )
        val frozenProjection = reference.nearest(
            source.points[frozenStart].lat!!, source.points[frozenStart].lon!!, 50.0
        )!!
        assertTrue(
            "the frozen tail covers too little of the reference",
            previousS - frozenProjection.s > 5000.0
        )

        // Time, order and existing elevations stay from the source (source
        // points are matched by timestamp; inserted auto-pause points are extra).
        val outputByTime = output.points.associateBy { it.time }
        for (i in source.points.indices) {
            val matched = outputByTime[source.points[i].time]
            assertNotNull("time $i is preserved", matched)
            assertEquals("time $i", source.points[i].time, matched!!.time)
            assertEquals("elevation $i", source.points[i].ele, matched.ele)
        }
    }
}
