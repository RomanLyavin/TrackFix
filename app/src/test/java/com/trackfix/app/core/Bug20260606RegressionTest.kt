package com.trackfix.app.core

import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.time.Instant

/**
 * 06.06.2026 recording repaired against the road reference.
 *
 * The reference passes the same road several times (out-and-back spurs). At
 * 07:13 the source sits on the shared road point and continues along the main
 * route, while the old tracker stayed on the earlier pass and linearly
 * interpolated progress across the skipped 2.4 km loop: ~91 km/h for several
 * seconds although the speed sensor never showed more than 58.9 km/h.
 *
 * The repaired track must stay next to the source on the main route and must
 * not be faster than the speed-sensor maximum (with the 10% sensor error
 * margin) on any 2-3 second window (and longer windows), with and without
 * pause detection.
 */
class Bug20260606RegressionTest {

    private fun resource(name: String): ByteArray {
        val stream = javaClass.classLoader!!.getResourceAsStream(name)
        assumeTrue("Test fixture $name is not available", stream != null)
        return stream!!.use { it.readBytes() }
    }

    private fun repair(detectPauses: Boolean): ProcessResult =
        FixEngine.process(
            originalBytes = resource("bug_20260606_source.fit"),
            originalName = "SuperCycle-ride-20260606-0517.fit",
            referenceBytes = resource("bug_20260606_reference.gpx"),
            settings = FixSettings(
                maxDeviationMeters = 10.0,
                fillMissingElevation = true,
                followReference = false,
                detectPauses = detectPauses
            )
        )

    private fun maxWindowSpeed(points: List<GpxPoint>, windowSeconds: Double): Double {
        val timed = points.filter { it.time != null && it.lat != null && it.lon != null }
        val cumulative = DoubleArray(timed.size)
        for (i in 1 until timed.size) {
            cumulative[i] = cumulative[i - 1] + Geo.distanceMeters(
                timed[i - 1].lat!!, timed[i - 1].lon!!, timed[i].lat!!, timed[i].lon!!
            )
        }
        var best = 0.0
        var j = 0
        for (i in timed.indices) {
            if (j < i) j = i
            val from = timed[i].time!!
            while (j + 1 < timed.size &&
                timed[j + 1].time!!.toEpochMilli() - from.toEpochMilli() <= windowSeconds * 1000
            ) {
                j++
            }
            val seconds = (timed[j].time!!.toEpochMilli() - from.toEpochMilli()) / 1000.0
            if (seconds >= windowSeconds * 0.85) {
                val speed = (cumulative[j] - cumulative[i]) / seconds
                if (speed > best) best = speed
            }
        }
        return best
    }

    @Test
    fun noSpeedSpikeAboveSensorMaximum() {
        val source = FixEngine.parseTrackFile(resource("bug_20260606_source.fit"))
        // Maximum real speed from the track's speed sensor: a sample must stay
        // within 2.5x of the local (+/-10 s) median so the stale 123 km/h
        // glitch after the 06:31:57 timer pause does not count.
        val samples = source.points.mapNotNull { p ->
            val speed = p.speedMetersPerSecond ?: return@mapNotNull null
            val t = p.time ?: return@mapNotNull null
            if (!speed.isFinite() || speed < 0.0) null else t to speed
        }
        var sensorMax = 0.0
        for (sample in samples) {
            if (sample.second <= 0.0) continue
            val near = samples.filter { Math.abs(it.first.toEpochMilli() - sample.first.toEpochMilli()) <= 10_000L }
                .map { it.second }
                .sorted()
            val median = near[near.size / 2]
            if (sample.second > 2.5 * maxOf(median, 0.5) + 1.0) continue
            if (sample.second > sensorMax) sensorMax = sample.second
        }
        assertTrue(
            "sensor max ${sensorMax * 3.6} km/h",
            Math.abs(sensorMax * 3.6 - 58.9) < 0.5
        )
        val limit = sensorMax * 1.1

        val from = Instant.parse("2026-06-06T04:13:05Z")
        val to = Instant.parse("2026-06-06T04:15:15Z")
        val sourceByTime = source.points.associateBy { it.time }

        for (detectPauses in listOf(false, true)) {
            val result = repair(detectPauses)
            val output = GpxCodec.parse(result.outputBytes)
            for (windowSeconds in listOf(2.0, 3.0, 5.0, 20.0)) {
                val worst = maxWindowSpeed(output.points, windowSeconds)
                assertTrue(
                    "pauses=$detectPauses ${windowSeconds}s window speed " +
                        "${worst * 3.6} km/h exceeds ${limit * 3.6} km/h",
                    worst <= limit + 1e-6
                )
            }

            // 07:13:05-07:15:15: the source is on the main route (within the
            // allowed deviation), so the repaired track must stay next to the
            // source instead of riding the skipped reference loop.
            var checked = 0
            var maxShift = 0.0
            for (point in output.points) {
                val t = point.time ?: continue
                if (t.isBefore(from) || t.isAfter(to)) continue
                val original = sourceByTime[t] ?: continue
                if (original.lat == null || original.lon == null) continue
                if (point.lat == null || point.lon == null) continue
                checked++
                val shift = Geo.distanceMeters(
                    original.lat!!, original.lon!!, point.lat!!, point.lon!!
                )
                if (shift > maxShift) maxShift = shift
            }
            assertTrue("pauses=$detectPauses checked points $checked", checked > 100)
            assertTrue(
                "pauses=$detectPauses 07:13-07:15 output shifted ${maxShift} m from source",
                maxShift < 15.0
            )
            // The unrecorded 05:23:25-05:32:58 auto-pause section is filled
            // along the reference at the average speed of that section and
            // the surrounding sensor readings are bridged into it.
            assertTrue(
                "pauses=$detectPauses inserted ${result.stats.insertedPoints}",
                result.stats.insertedPoints > 0
            )
            assertTrue(
                "pauses=$detectPauses total ${result.stats.totalPoints}",
                result.stats.totalPoints ==
                    source.points.size - result.stats.pausePointsExcluded + result.stats.insertedPoints
            )
            val gapFrom = Instant.parse("2026-06-06T02:23:25Z")
            val gapTo = Instant.parse("2026-06-06T02:32:58Z")
            val gapPoints = output.points.filter { p ->
                val t = p.time
                t != null && t.isAfter(gapFrom) && t.isBefore(gapTo)
            }
            assertTrue("pauses=$detectPauses gap points ${gapPoints.size}", gapPoints.size > 500)
            assertTrue(
                "pauses=$detectPauses gap sensors are bridged",
                gapPoints.all { p ->
                    p.hr != null && p.cadence != null && p.power != null &&
                        p.speedMetersPerSecond != null && p.speedMetersPerSecond!! > 0.0
                }
            )
            if (!detectPauses) {
                var maxStep = 0.0
                for (i in 1 until output.points.size) {
                    val a = output.points[i - 1]
                    val b = output.points[i]
                    if (a.lat == null || a.lon == null || b.lat == null || b.lon == null) continue
                    maxStep = maxOf(maxStep, Geo.distanceMeters(a.lat!!, a.lon!!, b.lat!!, b.lon!!))
                }
                assertTrue("pauses=$detectPauses max coordinate step $maxStep m", maxStep < 45.0)
            }
            assertTrue(
                "pauses=$detectPauses distance ${result.stats.distanceAfter}",
                result.stats.distanceAfter > 54000.0 && result.stats.distanceAfter < 57000.0
            )

            // Corrected blocks with a reliable speed sensor follow the
            // recorded speed profile instead of the average:
            // 06:23:10-06:31:57 matches the reference within 10%.
            val blockFrom = Instant.parse("2026-06-06T03:23:10Z")
            val blockTo = Instant.parse("2026-06-06T03:31:57Z")
            val outputByTime = output.points.associateBy { it.time }
            var pairs = 0
            var ratioSum = 0.0
            for (i in 1 until source.points.size) {
                val a = source.points[i - 1]
                val b = source.points[i]
                val ta = b.time ?: continue
                if (ta.isBefore(blockFrom) || ta.isAfter(blockTo)) continue
                val oa = outputByTime[a.time] ?: continue
                val ob = outputByTime[b.time] ?: continue
                if (oa.lat == null || oa.lon == null || ob.lat == null || ob.lon == null) continue
                val dt = (b.time!!.toEpochMilli() - a.time!!.toEpochMilli()) / 1000.0
                if (dt <= 0.0) continue
                val speedOut = Geo.distanceMeters(oa.lat!!, oa.lon!!, ob.lat!!, ob.lon!!) / dt
                val speedSensor = ((a.speedMetersPerSecond ?: 0.0) + (b.speedMetersPerSecond ?: 0.0)) / 2.0
                if (speedSensor <= 0.5) continue
                pairs++
                ratioSum += speedOut / speedSensor
            }
            assertTrue("pauses=$detectPauses profile pairs $pairs", pairs > 400)
            val profileRatio = ratioSum / pairs
            assertTrue(
                "pauses=$detectPauses sensor profile ratio $profileRatio",
                profileRatio > 1.02 && profileRatio < 1.13
            )
        }

        // With the new checkbox unchecked no synthetic points are added into
        // the auto-pause gap.
        val noRepair = FixEngine.process(
            originalBytes = resource("bug_20260606_source.fit"),
            originalName = "SuperCycle-ride-20260606-0517.fit",
            referenceBytes = resource("bug_20260606_reference.gpx"),
            settings = FixSettings(
                maxDeviationMeters = 10.0,
                fillMissingElevation = true,
                followReference = false,
                detectPauses = false,
                repairAutoPause = false
            )
        )
        assertTrue("auto-pause repair disabled", noRepair.stats.insertedPoints == 0)
    }
}
