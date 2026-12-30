package com.trackfix.app.core

import java.time.Instant
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sign

data class FixSettings(
    val maxDeviationMeters: Double = 30.0,
    val fillMissingElevation: Boolean = true,
    val followReference: Boolean = false,
    val detectPauses: Boolean = false,
    val repairAutoPause: Boolean = true,
    val roadSnapMaxDeviationMeters: Double = 10.0,
    val roadSnapProfile: String = "auto",
    val roadSnapReplaceAll: Boolean = false
)

enum class FixWarning {
    LARGE_CHANGES,
    NO_REFERENCE_COVERAGE,
    REFERENCE_SEGMENTS,
    NO_GPS_RECONSTRUCTED,
    NOTHING_TO_FIX
}

data class FixStats(
    val totalPoints: Int,
    val fixedCoordinates: Int,
    val missingCoordinates: Int,
    val filledElevations: Int,
    val problemBlocks: Int,
    val unresolvedPoints: Int,
    val maxDeviationBefore: Double,
    val maxDeviationCapped: Boolean,
    val maxJumpBefore: Double,
    val distanceBefore: Double,
    val distanceAfter: Double,
    val speedLimit: Double,
    val frozenRuns: Int = 0,
    val frozenCoordinates: Int = 0,
    val leadingFixed: Int = 0,
    val trailingFixed: Int = 0,
    val reconstructedCoordinates: Int = 0,
    val insertedPoints: Int = 0,
    val pausePointsExcluded: Int = 0,
    val pauseSecondsExcluded: Long = 0,
    val maxDeviationAfter: Double = 0.0,
    val maxDeviationAfterCapped: Boolean = false
)

data class InsertedPoint(
    val afterIndex: Int,
    val lat: Double,
    val lon: Double,
    val ele: Double?,
    val time: Instant,
    val speedMetersPerSecond: Double? = null,
    val cadence: Int? = null,
    val hr: Int? = null,
    val power: Double? = null
)

class FixResult(
    val lat: Array<Double?>,
    val lon: Array<Double?>,
    val ele: Array<Double?>,
    val coordinateChanged: BooleanArray,
    val elevationFilled: BooleanArray,
    val stats: FixStats,
    val warnings: Set<FixWarning>,
    val inserted: List<InsertedPoint> = emptyList()
)

private data class Route(
    val vertices: List<RefVertex>,
    val cumulative: DoubleArray,
    val totalLength: Double,
    val closed: Boolean
)

private data class LocalProjection(
    val u: Double,
    val distance: Double,
    val lat: Double,
    val lon: Double
)

private data class GapPoint(
    val afterIndex: Int,
    var lat: Double,
    var lon: Double,
    var ele: Double?,
    val time: Instant,
    val u: Double,
    val speedMetersPerSecond: Double? = null,
    val cadence: Int? = null,
    val hr: Int? = null,
    val power: Double? = null
)

private data class Hypothesis(
    val kind: String,
    val u: DoubleArray,
    val waypoint: BooleanArray,
    val waypointDist: DoubleArray,
    val waypoints: Int,
    val v: Double,
    val seedIndex: Int,
    val seedS: Double,
    val dir: Int,
    var score: Double = waypoints.toDouble()
)

private data class SeqPoint(
    var lat: Double,
    var lon: Double,
    var u: Double,
    val t: Long,
    val orig: Int,
    val ins: Int
)

class TrackFixer(
    private val reference: ReferencePath,
    private val settings: FixSettings,
    private val activityType: String? = null,
    private val speedLimitMetersPerSecond: Double? = null,
    private val skipGapAfter: BooleanArray? = null
) {
    private val threshold: Double get() = settings.maxDeviationMeters.coerceIn(1.0, 500.0)

    fun fix(input: List<TrackPoint>): FixResult {
        val n = input.size
        if (n == 0) {
            return FixResult(
                lat = emptyArray(), lon = emptyArray(), ele = emptyArray(),
                coordinateChanged = BooleanArray(0), elevationFilled = BooleanArray(0),
                stats = FixStats(
                    0, 0, 0, 0, 0, 0, 0.0, false, 0.0, 0.0, 0.0, 0.0
                ),
                warnings = setOf(FixWarning.NOTHING_TO_FIX)
            )
        }
        val cycling = isCycling(activityType, input)
        val speedLimitStats = speedLimitMetersPerSecond?.takeIf { it > 0.0 }
            ?: SpeedLimit.maxMetersPerSecond(input, activityType)
        return if (settings.followReference) {
            followByReference(input, cycling, speedLimitStats)
        } else {
            if (reference.paths.size == 1) {
                repairSinglePath(input, reference.paths[0], cycling, speedLimitStats)
            } else {
                repairMultiPath(input, speedLimitStats)
            }
        }
    }

    // -----------------------------------------------------------------------
    // Geometry helpers
    // -----------------------------------------------------------------------

    private fun buildRoute(path: RefPath): Route {
        val vertices = ArrayList<RefVertex>(path.vertices.size + 1)
        vertices.addAll(path.vertices)
        val cumulative = ArrayList<Double>(path.cumulative.size + 1)
        for (v in path.cumulative) cumulative.add(v)
        if (path.closed && vertices.size > 1) {
            val first = vertices.first()
            val last = vertices.last()
            val gap = Geo.distanceMeters(last.lat, last.lon, first.lat, first.lon)
            vertices.add(RefVertex(first.lat, first.lon, first.ele))
            cumulative.add(cumulative.last() + gap)
        }
        return Route(vertices, cumulative.toDoubleArray(), cumulative.last(), path.closed)
    }

    private fun sampleRoute(route: Route, u: Double, wrap: Boolean = route.closed): RefVertex? {
        val vertices = route.vertices
        val cumulative = route.cumulative
        val total = route.totalLength
        if (vertices.isEmpty()) return null
        if (vertices.size == 1 || total <= 1e-9) return vertices[0]
        val s = if (wrap) ((u % total) + total) % total else u.coerceIn(0.0, total)
        var low = 0
        var high = vertices.size - 1
        while (low + 1 < high) {
            val mid = (low + high) / 2
            if (cumulative[mid] <= s) low = mid else high = mid
        }
        val start = cumulative[low]
        val end = cumulative[low + 1]
        val t = if (end - start <= 1e-9) 0.0 else ((s - start) / (end - start)).coerceIn(0.0, 1.0)
        val a = vertices[low]
        val b = vertices[low + 1]
        val ele = when {
            a.ele != null && b.ele != null -> a.ele + (b.ele - a.ele) * t
            a.ele != null -> a.ele
            else -> b.ele
        }
        return RefVertex(a.lat + (b.lat - a.lat) * t, a.lon + (b.lon - a.lon) * t, ele)
    }

    private fun projectNear(
        route: Route,
        u: Double,
        lat: Double,
        lon: Double,
        tol: Double,
        tieMargin: Double = 0.0
    ): LocalProjection? {
        val total = route.totalLength
        val cum = route.cumulative
        val verts = route.vertices
        val lastSeg = verts.size - 2
        if (lastSeg < 0) return null
        val candidates = ArrayList<LocalProjection>()

        fun evalSegment(idx: Int, shift: Double, lo: Double, hi: Double) {
            val a = verts[idx]
            val b = verts[idx + 1]
            val segStart = cum[idx] + shift
            val segLen = cum[idx + 1] - cum[idx]
            if (segLen <= 1e-9) return
            val from = max(segStart, lo)
            val to = min(segStart + segLen, hi)
            if (to < from) return
            val p = Geo.projectOnSegment(lat, lon, a.lat, a.lon, b.lat, b.lon)
            val tMin = (from - segStart) / segLen
            val tMax = (to - segStart) / segLen
            val t = p.t.coerceIn(tMin, tMax)
            val projLat = a.lat + (b.lat - a.lat) * t
            val projLon = a.lon + (b.lon - a.lon) * t
            val dist = if (t == p.t) p.distance else Geo.distanceMeters(lat, lon, projLat, projLon)
            val sGlobal = segStart + t * segLen
            candidates.add(LocalProjection(sGlobal, dist, projLat, projLon))
        }

        if (!route.closed) {
            val a = max(0.0, u - tol)
            val b = min(total, u + tol)
            if (b < a) return null
            var lo = 0
            var hi = lastSeg
            while (lo < hi) {
                val mid = (lo + hi) / 2
                if (cum[mid + 1] < a) lo = mid + 1 else hi = mid
            }
            var idx = lo
            while (idx <= lastSeg && cum[idx] <= b) {
                evalSegment(idx, 0.0, a, b)
                idx++
            }
        } else {
            val a = u - tol
            val b = u + tol
            val kStart = kotlin.math.floor(a / total).toInt()
            val kEnd = kotlin.math.floor(b / total).toInt()
            for (k in kStart..kEnd) {
                val shift = k * total
                val la = max(a - shift, 0.0)
                val lb = min(b - shift, total)
                if (lb < la) continue
                var lo = 0
                var hi = lastSeg
                while (lo < hi) {
                    val mid = (lo + hi) / 2
                    if (cum[mid + 1] < la) lo = mid + 1 else hi = mid
                }
                var idx = lo
                while (idx <= lastSeg && cum[idx] <= lb) {
                    evalSegment(idx, shift, a, b)
                    idx++
                }
            }
        }
        if (candidates.isEmpty()) return null
        val minDistance = candidates.minOf { it.distance }
        var best: LocalProjection? = null
        var bestDelta = Double.POSITIVE_INFINITY
        for (candidate in candidates) {
            if (tieMargin > 0.0 && candidate.distance > minDistance + tieMargin) continue
            if (tieMargin > 0.0) {
                val delta = abs(candidate.u - u)
                if (delta < bestDelta - 1e-9 ||
                    (abs(delta - bestDelta) <= 1e-9 && (best == null || candidate.distance < best!!.distance))
                ) {
                    best = candidate
                    bestDelta = delta
                }
            } else if (best == null || candidate.distance < best!!.distance) {
                best = candidate
            }
        }
        return best
    }

    private fun sampleReferenceOnePass(s: Double): RefVertex? {
        var offset = 0.0
        val last = reference.paths.size - 1
        for (index in reference.paths.indices) {
            val path = reference.paths[index]
            if (s <= offset + path.totalLength || index == last) {
                val local = (s - offset).coerceIn(0.0, path.totalLength)
                return path.pointAt(local, wrap = false)
            }
            offset += path.totalLength
        }
        return null
    }

    // -----------------------------------------------------------------------
    // Small helpers
    // -----------------------------------------------------------------------

    private fun timeMs(point: TrackPoint): Long? = point.time?.toEpochMilli()

    private fun secondsBetween(aMs: Long?, bMs: Long?): Double? {
        if (aMs == null || bMs == null) return null
        return (bMs - aMs) / 1000.0
    }

    private fun hasCoordinates(point: TrackPoint): Boolean = point.hasCoordinates

    private fun distanceOfPoints(points: List<TrackPoint>): Double {
        var total = 0.0
        for (i in 1 until points.size) {
            val a = points[i - 1]
            val b = points[i]
            if (!a.hasCoordinates || !b.hasCoordinates) continue
            total += Geo.distanceMeters(a.lat!!, a.lon!!, b.lat!!, b.lon!!)
        }
        return total
    }

    private fun maxConsecutiveDistance(points: List<TrackPoint>): Double {
        var maximum = 0.0
        for (i in 1 until points.size) {
            val a = points[i - 1]
            val b = points[i]
            if (!a.hasCoordinates || !b.hasCoordinates) continue
            maximum = max(maximum, Geo.distanceMeters(a.lat!!, a.lon!!, b.lat!!, b.lon!!))
        }
        return maximum
    }

    private fun distanceWithInserted(
        lat: Array<Double?>,
        lon: Array<Double?>,
        inserted: List<InsertedPoint>,
        segments: IntArray? = null
    ): Double {
        val byAfter = inserted.groupBy { it.afterIndex }
        var total = 0.0
        var prevLat: Double? = null
        var prevLon: Double? = null
        var prevSegment: Int? = null
        fun addPoint(pLat: Double?, pLon: Double?, pSegment: Int) {
            if (pLat == null || pLon == null) return
            val aLat = prevLat
            val aLon = prevLon
            if (aLat != null && aLon != null && (segments == null || prevSegment == pSegment)) {
                total += Geo.distanceMeters(aLat, aLon, pLat, pLon)
            }
            prevLat = pLat
            prevLon = pLon
            prevSegment = pSegment
        }
        for (i in lat.indices) {
            val segment = segments?.get(i) ?: 0
            addPoint(lat[i], lon[i], segment)
            byAfter[i]?.forEach { addPoint(it.lat, it.lon, segment) }
        }
        return total
    }

    private fun rawDistancePrefix(points: List<TrackPoint>): DoubleArray {
        val n = points.size
        val d = Array<Double?>(n) { points[it].cumulativeDistanceMeters }
        val count = d.count { it != null }
        if (count < 2) return derivedDistancePrefix(points, 30.0)
        var prev = -1
        for (i in 0 until n) {
            val current = d[i]
            if (current != null) {
                if (prev >= 0 && i - prev > 1) {
                    val prevValue = d[prev]!!
                    for (k in prev + 1 until i) {
                        d[k] = prevValue + (current - prevValue) * ((k - prev).toDouble() / (i - prev))
                    }
                }
                prev = i
            }
        }
        if (prev in 0 until n - 1) {
            val prevTime = timeMs(points[prev])
            val prevPrevTime = if (prev > 0) timeMs(points[prev - 1]) else null
            val lastRate = if (prevTime != null && prevPrevTime != null && prevTime > prevPrevTime) {
                (d[prev]!! - (d[prev - 1] ?: d[prev]!!)) / ((prevTime - prevPrevTime) / 1000.0)
            } else 0.0
            val base = d[prev]!!
            for (k in prev + 1 until n) {
                val t = timeMs(points[k])
                val dt = if (t != null && prevTime != null) max(0.0, (t - prevTime) / 1000.0) else 0.0
                d[k] = base + max(0.0, lastRate * dt)
            }
        }
        val first = d[0]!!
        return DoubleArray(n) { max(0.0, d[it]!! - first) }
    }

    private fun derivedDistancePrefix(points: List<TrackPoint>, limit: Double): DoubleArray {
        val n = points.size
        val raw = DoubleArray(n)
        val has = BooleanArray(n)
        val dts = DoubleArray(n)
        for (i in 1 until n) {
            val a = points[i - 1]
            val b = points[i]
            val dt = secondsBetween(timeMs(a), timeMs(b))
            dts[i] = dt ?: 0.0
            if (dt == null || dt <= 0.0) continue
            var value: Double? = null
            val da = a.cumulativeDistanceMeters
            val db = b.cumulativeDistanceMeters
            if (da != null && db != null) {
                val dd = db - da
                if (dd >= 0.0 && dd <= dt * limit) value = dd
            }
            if (value == null) {
                val sa = a.speedMetersPerSecond
                val sb = b.speedMetersPerSecond
                val sp = when {
                    sa != null && sb != null && sa >= 0.0 && sb >= 0.0 -> (sa + sb) / 2.0
                    sa != null && sa >= 0.0 -> sa
                    sb != null && sb >= 0.0 -> sb
                    else -> null
                }
                if (sp != null && sp <= limit) value = sp * dt
            }
            if (value == null && a.hasCoordinates && b.hasCoordinates) {
                val g = Geo.distanceMeters(a.lat!!, a.lon!!, b.lat!!, b.lon!!)
                if (g <= dt * limit) value = g
            }
            if (value != null) {
                raw[i] = value
                has[i] = true
            }
        }
        for (i in 1 until n) {
            if (has[i]) continue
            val dt = dts[i]
            if (dt <= 0.0) continue
            var p = -1
            var q = -1
            for (k in i - 1 downTo 1) {
                if (has[k] && dts[k] > 0.0) { p = k; break }
            }
            for (k in i + 1 until n) {
                if (has[k] && dts[k] > 0.0) { q = k; break }
            }
            var rate = 2.5
            if (p >= 0 && q >= 0) rate = if (i - p <= q - i) raw[p] / dts[p] else raw[q] / dts[q]
            else if (p >= 0) rate = raw[p] / dts[p]
            else if (q >= 0) rate = raw[q] / dts[q]
            if (!(rate > 0.0)) rate = 2.5
            raw[i] = rate * dt
            has[i] = true
        }
        val result = DoubleArray(n)
        for (i in 1 until n) result[i] = result[i - 1] + raw[i]
        return result
    }

    private fun isCycling(activityType: String?, points: List<TrackPoint>): Boolean {
        val type = activityType?.lowercase().orEmpty()
        if (type.contains("bik") || type.contains("cycl") || type.contains("ride")) return true
        if (type.contains("run") || type.contains("walk") || type.contains("hike")) return false
        return SpeedLimit.medianMetersPerSecond(points) * 3.6 >= 15.0
    }

    private fun maxAllowedSpeedMetersPerSecond(cycling: Boolean): Double =
        if (cycling) 100.0 / 3.6 else 45.0 / 3.6

    /**
     * Maximum real speed reported by the track's speed sensor, or null when
     * the recording has no (or only sparse) speed sensor data.
     *
     * Isolated glitch readings (for example a stale high value right after a
     * timer pause) are ignored: a sample must stay within 2.5x of the local
     * speed median (±10 s) to count.  The result is the "repaired intervals
     * must not be much faster than this" reference for the speed-repair pass.
     */
    private fun robustSensorMaxSpeed(points: List<TrackPoint>): Double? {
        val samples = ArrayList<Pair<Long, Double>>()
        var timed = 0
        for (point in points) {
            val t = timeMs(point) ?: continue
            timed++
            val speed = point.speedMetersPerSecond ?: continue
            if (!speed.isFinite() || speed < 0.0) continue
            samples.add(t to speed)
        }
        if (samples.size < 10 || samples.size < timed * 0.5) return null
        var best: Double? = null
        for (sample in samples) {
            if (sample.second <= 0.0) continue
            val near = samples.filter { abs(it.first - sample.first) <= 10_000L }
                .map { it.second }
                .sorted()
            val median = near[near.size / 2]
            if (sample.second > 2.5 * max(median, 0.5) + 1.0) continue
            if (best == null || sample.second > best) best = sample.second
        }
        return best
    }

    // -----------------------------------------------------------------------
    // Gap points
    // -----------------------------------------------------------------------

    private fun buildGapPoints(
        points: List<TrackPoint>,
        progress: DoubleArray,
        fillElevation: Boolean,
        allowAutoPause: Boolean = true,
        sampleAt: (Double) -> RefVertex?
    ): List<GapPoint> {
        val inserted = ArrayList<GapPoint>()
        // "Try to repair auto-pause": sections without sensor readings are
        // continued along the reference at the average speed of that section,
        // from the auto-pause start time to its end time. Without this option
        // no synthetic points are added into such gaps.
        if (!allowAutoPause) return inserted
        fun bridge(first: Double?, second: Double?, frac: Double): Double? {
            if (first == null && second == null) return null
            if (first == null) return second
            if (second == null) return first
            return first + (second - first) * frac
        }
        for (i in 1 until points.size) {
            val prev = points[i - 1]
            val current = points[i]
            val t0 = timeMs(prev) ?: continue
            val t1 = timeMs(current) ?: continue
            val dt = (t1 - t0) / 1000.0
            // A timer stop/start splits the track into trkseg and creates a
            // gap between the segments. Any gap where the route moves along
            // the reference is filled point by point so the output track
            // stays connected and never jumps in a straight chord across a
            // reference loop ("hypotenuse"). Cross-segment gaps also include
            // short timer restarts (from 5 s); ordinary gaps are filled from
            // 15 s. Sensor readings of the surrounding points (heart rate,
            // cadence, power) are bridged across the filled section.
            val segmentChanged = prev.segmentIndex != current.segmentIndex
            val minGap = if (segmentChanged) 5.0 else 15.0
            if (dt < minGap) continue
            val du = progress[i] - progress[i - 1]
            if (abs(du) < 30.0) continue
            var detourFill = false
            if (segmentChanged && dt >= 60.0) {
                val startVertex = sampleAt(progress[i - 1])
                val endVertex = sampleAt(progress[i])
                if (startVertex != null && endVertex != null &&
                    Geo.isValidCoordinate(startVertex.lat, startVertex.lon) &&
                    Geo.isValidCoordinate(endVertex.lat, endVertex.lon)
                ) {
                    val pathLength = abs(du)
                    val chord = Geo.distanceMeters(
                        startVertex.lat, startVertex.lon,
                        endVertex.lat, endVertex.lon
                    )
                    if (pathLength - chord >= 20.0 && chord < pathLength * 0.9) {
                        detourFill = true
                    }
                }
            }
            // A gap left by removed pause points is normally kept empty so
            // pause time is not re-inserted. A long cross-segment timer stop
            // across a reference detour is still filled.
            if (!detourFill && skipGapAfter != null && i - 1 < skipGapAfter.size && skipGapAfter[i - 1]) continue
            val count = min(2000, max(1, kotlin.math.floor(dt).toInt()))
            val averageSpeed = Math.round((abs(du) / dt) * 1000.0) / 1000.0
            for (step in 1..count) {
                val frac = step.toDouble() / (count + 1)
                val uu = progress[i - 1] + du * frac
                val vertex = sampleAt(uu) ?: continue
                if (!Geo.isValidCoordinate(vertex.lat, vertex.lon)) continue
                val time = Instant.ofEpochMilli(t0 + Math.round((t1 - t0) * frac))
                val hr = bridge(prev.hr?.toDouble(), current.hr?.toDouble(), frac)
                val cadence = bridge(prev.cadence?.toDouble(), current.cadence?.toDouble(), frac)
                val power = bridge(prev.power, current.power, frac)
                inserted.add(
                    GapPoint(
                        afterIndex = i - 1,
                        lat = vertex.lat,
                        lon = vertex.lon,
                        ele = if (fillElevation) vertex.ele else null,
                        time = time,
                        u = uu,
                        speedMetersPerSecond = if (averageSpeed > 0.0) averageSpeed else null,
                        cadence = cadence?.let { Math.round(it).toInt() },
                        hr = hr?.let { Math.round(it).toInt() },
                        power = power?.let { Math.round(it).toDouble() }
                    )
                )
            }
        }
        return inserted
    }

    private fun makeStats(
        totalPoints: Int,
        fixedCoordinates: Int,
        missingCoordinates: Int,
        filledElevations: Int,
        problemBlocks: Int,
        unresolvedPoints: Int,
        maxDeviationBefore: Double,
        maxDeviationCapped: Boolean,
        maxJumpBefore: Double,
        distanceBefore: Double,
        distanceAfter: Double,
        speedLimit: Double,
        reconstructedCoordinates: Int = 0,
        insertedPoints: Int = 0,
        maxDeviationAfter: Double = 0.0,
        maxDeviationAfterCapped: Boolean = false
    ): FixStats = FixStats(
        totalPoints = totalPoints,
        fixedCoordinates = fixedCoordinates,
        missingCoordinates = missingCoordinates,
        filledElevations = filledElevations,
        problemBlocks = problemBlocks,
        unresolvedPoints = unresolvedPoints,
        maxDeviationBefore = maxDeviationBefore,
        maxDeviationCapped = maxDeviationCapped,
        maxJumpBefore = maxJumpBefore,
        distanceBefore = distanceBefore,
        distanceAfter = distanceAfter,
        speedLimit = speedLimit,
        reconstructedCoordinates = reconstructedCoordinates,
        insertedPoints = insertedPoints,
        maxDeviationAfter = maxDeviationAfter,
        maxDeviationAfterCapped = maxDeviationAfterCapped
    )

    // Maximum distance between the repaired geometry (including points
    // inserted into long gaps) and the reference.  The input may contain wild
    // GPS jumps hundreds of metres away, while the repaired track is what has
    // to match the reference in the summary.
    private fun deviationFromReference(
        lat: Array<Double?>,
        lon: Array<Double?>,
        inserted: List<InsertedPoint>,
        searchRadius: Double
    ): Pair<Double, Boolean> {
        var maximum = 0.0
        var capped = false
        fun check(pLat: Double?, pLon: Double?) {
            if (!Geo.isValidCoordinate(pLat, pLon)) return
            val projection = reference.nearest(pLat!!, pLon!!, searchRadius)
            if (projection == null) {
                capped = true
                return
            }
            if (projection.distance > maximum) maximum = projection.distance
        }
        for (i in lat.indices) check(lat[i], lon[i])
        for (point in inserted) check(point.lat, point.lon)
        return Pair(maximum, capped)
    }

    // -----------------------------------------------------------------------
    // Mode A: follow the reference ("полностью из эталона")
    // -----------------------------------------------------------------------

    private fun followByReference(
        input: List<TrackPoint>,
        cycling: Boolean,
        speedLimitStats: Double
    ): FixResult {
        val n = input.size
        val lat = Array<Double?>(n) { input[it].lat }
        val lon = Array<Double?>(n) { input[it].lon }
        val ele = Array<Double?>(n) { input[it].ele }
        val coordinateChanged = BooleanArray(n)
        val elevationFilled = BooleanArray(n)
        val warnings = mutableSetOf<FixWarning>()
        val fillElevation = settings.fillMissingElevation
        val totalLength = reference.totalLength
        val valid = BooleanArray(n) { input[it].hasCoordinates }
        val hasAnyCoordinate = valid.any { it }
        val distanceBefore = distanceOfPoints(input)
        val maxJumpBefore = maxConsecutiveDistance(input)
        val d = rawDistancePrefix(input)
        val totalD = d[n - 1] - d[0]
        val times = LongArray(n) { timeMs(input[it]) ?: Long.MIN_VALUE }
        val s = DoubleArray(n)
        val allowedSpeed = maxAllowedSpeedMetersPerSecond(cycling)

        var fallback = false
        if (totalD > 1.0 && totalLength > 0.0) {
            for (i in 0 until n) {
                s[i] = totalLength * ((d[i] - d[0]) / totalD).coerceIn(0.0, 1.0)
            }
        } else {
            fallback = true
        }

        fun checkTooFast(): Boolean {
            for (i in 1 until n) {
                val t0 = times[i - 1].takeIf { it != Long.MIN_VALUE }
                val t1 = times[i].takeIf { it != Long.MIN_VALUE }
                val dt = secondsBetween(t0, t1) ?: continue
                if (dt <= 0.0) continue
                val a = sampleReferenceOnePass(s[i - 1]) ?: continue
                val b = sampleReferenceOnePass(s[i]) ?: continue
                val meters = Geo.distanceMeters(a.lat, a.lon, b.lat, b.lon)
                if (meters / dt > allowedSpeed + 1e-9) return true
            }
            return false
        }

        if (!fallback && checkTooFast()) fallback = true
        if (fallback) {
            val weights = DoubleArray(n)
            var totalMoving = 0.0
            for (i in 1 until n) {
                val t0 = times[i - 1].takeIf { it != Long.MIN_VALUE }
                val t1 = times[i].takeIf { it != Long.MIN_VALUE }
                val dt = secondsBetween(t0, t1) ?: continue
                if (dt <= 0.0) continue
                val dd = d[i] - d[i - 1]
                val stationary = dt >= 15.0 && abs(dd) <= 1.0
                val weight = if (stationary) 0.0 else dt
                weights[i] = weight
                totalMoving += weight
            }
            if (totalMoving > 0.0) {
                var acc = 0.0
                s[0] = 0.0
                for (i in 1 until n) {
                    acc += weights[i]
                    s[i] = totalLength * (acc / totalMoving)
                }
            } else {
                val t0 = times[0].takeIf { it != Long.MIN_VALUE }
                val tEnd = times[n - 1].takeIf { it != Long.MIN_VALUE }
                for (i in 0 until n) {
                    val t = times[i].takeIf { it != Long.MIN_VALUE }
                    s[i] = if (t0 != null && tEnd != null && t != null && tEnd > t0) {
                        totalLength * ((t - t0).toDouble() / (tEnd - t0)).coerceIn(0.0, 1.0)
                    } else 0.0
                }
            }
        }

        var changedCount = 0
        var missingPlaced = 0
        for (i in 0 until n) {
            val vertex = sampleReferenceOnePass(s[i]) ?: continue
            if (!Geo.isValidCoordinate(vertex.lat, vertex.lon)) continue
            val changed = !valid[i] ||
                abs((lat[i] ?: 0.0) - vertex.lat) > 1e-9 ||
                abs((lon[i] ?: 0.0) - vertex.lon) > 1e-9
            if (!valid[i]) missingPlaced++
            lat[i] = vertex.lat
            lon[i] = vertex.lon
            coordinateChanged[i] = changed
            if (changed) changedCount++
            if (fillElevation && ele[i] == null && vertex.ele != null) {
                ele[i] = vertex.ele
                elevationFilled[i] = true
            }
        }

        val inserted = buildGapPoints(
            input, s, fillElevation, settings.repairAutoPause
        ) { sampleReferenceOnePass(it) }
            .map {
            InsertedPoint(
                it.afterIndex, it.lat, it.lon, it.ele, it.time,
                it.speedMetersPerSecond, it.cadence, it.hr, it.power
            )
        }

        var maxDeviationBefore = 0.0
        var maxDeviationCapped = false
        val searchRadius = max(300.0, threshold * 4.0)
        for (i in 0 until n) {
            if (!valid[i]) continue
            val projection = reference.nearest(input[i].lat!!, input[i].lon!!, searchRadius)
            if (projection == null) {
                maxDeviationCapped = true
                continue
            }
            maxDeviationBefore = max(maxDeviationBefore, projection.distance)
        }
        val afterDeviation = deviationFromReference(lat, lon, inserted, searchRadius)

        if (!hasAnyCoordinate) warnings.add(FixWarning.NO_GPS_RECONSTRUCTED)
        if (changedCount > n / 2) warnings.add(FixWarning.LARGE_CHANGES)
        if (reference.paths.size > 1) warnings.add(FixWarning.REFERENCE_SEGMENTS)

        return FixResult(
            lat = lat, lon = lon, ele = ele,
            coordinateChanged = coordinateChanged,
            elevationFilled = elevationFilled,
            stats = makeStats(
                totalPoints = n + inserted.size,
                fixedCoordinates = changedCount,
                missingCoordinates = missingPlaced,
                filledElevations = elevationFilled.count { it },
                problemBlocks = 0,
                unresolvedPoints = 0,
                maxDeviationBefore = maxDeviationBefore,
                maxDeviationCapped = maxDeviationCapped,
                maxJumpBefore = maxJumpBefore,
                distanceBefore = distanceBefore,
                distanceAfter = distanceWithInserted(lat, lon, inserted),
                speedLimit = speedLimitStats,
                reconstructedCoordinates = changedCount,
                insertedPoints = inserted.size,
                maxDeviationAfter = afterDeviation.first,
                maxDeviationAfterCapped = afterDeviation.second
            ),
            warnings = warnings,
            inserted = inserted
        )
    }

    // -----------------------------------------------------------------------
    // Mode B: ordinary repair with reference priority
    // -----------------------------------------------------------------------

    private fun repairSinglePath(
        input: List<TrackPoint>,
        path: RefPath,
        cycling: Boolean,
        speedLimitStats: Double
    ): FixResult {
        val n = input.size
        val outLat = Array<Double?>(n) { input[it].lat }
        val outLon = Array<Double?>(n) { input[it].lon }
        val ele = Array<Double?>(n) { input[it].ele }
        val coordinateChanged = BooleanArray(n)
        val elevationFilled = BooleanArray(n)
        val warnings = mutableSetOf<FixWarning>()
        val fillElevation = settings.fillMissingElevation
        val route = buildRoute(path)
        val total = route.totalLength
        val closed = route.closed
        val valid = BooleanArray(n) { input[it].hasCoordinates }
        val hasAnyCoordinate = valid.any { it }
        val distanceBefore = distanceOfPoints(input)
        val maxJumpBefore = maxConsecutiveDistance(input)
        val maxSpeed = maxAllowedSpeedMetersPerSecond(cycling)
        // A repaired interval must not be much faster than the fastest real
        // speed reported by the track's speed sensor (10% margin for sensor
        // error).  Without sensor data the activity limit stays in force.
        val sensorMaxSpeed = robustSensorMaxSpeed(input)
        val smoothLimit = if (sensorMaxSpeed != null) {
            min(maxSpeed, max(sensorMaxSpeed * 1.1, 4.0))
        } else {
            maxSpeed
        }
        val d = derivedDistancePrefix(input, maxSpeed)
        val totalD = d[n - 1] - d[0]
        val baseScale = if (totalD > 1.0) total / totalD else 1.0
        val times = LongArray(n) { timeMs(input[it]) ?: Long.MIN_VALUE }
        val firstTime = times.firstOrNull { it != Long.MIN_VALUE }
        val lastTime = times.lastOrNull { it != Long.MIN_VALUE }
        val timeSpan = if (firstTime != null && lastTime != null && lastTime > firstTime) {
            (lastTime - firstTime) / 1000.0
        } else 1.0
        val avgSpeed = totalD / max(1.0, timeSpan)
        val plausibleSpeed = min(maxSpeed, max(6.0, avgSpeed * (if (cycling) 5.0 else 3.0)))
        val progressLimit = min(
            maxSpeed,
            if (cycling) max(6.0, avgSpeed * 4.0) else max(3.5, avgSpeed * 1.8 + 1.0)
        )
        val snapRadius = min(250.0, max(80.0, threshold * 3.0))
        val frozen = detectFrozenFlags(input, d, valid, times)

        fun candidatesAt(index: Int): List<Projection> {
            if (!valid[index]) return emptyList()
            return reference.nearestCandidates(
                input[index].lat!!, input[index].lon!!, max(300.0, threshold * 4.0), 64
            )
        }

        fun runHypothesis(seedIndex: Int, seedS: Double, dir: Int): Hypothesis {
            val u = DoubleArray(n) { Double.NaN }
            val waypoint = BooleanArray(n)
            val waypointDist = DoubleArray(n) { Double.POSITIVE_INFINITY }
            var lastIdx = seedIndex
            var lastU = seedS
            var k = baseScale
            val kSamples = ArrayList<Double>()
            kSamples.add(baseScale); kSamples.add(baseScale); kSamples.add(baseScale)
            var scaleIdx = seedIndex
            var scaleU = seedS
            var waypoints = 1
            var lastMoveTime = 0.0
            var lastMoveDist = 0.0
            u[seedIndex] = seedS
            waypoint[seedIndex] = true
            val seedProj = reference.nearest(input[seedIndex].lat!!, input[seedIndex].lon!!, 300.0)
            waypointDist[seedIndex] = seedProj?.distance ?: Double.POSITIVE_INFINITY
            for (i in seedIndex + 1 until n) {
                if (!valid[i] || frozen[i]) continue
                val deltaD = max(0.0, d[i] - d[lastIdx])
                val expectedMove = deltaD * k
                val predicted = lastU + dir * expectedMove
                var tol = when {
                    expectedMove <= 40.0 -> max(25.0, 0.15 * expectedMove + 10.0)
                    expectedMove <= 400.0 -> max(30.0, 0.25 * expectedMove)
                    else -> max(60.0, 0.45 * expectedMove)
                }
                val dtLast = secondsBetween(
                    times[lastIdx].takeIf { it != Long.MIN_VALUE },
                    times[i].takeIf { it != Long.MIN_VALUE }
                )
                val afterGap = dtLast != null && dtLast > 15.0
                if (afterGap) {
                    tol = max(tol, min(total, dtLast!! * progressLimit))
                }
                val proj = projectNear(
                    route, predicted, input[i].lat!!, input[i].lon!!, tol,
                    if (afterGap) 10.0 else 0.0
                )
                val speedNeeded = if (dtLast != null && dtLast > 0.1 && proj != null) {
                    dir * (proj.u - lastU) / dtLast
                } else 0.0
                val movesForward = proj != null &&
                    (if (dir > 0) proj.u >= lastU - 1.0 else proj.u <= lastU + 1.0)
                val tooFast = dtLast != null && dtLast > 0.1 && speedNeeded > progressLimit * 1.05
                val localAccepted = proj != null && proj.distance <= snapRadius && movesForward &&
                    speedNeeded >= -0.05 && !tooFast
                // Reference routes often pass the same road twice (out-and-back
                // spurs, repeated laps, loops).  If the current branch stops
                // matching the source while another, later part of the reference
                // lies exactly under the source track, switch to that later
                // branch instead of stretching progress along the wrong branch at
                // an impossible speed.  The overlapping part is re-projected onto
                // the new branch so no straight interpolation jumps across the
                // skipped loop.
                val suspectBranch = localAccepted && proj != null &&
                    proj.distance > max(threshold * 1.5, 15.0)
                if (suspectBranch && !afterGap) {
                    val improveLimit = max(threshold * 2.0, 20.0)
                    val forwardCandidates = reference.nearestCandidates(
                        input[i].lat!!, input[i].lon!!, snapRadius, 16
                    ).filter { if (dir > 0) it.s >= lastU - 1.0 else it.s <= lastU + 1.0 }
                    // The sensor distance gives the expected progress at this
                    // moment; a candidate far ahead of it is just another lap
                    // copy of the same closed route (identical stadium laps),
                    // not the continuation after a skipped loop.
                    val expectedHere = seedS + dir * max(0.0, d[i] - d[seedIndex]) * baseScale
                    val progressTolerance = max(threshold * 5.0, 0.05 * abs(expectedHere - seedS))
                    var best: Projection? = null
                    for (c in forwardCandidates) {
                        if (c.distance > proj.distance * 0.6) continue
                        if (abs(dir * (c.s - expectedHere)) > progressTolerance) continue
                        if (best == null || c.distance < best.distance) best = c
                    }
                    var switched = false
                    if (best != null && best.distance <= improveLimit &&
                        best.distance < proj.distance * 0.6
                    ) {
                        // Confirm the new branch with the next few valid source
                        // points so a single stray GPS fix cannot make the track
                        // jump ahead.
                        var confirmU = best.s
                        var confirmD = d[i]
                        var confirmed = 0
                        var j = i + 1
                        while (j < n && confirmed < 3) {
                            if (valid[j] && !frozen[j]) {
                                val pred = confirmU + dir * max(0.0, d[j] - confirmD) * baseScale
                                val pr = projectNear(
                                    route, pred, input[j].lat!!, input[j].lon!!,
                                    max(50.0, threshold * 4.0)
                                )
                                if (pr == null || pr.distance > improveLimit ||
                                    dir * (pr.u - confirmU) < -1.0
                                ) break
                                confirmed++
                                confirmU = pr.u
                                confirmD = d[j]
                            }
                            j++
                        }
                        if (confirmed >= 2) {
                            var remapStart = i
                            var nextU = best.s
                            val overlapRadius = max(threshold * 3.0, 30.0)
                            val backTol = max(60.0, threshold * 5.0)
                            val maxRemapSeconds = 300.0
                            var kk = i - 1
                            while (kk >= seedIndex) {
                                val tk = timeMs(input[kk])
                                val tkNext = timeMs(input[kk + 1])
                                if (valid[kk] && !frozen[kk]) {
                                    if (tk == null || tkNext == null) break
                                    val dtStep = (tkNext - tk) / 1000.0
                                    if (dtStep <= 0.0 || dtStep > 15.0) break
                                    if ((timeMs(input[i])!! - tk) / 1000.0 > maxRemapSeconds) break
                                    val predU = nextU - dir * max(0.0, d[i] - d[kk]) * baseScale
                                    val pr = projectNear(
                                        route, predU, input[kk].lat!!, input[kk].lon!!, backTol
                                    )
                                    if (pr == null || pr.distance > overlapRadius) break
                                    val backMoved = dir * (nextU - pr.u)
                                    if (backMoved < -1.0) break
                                    if (dtStep > 0.1 && backMoved / dtStep > progressLimit * 1.05) break
                                    nextU = pr.u
                                    u[kk] = pr.u
                                    if (!waypoint[kk]) {
                                        waypoint[kk] = true
                                        waypoints++
                                    }
                                    waypointDist[kk] = pr.distance
                                    remapStart = kk
                                }
                                kk--
                            }
                            u[i] = best.s
                            waypoint[i] = true
                            waypointDist[i] = best.distance
                            waypoints++
                            val spanDt = (timeMs(input[i])!! - timeMs(input[remapStart])!!) / 1000.0
                            val spanDist = dir * (best.s - nextU)
                            if (spanDt > 0.0 && spanDist >= 0.0) {
                                lastMoveTime += spanDt
                                lastMoveDist += spanDist
                            }
                            lastIdx = i
                            lastU = best.s
                            scaleIdx = i
                            scaleU = best.s
                            kSamples.clear()
                            kSamples.add(baseScale); kSamples.add(baseScale); kSamples.add(baseScale)
                            k = baseScale
                            switched = true
                        }
                    }
                    if (switched) continue
                }
                if (localAccepted) {
                    val baseD = d[i] - d[scaleIdx]
                    val dtScale = secondsBetween(
                        times[scaleIdx].takeIf { it != Long.MIN_VALUE },
                        times[i].takeIf { it != Long.MIN_VALUE }
                    )
                    if (baseD >= 10.0 && dtScale != null && dtScale > 0.3) {
                        val kNew = dir * (proj.u - scaleU) / baseD
                        val impliedSpeed = dir * (proj.u - scaleU) / dtScale
                        if (kNew >= 0.3 && kNew <= 3.0 && impliedSpeed <= progressLimit * 1.05) {
                            kSamples.add(kNew)
                            if (kSamples.size > 7) kSamples.removeAt(0)
                            k = kSamples.sorted()[kSamples.size / 2]
                            scaleIdx = i
                            scaleU = proj.u
                        }
                    }
                    val moved = dir * (proj.u - lastU)
                    if (dtLast != null && dtLast > 0.0) {
                        lastMoveTime += dtLast
                        lastMoveDist += moved
                    }
                    u[i] = proj.u
                    waypoint[i] = true
                    waypointDist[i] = proj.distance
                    lastIdx = i
                    lastU = proj.u
                    waypoints++
                }
            }
            val v = if (lastMoveTime > 0.0) lastMoveDist / lastMoveTime else 3.0
            return Hypothesis(
                kind = "seed", u = u, waypoint = waypoint, waypointDist = waypointDist,
                waypoints = waypoints, v = v, seedIndex = seedIndex, seedS = seedS, dir = dir
            )
        }

        val firstValid = (0 until n).firstOrNull { valid[it] && !frozen[it] }
            ?: valid.indexOfFirst { it }
        val hypotheses = ArrayList<Hypothesis>()
        // Nominal one-pass mapping by source distance.
        run {
            val u = DoubleArray(n) { (d[it] - d[0]) * baseScale }
            var goodCount = 0
            for (i in 0 until n) {
                if (!valid[i]) continue
                val vtx = sampleRoute(route, u[i], closed) ?: continue
                if (Geo.distanceMeters(input[i].lat!!, input[i].lon!!, vtx.lat, vtx.lon) <= threshold) {
                    goodCount++
                }
            }
            hypotheses.add(
                Hypothesis(
                    kind = "nominal", u = u, waypoint = BooleanArray(n),
                    waypointDist = DoubleArray(n) { Double.POSITIVE_INFINITY },
                    waypoints = goodCount, v = 3.0, seedIndex = -1, seedS = 0.0, dir = 1,
                    score = goodCount.toDouble()
                )
            )
        }
        if (firstValid >= 0) {
            val cands = candidatesAt(firstValid).filter { it.distance <= snapRadius }.take(10)
            for (c in cands) {
                for (dir in intArrayOf(1, -1)) {
                    hypotheses.add(runHypothesis(firstValid, c.s, dir))
                }
            }
        }

        val expectedSpan = if (closed) {
            max(1, Math.round(totalD / total).toInt()) * total
        } else {
            if (totalD >= total * 0.8) total else totalD * baseScale
        }
        for (h in hypotheses) {
            if (h.kind != "seed") {
                h.score = h.waypoints.toDouble()
                continue
            }
            val wpIdx = (0 until n).filter { h.waypoint[it] }
            val first = wpIdx.first()
            val last = wpIdx.last()
            val firstT = times[first].takeIf { it != Long.MIN_VALUE }
            val t0 = times[0].takeIf { it != Long.MIN_VALUE }
            val dtLead = if (firstT != null && t0 != null) (firstT - t0) / 1000.0 else 0.0
            val dir = h.dir
            var approxStart: Double
            var approxEnd: Double
            if (!closed && totalD >= total * 0.8) {
                approxStart = if (dir > 0) 0.0 else total
                approxEnd = if (dir > 0) total else 0.0
            } else if (closed) {
                approxStart = h.u[first] - dir * max(0.0, dtLead) * min(h.v, 6.0)
                val passes = max(1, Math.round(totalD / total).toInt())
                approxEnd = approxStart + dir * passes * total
            } else {
                approxStart = h.u[first] - dir * max(0.0, dtLead) * min(h.v, 6.0)
                val lastT = times[last].takeIf { it != Long.MIN_VALUE }
                val endT = times[n - 1].takeIf { it != Long.MIN_VALUE }
                val dtTail = if (lastT != null && endT != null) (endT - lastT) / 1000.0 else 0.0
                approxEnd = h.u[last] + dir * max(0.0, dtTail) * h.v
            }
            val span = abs(approxEnd - approxStart)
            val spanErr = abs(span - expectedSpan) / max(1.0, expectedSpan)
            var boundaryPenalty = 0.0
            if (!closed && totalD >= total * 0.8) {
                val estStart = h.u[first] - dir * max(0.0, dtLead) * min(h.v, 8.0)
                val expectedStart = if (dir > 0) 0.0 else total
                boundaryPenalty = abs(max(0.0, estStart) - expectedStart) / total * 600.0
            }
            h.score = h.waypoints - spanErr * 100.0 - boundaryPenalty
        }
        hypotheses.sortByDescending { it.score }
        var best = hypotheses.first()
        var forceNominal = false
        if (!closed && totalD > total * 1.2) forceNominal = true
        if (!forceNominal && best.kind == "seed") {
            var eligibleCount = 0
            for (i in 0 until n) {
                if (!valid[i] || frozen[i]) continue
                if (reference.nearest(input[i].lat!!, input[i].lon!!, snapRadius) != null) {
                    eligibleCount++
                }
            }
            if (eligibleCount > 0 && best.waypoints < eligibleCount * 0.6) {
                forceNominal = true
            }
        }
        if (forceNominal) {
            best = hypotheses.firstOrNull { it.kind == "nominal" } ?: best
        }

        val u = DoubleArray(n) { Double.NaN }
        val waypoint = best.waypoint
        if (best.kind == "nominal") {
            for (i in 0 until n) u[i] = (d[i] - d[0]) * baseScale
        } else {
            for (i in 0 until n) {
                if (!best.u[i].isNaN()) u[i] = best.u[i]
            }
            val wpIdx = (0 until n).filter { waypoint[it] }
            val firstWp = wpIdx.first()
            val lastWp = wpIdx.last()
            val dir = best.dir
            // The very first point can be accepted as an anchor, leaving no
            // leading points to interpolate from the start boundary. For a
            // one-pass recording of the whole open route align that anchor to
            // the reference start (or end in reverse) when it is only a short
            // offset away; otherwise the first ~100 m of the reference is
            // silently dropped and the result stays shorter than the route.
            if (!closed && totalD >= total * 0.8 && firstWp == 0) {
                val startBoundary = if (dir > 0) 0.0 else total
                val startShift = abs(best.u[firstWp] - startBoundary)
                if (startShift > 1e-9 && startShift <= max(threshold * 5.0, 100.0)) {
                    best.u[firstWp] = startBoundary
                    u[firstWp] = startBoundary
                }
            }
            for (w in 0 until wpIdx.size - 1) {
                val a = wpIdx[w]
                val b = wpIdx[w + 1]
                val ta = times[a].takeIf { it != Long.MIN_VALUE }
                val tb = times[b].takeIf { it != Long.MIN_VALUE }
                val dt = if (ta != null && tb != null) (tb - ta) / 1000.0 else 0.0
                if (dt > 15.0 && abs(best.u[b] - best.u[a]) < 30.0) {
                    for (i in a + 1 until b) u[i] = best.u[a]
                } else {
                    for (i in a + 1 until b) {
                        val ti = times[i].takeIf { it != Long.MIN_VALUE }
                        val frac = if (dt > 0.0 && ta != null && ti != null) {
                            ((ti - ta) / 1000.0 / dt).coerceIn(0.0, 1.0)
                        } else {
                            ((i - a).toDouble() / (b - a)).coerceIn(0.0, 1.0)
                        }
                        u[i] = best.u[a] + (best.u[b] - best.u[a]) * frac
                    }
                }
            }
            val tFirst = times[firstWp].takeIf { it != Long.MIN_VALUE }
            val t0 = times[0].takeIf { it != Long.MIN_VALUE }
            val uFirst = best.u[firstWp]
            val dtLeadTotal = if (tFirst != null && t0 != null) (tFirst - t0) / 1000.0 else 0.0
            val vLead = best.v
            if (!closed && totalD >= total * 0.8) {
                val startBoundary = if (dir > 0) 0.0 else total
                for (i in 0 until firstWp) {
                    val ti = times[i].takeIf { it != Long.MIN_VALUE }
                    val frac = if (dtLeadTotal > 0.0 && taOk(t0, ti)) {
                        ((ti!! - t0!!) / 1000.0 / dtLeadTotal).coerceIn(0.0, 1.0)
                    } else 0.0
                    u[i] = startBoundary + (uFirst - startBoundary) * frac
                }
            } else {
                for (i in 0 until firstWp) {
                    val ti = times[i].takeIf { it != Long.MIN_VALUE }
                    val dtBack = if (ti != null && tFirst != null) (ti - tFirst) / 1000.0 else 0.0
                    u[i] = uFirst + dir * dtBack * vLead
                }
            }
            val tLast = times[lastWp].takeIf { it != Long.MIN_VALUE }
            val tEnd = times[n - 1].takeIf { it != Long.MIN_VALUE }
            val dtTailAll = if (tLast != null && tEnd != null) (tEnd - tLast) / 1000.0 else 0.0
            var targetEnd: Double
            if (closed) {
                val passes = max(1, Math.round(totalD / total).toInt())
                val targetLoop = u[0] + dir * passes * total
                val need = dir * (targetLoop - best.u[lastWp])
                targetEnd = if (dtTailAll > 0.2 && need > 0.0 && need / dtTailAll <= plausibleSpeed * 1.05) {
                    targetLoop
                } else {
                    best.u[lastWp] + dir * max(0.0, dtTailAll) * best.v
                }
            } else if (totalD >= total * 0.8) {
                val routeEnd = if (dir > 0) total else 0.0
                val need = dir * (routeEnd - best.u[lastWp])
                val expectedRemaining = max(0.0, dtTailAll) * best.v
                // A frozen-GPS tail keeps growing the recording distance
                // while coordinates stay at one point. If the recorded tail
                // distance covers the rest of the route at a plausible speed,
                // finish at the reference end instead of stopping at the
                // previous waypoints' average speed (which cut ~600 m off an
                // 11.7 km route when the tail's first 15 minutes were slower).
                val tailRecorded = max(0.0, d[n - 1] - d[lastWp]) * baseScale
                val tailSpeed = if (dtTailAll > 0.2) need / dtTailAll else Double.POSITIVE_INFINITY
                val reachesEnd = need > 0.0 && tailRecorded >= need * 0.95 &&
                    tailSpeed <= plausibleSpeed * 1.05
                targetEnd = when {
                    need <= 0.0 -> best.u[lastWp] + dir * expectedRemaining
                    expectedRemaining > need * 1.5 || reachesEnd -> routeEnd
                    else -> best.u[lastWp] + dir * expectedRemaining
                }
                targetEnd = if (dir > 0) min(total, targetEnd) else max(0.0, targetEnd)
            } else {
                targetEnd = best.u[lastWp] + dir * max(0.0, dtTailAll) * best.v
            }
            if (dtTailAll > 0.0) {
                for (i in lastWp + 1 until n) {
                    val ti = times[i].takeIf { it != Long.MIN_VALUE }
                    val frac = if (ti != null && tLast != null) {
                        ((ti - tLast) / 1000.0 / dtTailAll).coerceIn(0.0, 1.0)
                    } else 0.0
                    u[i] = best.u[lastWp] + (targetEnd - best.u[lastWp]) * frac
                }
            } else {
                for (i in lastWp + 1 until n) u[i] = best.u[lastWp]
            }
        }

        // Re-lay each corrected block along the reference with the speed
        // profile from the track's speed sensor. The block starts and ends
        // where the source deviates from the reference by more than the
        // threshold. Its sensor distance x (integrated speed over the block)
        // is compared with the reference sub-path length y: when x and y are
        // close (within 12%), the block is driven along the reference at the
        // recorded speeds instead of the uniform average interpolation. A
        // large mismatch keeps the previous average behaviour.
        if (sensorMaxSpeed != null && n > 2) {
            val willCorrect = BooleanArray(n)
            for (i in 0 until n) {
                if (!valid[i] || frozen[i]) {
                    willCorrect[i] = true
                    continue
                }
                if (u[i].isNaN()) continue
                val vtx = sampleRoute(route, u[i], closed) ?: continue
                if (!Geo.isValidCoordinate(vtx.lat, vtx.lon)) continue
                val dist = Geo.distanceMeters(input[i].lat!!, input[i].lon!!, vtx.lat, vtx.lon)
                if (dist <= threshold + 1e-6) continue
                val local = projectNear(
                    route, u[i], input[i].lat!!, input[i].lon!!, max(threshold, 30.0)
                )
                if (local != null && local.distance <= threshold + 1e-6) continue
                willCorrect[i] = true
            }
            fun sensorSpeedAt(index: Int): Double? {
                val speed = input[index].speedMetersPerSecond ?: return null
                if (!speed.isFinite() || speed < 0.0) return null
                return min(speed, smoothLimit)
            }
            val maxStepSeconds = 10.0
            val tolerance = 0.12
            var i = 0
            while (i < n) {
                if (!willCorrect[i]) {
                    i++
                    continue
                }
                val a = i
                var b = i
                while (b + 1 < n && willCorrect[b + 1]) {
                    val t0 = timeMs(input[b]) ?: break
                    val t1 = timeMs(input[b + 1]) ?: break
                    val dtNext = (t1 - t0) / 1000.0
                    if (dtNext <= 0.0 || dtNext > maxStepSeconds) break
                    b++
                }
                val ta = timeMs(input[a])
                val tb = timeMs(input[b])
                if (b > a && ta != null && tb != null && !u[a].isNaN() && !u[b].isNaN()) {
                    val du = u[b] - u[a]
                    val y = abs(du)
                    if (y > max(threshold, 1.0)) {
                        val steps = DoubleArray(b - a + 1)
                        var x = 0.0
                        var sensorOk = true
                        for (k in a + 1..b) {
                            val tk0 = timeMs(input[k - 1])
                            val tk1 = timeMs(input[k])
                            if (tk0 == null || tk1 == null) {
                                sensorOk = false
                                break
                            }
                            val dt = (tk1 - tk0) / 1000.0
                            if (dt <= 0.0 || dt > maxStepSeconds) {
                                sensorOk = false
                                break
                            }
                            val s1 = sensorSpeedAt(k - 1)
                            val s2 = sensorSpeedAt(k)
                            if (s1 == null && s2 == null) {
                                sensorOk = false
                                break
                            }
                            val speed = if (s1 != null && s2 != null) (s1 + s2) / 2.0 else (s1 ?: s2!!)
                            val step = speed * dt
                            steps[k - a] = step
                            x += step
                        }
                        if (sensorOk && x > 0.0 && abs(x - y) / y <= tolerance) {
                            val dirSign = if (du >= 0.0) 1.0 else -1.0
                            val scale = y / x
                            var cum = 0.0
                            val startU = u[a]
                            for (k in a + 1..b) {
                                cum += steps[k - a]
                                u[k] = startU + dirSign * min(y, cum * scale)
                            }
                            u[b] = startU + dirSign * y
                        }
                    }
                }
                i = b + 1
            }
        }

        // Replace coordinates only where the source point differs from the
        // reference sample (or has no GPS).
        val replacedValid = BooleanArray(n)
        val validDeviation = DoubleArray(n) { Double.POSITIVE_INFINITY }
        for (i in 0 until n) {
            val vtx = sampleRoute(route, u[i], closed) ?: continue
            if (!Geo.isValidCoordinate(vtx.lat, vtx.lon)) continue
            if (valid[i] && !frozen[i]) {
                val dist = Geo.distanceMeters(input[i].lat!!, input[i].lon!!, vtx.lat, vtx.lon)
                if (dist <= threshold + 1e-6) continue
                val local = projectNear(
                    route, u[i], input[i].lat!!, input[i].lon!!, max(threshold, 30.0)
                )
                if (local != null && local.distance <= threshold + 1e-6) {
                    u[i] = local.u
                    continue
                }
                validDeviation[i] = local?.distance ?: dist
                replacedValid[i] = true
            }
            outLat[i] = vtx.lat
            outLon[i] = vtx.lon
        }
        // Keep tiny isolated blocks that only barely exceed the tolerance:
        // snapping three points at 10.2 m to the line makes a visible zigzag.
        var blockStart = 0
        while (blockStart < n) {
            if (!replacedValid[blockStart]) { blockStart++; continue }
            var blockEnd = blockStart
            while (blockEnd + 1 < n && replacedValid[blockEnd + 1]) blockEnd++
            val length = blockEnd - blockStart + 1
            var maxDeviation = 0.0
            for (k in blockStart..blockEnd) maxDeviation = max(maxDeviation, validDeviation[k])
            val leftKept = blockStart == 0 || (valid[blockStart - 1] && !replacedValid[blockStart - 1])
            val rightKept = blockEnd == n - 1 || (valid[blockEnd + 1] && !replacedValid[blockEnd + 1])
            if (length <= 3 && leftKept && rightKept && maxDeviation <= threshold * 1.05 + 1e-6) {
                for (k in blockStart..blockEnd) {
                    outLat[k] = input[k].lat
                    outLon[k] = input[k].lon
                }
            }
            blockStart = blockEnd + 1
        }

        val inserted = buildGapPoints(
            input, u, fillElevation, settings.repairAutoPause
        ) { sampleRoute(route, it, closed) }

        // Speed repair ("размазать" fast interval over slower neighbours).
        val byIdx = inserted.withIndex().groupBy { it.value.afterIndex }
        val seq = ArrayList<SeqPoint>(n + inserted.size)
        for (i in 0 until n) {
            seq.add(SeqPoint(outLat[i] ?: Double.NaN, outLon[i] ?: Double.NaN, u[i], times[i], i, -1))
            byIdx[i]?.forEach { (insIdx, gp) ->
                seq.add(SeqPoint(gp.lat, gp.lon, gp.u, gp.time.toEpochMilli(), -1, insIdx))
            }
        }
        val maxSmoothPasses = min(20000, max(500, seq.size * 3))
        for (pass in 0 until maxSmoothPasses) {
            var fixedOne = false
            for (k in 1 until seq.size) {
                val prev = seq[k - 1]
                val cur = seq[k]
                val dt = (cur.t - prev.t) / 1000.0
                if (dt <= 0.0) continue
                val meters = if (prev.lat.isNaN() || prev.lon.isNaN() || cur.lat.isNaN() || cur.lon.isNaN()) {
                    0.0
                } else {
                    Geo.distanceMeters(prev.lat, prev.lon, cur.lat, cur.lon)
                }
                if (meters / dt <= smoothLimit) continue
                var lw = max(0, k - 2)
                var rw = min(seq.size - 1, k + 1)
                if (rw - lw < 2) {
                    if (rw < seq.size - 1) rw++ else if (lw > 0) lw--
                }
                fun windowSpeed(): Double {
                    val wdt = (seq[rw].t - seq[lw].t) / 1000.0
                    return abs(seq[rw].u - seq[lw].u) / max(0.001, wdt)
                }
                var guard = 0
                while (windowSpeed() > smoothLimit * 0.92 && guard++ < seq.size) {
                    val leftOk = lw > 0
                    val rightOk = rw < seq.size - 1
                    if (!leftOk && !rightOk) break
                    var left = false
                    if (leftOk && rightOk) {
                        val dtL = (seq[lw].t - seq[lw - 1].t) / 1000.0
                        val dtR = (seq[rw + 1].t - seq[rw].t) / 1000.0
                        val spL = if (dtL > 0.0) abs(seq[lw].u - seq[lw - 1].u) / dtL else Double.POSITIVE_INFINITY
                        val spR = if (dtR > 0.0) abs(seq[rw + 1].u - seq[rw].u) / dtR else Double.POSITIVE_INFINITY
                        left = spL <= spR
                    } else {
                        left = leftOk
                    }
                    if (left) lw-- else rw++
                }
                val totalT = (seq[rw].t - seq[lw].t) / 1000.0
                if (totalT > 0.0) {
                    for (j in lw + 1 until rw) {
                        val f = (seq[j].t - seq[lw].t) / 1000.0 / totalT
                        val uu = seq[lw].u + (seq[rw].u - seq[lw].u) * f
                        val vtx = sampleRoute(route, uu, closed) ?: continue
                        seq[j].u = uu
                        seq[j].lat = vtx.lat
                        seq[j].lon = vtx.lon
                    }
                }
                fixedOne = true
                break
            }
            if (!fixedOne) break
        }
        for (sp in seq) {
            if (sp.orig >= 0) {
                u[sp.orig] = sp.u
                outLat[sp.orig] = if (sp.lat.isNaN()) null else sp.lat
                outLon[sp.orig] = if (sp.lon.isNaN()) null else sp.lon
            } else if (sp.ins >= 0) {
                val gp = inserted[sp.ins]
                gp.lat = sp.lat
                gp.lon = sp.lon
                if (fillElevation) {
                    gp.ele = sampleRoute(route, sp.u, closed)?.ele
                }
            }
        }
        val insertedPoints = inserted.map {
            InsertedPoint(
                it.afterIndex, it.lat, it.lon, it.ele, it.time,
                it.speedMetersPerSecond, it.cadence, it.hr, it.power
            )
        }
        // Missing elevation is filled from the reference sample for every
        // source point (including points whose coordinates were kept).
        if (fillElevation) {
            for (i in 0 until n) {
                if (ele[i] != null) continue
                val vtx = sampleRoute(route, u[i], closed) ?: continue
                if (vtx.ele != null) {
                    ele[i] = vtx.ele
                    elevationFilled[i] = true
                }
            }
        }

        var problemBlocks = 0
        var inBad = false
        var unresolved = 0
        var changedTotal = 0
        var missingTotal = 0
        for (i in 0 until n) {
            val changed = !valid[i] ||
                abs((input[i].lat ?: 0.0) - (outLat[i] ?: 0.0)) > 1e-9 ||
                abs((input[i].lon ?: 0.0) - (outLon[i] ?: 0.0)) > 1e-9
            coordinateChanged[i] = changed
            if (changed) {
                changedTotal++
                if (!valid[i]) missingTotal++
                if (!inBad) { problemBlocks++; inBad = true }
            } else {
                inBad = false
            }
            if (!Geo.isValidCoordinate(outLat[i], outLon[i])) unresolved++
        }

        var maxDeviationBefore = 0.0
        var maxDeviationCapped = false
        val searchRadius = max(300.0, threshold * 4.0)
        for (i in 0 until n) {
            if (!valid[i]) continue
            val projection = reference.nearest(input[i].lat!!, input[i].lon!!, searchRadius)
            if (projection == null) {
                maxDeviationCapped = true
                continue
            }
            maxDeviationBefore = max(maxDeviationBefore, projection.distance)
        }
        val afterDeviation = deviationFromReference(
            outLat, outLon, insertedPoints, searchRadius
        )

        if (!hasAnyCoordinate) warnings.add(FixWarning.NO_GPS_RECONSTRUCTED)
        if (changedTotal > n / 2) warnings.add(FixWarning.LARGE_CHANGES)
        if (unresolved > 0) warnings.add(FixWarning.NO_REFERENCE_COVERAGE)
        if (changedTotal == 0 && insertedPoints.isEmpty()) warnings.add(FixWarning.NOTHING_TO_FIX)

        return FixResult(
            lat = outLat, lon = outLon, ele = ele,
            coordinateChanged = coordinateChanged,
            elevationFilled = elevationFilled,
            stats = makeStats(
                totalPoints = n + insertedPoints.size,
                fixedCoordinates = changedTotal,
                missingCoordinates = missingTotal,
                filledElevations = elevationFilled.count { it },
                problemBlocks = problemBlocks,
                unresolvedPoints = unresolved,
                maxDeviationBefore = maxDeviationBefore,
                maxDeviationCapped = maxDeviationCapped,
                maxJumpBefore = maxJumpBefore,
                distanceBefore = distanceBefore,
                distanceAfter = distanceWithInserted(outLat, outLon, insertedPoints),
                speedLimit = speedLimitStats,
                reconstructedCoordinates = if (hasAnyCoordinate) 0 else changedTotal,
                insertedPoints = insertedPoints.size,
                maxDeviationAfter = afterDeviation.first,
                maxDeviationAfterCapped = afterDeviation.second
            ),
            warnings = warnings,
            inserted = insertedPoints
        )
    }

    private fun taOk(ta: Long?, tb: Long?): Boolean = ta != null && tb != null

    /**
     * Consecutive points with the same coordinates (GPS frozen) while the
     * recording's distance keeps growing are a frozen GPS run, not a stop:
     * they must not become progress anchors and their coordinates are always
     * rebuilt from the reference.
     */
    private fun detectFrozenFlags(
        input: List<TrackPoint>,
        d: DoubleArray,
        valid: BooleanArray,
        times: LongArray
    ): BooleanArray {
        val n = input.size
        val frozen = BooleanArray(n)
        var i = 0
        while (i < n) {
            if (!valid[i]) { i++; continue }
            var j = i
            while (j + 1 < n && valid[j + 1] &&
                Geo.distanceMeters(
                    input[j].lat!!, input[j].lon!!,
                    input[j + 1].lat!!, input[j + 1].lon!!
                ) <= 0.5
            ) {
                j++
            }
            if (j - i >= 2) {
                val t0 = times[i].takeIf { it != Long.MIN_VALUE }
                val t1 = times[j].takeIf { it != Long.MIN_VALUE }
                val duration = if (t0 != null && t1 != null) (t1 - t0) / 1000.0 else 0.0
                val moved = d[j] - d[i]
                if (duration > 0.0 && moved >= 10.0) {
                    for (k in i..j) frozen[k] = true
                }
            }
            i = j + 1
        }
        return frozen
    }

    private fun repairMultiPath(input: List<TrackPoint>, speedLimitStats: Double): FixResult {
        val n = input.size
        val lat = Array<Double?>(n) { input[it].lat }
        val lon = Array<Double?>(n) { input[it].lon }
        val ele = Array<Double?>(n) { input[it].ele }
        val coordinateChanged = BooleanArray(n)
        val elevationFilled = BooleanArray(n)
        val warnings = mutableSetOf(FixWarning.REFERENCE_SEGMENTS)
        val fillElevation = settings.fillMissingElevation
        val valid = BooleanArray(n) { input[it].hasCoordinates }
        val distanceBefore = distanceOfPoints(input)
        val maxJumpBefore = maxConsecutiveDistance(input)
        val totalLength = reference.totalLength
        val d = rawDistancePrefix(input)
        val totalD = d[n - 1] - d[0]
        val scale = if (totalD > 1.0) totalLength / totalD else 0.0
        val u = DoubleArray(n) { (d[it] - d[0]) * scale }
        var fixed = 0
        for (i in 0 until n) {
            val vtx = sampleReferenceOnePass(u[i]) ?: continue
            if (!Geo.isValidCoordinate(vtx.lat, vtx.lon)) continue
            if (valid[i]) {
                val dist = Geo.distanceMeters(input[i].lat!!, input[i].lon!!, vtx.lat, vtx.lon)
                if (dist <= threshold + 1e-6) continue
            }
            lat[i] = vtx.lat
            lon[i] = vtx.lon
            coordinateChanged[i] = true
            fixed++
            if (fillElevation && ele[i] == null && vtx.ele != null) {
                ele[i] = vtx.ele
                elevationFilled[i] = true
            }
        }
        val inserted = buildGapPoints(
            input, u, fillElevation, settings.repairAutoPause
        ) { sampleReferenceOnePass(it) }
            .map {
            InsertedPoint(
                it.afterIndex, it.lat, it.lon, it.ele, it.time,
                it.speedMetersPerSecond, it.cadence, it.hr, it.power
            )
        }
        val afterDeviation = deviationFromReference(
            lat, lon, inserted, max(300.0, threshold * 4.0)
        )
        if (fixed > n / 2) warnings.add(FixWarning.LARGE_CHANGES)
        return FixResult(
            lat = lat, lon = lon, ele = ele,
            coordinateChanged = coordinateChanged,
            elevationFilled = elevationFilled,
            stats = makeStats(
                totalPoints = n + inserted.size,
                fixedCoordinates = fixed,
                missingCoordinates = 0,
                filledElevations = elevationFilled.count { it },
                problemBlocks = if (fixed > 0) 1 else 0,
                unresolvedPoints = 0,
                maxDeviationBefore = 0.0,
                maxDeviationCapped = false,
                maxJumpBefore = maxJumpBefore,
                distanceBefore = distanceBefore,
                distanceAfter = distanceWithInserted(lat, lon, inserted),
                speedLimit = speedLimitStats,
                insertedPoints = inserted.size,
                maxDeviationAfter = afterDeviation.first,
                maxDeviationAfterCapped = afterDeviation.second
            ),
            warnings = warnings,
            inserted = inserted
        )
    }
}
