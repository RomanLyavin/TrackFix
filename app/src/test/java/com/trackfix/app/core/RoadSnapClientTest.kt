package com.trackfix.app.core

import com.trackfix.app.roadsnap.RoadSnapAttempt
import com.trackfix.app.roadsnap.RoadSnapClient
import com.trackfix.app.roadsnap.RoadSnapException
import com.trackfix.app.roadsnap.RoadSnapHttpResponse
import com.trackfix.app.roadsnap.RoadSnapResponse
import com.trackfix.app.roadsnap.RoadSnapServiceStats
import com.trackfix.app.roadsnap.RoadSnapTransport
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.net.SocketTimeoutException
import java.time.Instant

class RoadSnapClientTest {

    private val start = Instant.parse("2026-01-01T10:00:00Z")

    private fun point(
        index: Int,
        lat: Double?,
        lon: Double?,
        ele: Double? = 25.0,
        seconds: Long = index.toLong()
    ) = TrackPoint(
        lat = lat,
        lon = lon,
        ele = ele,
        time = start.plusSeconds(seconds),
        cadence = 88
    )

    private fun sourceGpx(points: List<TrackPoint>): ByteArray {
        val body = points.joinToString("\n") { p ->
            val lat = p.lat ?: 0.0
            val lon = p.lon ?: 0.0
            val ele = p.ele?.let { "<ele>$it</ele>" } ?: ""
            val time = p.time?.let { "<time>$it</time>" } ?: ""
            "<trkpt lat=\"$lat\" lon=\"$lon\">$ele$time<extensions>" +
                "<gpxtpx:TrackPointExtension><gpxtpx:cad>${p.cadence ?: 0}</gpxtpx:cad></gpxtpx:TrackPointExtension>" +
                "</extensions></trkpt>"
        }
        return ("<?xml version=\"1.0\" encoding=\"UTF-8\"?>" +
            "<gpx xmlns=\"http://www.topografix.com/GPX/1/1\" version=\"1.1\" creator=\"test\"" +
            " xmlns:gpxtpx=\"http://www.garmin.com/xmlschemas/TrackPointExtension/v2\">" +
            "<trk><trkseg>$body</trkseg></trk></gpx>").toByteArray(Charsets.UTF_8)
    }

    @Test
    fun rdpKeepsEndpointsAndBumpAndDropsStraightPoints() {
        val points = (0..100).map { i ->
            val lon = 37.62 + if (i == 50) 0.00007 else 0.0
            point(i, 55.75 + i * 0.00001, lon)
        }
        val simplified = RoadSnapClient.simplifyPoints(points, 1.5)
        assertTrue("expected simplification, got ${simplified.size}", simplified.size < 20)
        assertEquals(points.first().time, simplified.first().time)
        assertEquals(points.last().time, simplified.last().time)
        val keptTimes = simplified.map { it.time }.toSet()
        assertTrue("bump point must be kept", points[50].time in keptTimes)
    }

    @Test
    fun rdpRespectsMaxTracePointsBudget() {
        val points = (0 until 2000).map { i ->
            point(i, 55.75 + i * 0.00001, 37.62 + if (i % 2 == 0) 0.00004 else -0.00004)
        }
        val simplified = RoadSnapClient.simplifyPoints(points, 1.5, maxTracePoints = 500)
        assertTrue("expected <= 500 points, got ${simplified.size}", simplified.size <= 500)
        assertTrue(simplified.size >= 2)
        assertEquals(points.first().time, simplified.first().time)
        assertEquals(points.last().time, simplified.last().time)
    }

    @Test
    fun requestBodyContainsOnlySimplifiedCoordinatesAndTime() {
        val points = (0..100).map { i ->
            val lon = 37.62 + if (i == 50) 0.00007 else 0.0
            point(i, 55.75 + i * 0.00001, lon)
        }
        val json = JSONObject(
            RoadSnapClient.buildRequestBody(points, "pedestrian", "Running", 1.5)
        )
        val shape = json.getJSONArray("points")
        assertTrue("request should be simplified, got ${shape.length()}", shape.length() < 20)
        assertEquals("pedestrian", json.getString("profile"))
        assertEquals("Running", json.getString("activityType"))
        val first = shape.getJSONObject(0)
        assertEquals(points.first().lat!!, first.getDouble("lat"), 1e-9)
        assertEquals(points.first().lon!!, first.getDouble("lon"), 1e-9)
        assertEquals(points.first().time!!.toEpochMilli(), first.getLong("timeMs"))
        assertTrue(first.has("lat") && first.has("lon"))
        assertFalse(first.has("ele"))
        assertFalse(first.has("cadence"))
    }

    @Test
    fun snapPostsToServerAndParsesRoadGeometry() {
        val points = (0..20).map { i ->
            point(i, 55.75 + i * 0.0001, 37.62 + if (i % 2 == 0) 0.0001 else -0.0001)
        }
        var seenUrl = ""
        var seenBody = ""
        val transport = object : RoadSnapTransport {
            override fun post(
                url: String,
                body: ByteArray,
                headers: Map<String, String>
            ): RoadSnapHttpResponse {
                seenUrl = url
                seenBody = String(body, Charsets.UTF_8)
                return RoadSnapHttpResponse(
                    200,
                    """
                    {
                      "ok": true,
                      "version": "1.0.0",
                      "profile": "pedestrian",
                      "service": "valhalla",
                      "paths": [[
                        {"lat": 55.75, "lon": 37.62},
                        {"lat": 55.751, "lon": 37.62},
                        {"lat": 55.752, "lon": 37.62}
                      ]],
                      "stats": {
                        "inputPoints": 21, "validPoints": 21, "simplifiedPoints": 4,
                        "toleranceMeters": 1.5, "chunks": 1, "requests": 1,
                        "matchedCount": 4, "shapes": 1
                      },
                      "warnings": []
                    }
                    """.trimIndent()
                )
            }
        }
        val endpoint = "https://example.test/road-snap"
        val result = RoadSnapClient.snap(
            endpoint = endpoint,
            points = points,
            profile = "auto",
            activityType = "Running",
            transport = transport
        )
        assertEquals(endpoint, seenUrl)
        val sent = JSONObject(seenBody)
        val sentCount = sent.getJSONArray("points").length()
        assertTrue("request should carry simplified points, got $sentCount", sentCount in 2..points.size)
        assertEquals("auto", sent.getString("profile"))
        assertEquals("Running", sent.getString("activityType"))
        assertEquals("pedestrian", result.profile)
        assertEquals(1, result.paths.size)
        assertEquals(3, result.paths[0].size)
        assertEquals(4, result.stats.matchedCount)
        assertEquals(4, result.stats.simplifiedPoints)
        assertEquals(1, result.stats.chunks)
        assertTrue(result.warnings.isEmpty())
    }

    @Test(expected = RoadSnapException::class)
    fun rateLimitedResponseThrowsWithCode() {
        val points = listOf(point(0, 55.75, 37.62), point(1, 55.751, 37.62))
        try {
            RoadSnapClient.snap(
                "https://example.test/road-snap", points,
                transport = object : RoadSnapTransport {
                    override fun post(url: String, body: ByteArray, headers: Map<String, String>) =
                        RoadSnapHttpResponse(
                            429,
                            "{\"ok\":false,\"error\":{\"code\":\"rate_limited\",\"message\":\"slow down\"}}"
                        )
                }
            )
        } catch (e: RoadSnapException) {
            assertEquals("rate_limited", e.code)
            throw e
        }
    }

    @Test
    fun timeoutAndNetworkErrorsAreDistinguished() {
        val points = listOf(point(0, 55.75, 37.62), point(1, 55.751, 37.62))
        try {
            RoadSnapClient.snap(
                "https://example.test/road-snap", points,
                transport = object : RoadSnapTransport {
                    override fun post(url: String, body: ByteArray, headers: Map<String, String>): RoadSnapHttpResponse {
                        throw SocketTimeoutException("timeout")
                    }
                },
                maxAttempts = 1
            )
            error("expected timeout")
        } catch (e: RoadSnapException) {
            assertEquals("timeout", e.code)
        }
        try {
            RoadSnapClient.snap(
                "https://example.test/road-snap", points,
                transport = object : RoadSnapTransport {
                    override fun post(url: String, body: ByteArray, headers: Map<String, String>): RoadSnapHttpResponse {
                        throw IOException("offline")
                    }
                },
                maxAttempts = 1
            )
            error("expected network")
        } catch (e: RoadSnapException) {
            assertEquals("network", e.code)
        }
    }

    private fun okRoadBody() =
        """{"ok":true,"version":"1.0.0","profile":"pedestrian","service":"valhalla",""" +
            """"paths":[[{"lat":55.75,"lon":37.62},{"lat":55.751,"lon":37.62}]],""" +
            """"stats":{"inputPoints":2,"validPoints":2,"simplifiedPoints":2,"toleranceMeters":1.5,""" +
            """"chunks":1,"requests":1,"matchedCount":2,"shapes":1},"warnings":[]}"""

    @Test
    fun transientTimeoutAndServerErrorAreRetriedAutomatically() {
        val points = listOf(point(0, 55.75, 37.62), point(1, 55.751, 37.62))
        var calls = 0
        val attempts = mutableListOf<RoadSnapAttempt>()
        val transport = object : RoadSnapTransport {
            override fun post(url: String, body: ByteArray, headers: Map<String, String>): RoadSnapHttpResponse {
                calls++
                return when (calls) {
                    1 -> throw SocketTimeoutException("timeout")
                    2 -> RoadSnapHttpResponse(
                        504,
                        "{\"ok\":false,\"error\":{\"code\":\"timeout\",\"message\":\"slow\"}}"
                    )
                    else -> RoadSnapHttpResponse(200, okRoadBody())
                }
            }
        }
        val result = RoadSnapClient.snap(
            "https://example.test/road-snap", points,
            transport = transport,
            maxAttempts = 3,
            retryDelayMs = 0L,
            onAttempt = { attempts.add(it) }
        )
        assertEquals(3, calls)
        assertEquals(listOf(1, 2, 3), attempts.map { it.attempt })
        assertEquals(listOf(false, true, true), attempts.map { it.retrying })
        assertEquals(listOf(null, "timeout", "timeout"), attempts.map { it.previousErrorCode })
        assertTrue(attempts.all { it.maxAttempts == 3 })
        assertEquals(1, result.paths.size)
    }

    @Test
    fun retryStopsAfterMaxAttemptsAndDoesNotRetryRateLimit() {
        val points = listOf(point(0, 55.75, 37.62), point(1, 55.751, 37.62))
        var timeoutCalls = 0
        try {
            RoadSnapClient.snap(
                "https://example.test/road-snap", points,
                transport = object : RoadSnapTransport {
                    override fun post(url: String, body: ByteArray, headers: Map<String, String>): RoadSnapHttpResponse {
                        timeoutCalls++
                        throw SocketTimeoutException("timeout")
                    }
                },
                maxAttempts = 3,
                retryDelayMs = 0L
            )
            error("expected timeout")
        } catch (e: RoadSnapException) {
            assertEquals("timeout", e.code)
        }
        assertEquals(3, timeoutCalls)

        var rateCalls = 0
        try {
            RoadSnapClient.snap(
                "https://example.test/road-snap", points,
                transport = object : RoadSnapTransport {
                    override fun post(url: String, body: ByteArray, headers: Map<String, String>): RoadSnapHttpResponse {
                        rateCalls++
                        return RoadSnapHttpResponse(
                            429,
                            "{\"ok\":false,\"error\":{\"code\":\"rate_limited\",\"message\":\"slow down\"}}"
                        )
                    }
                },
                maxAttempts = 3,
                retryDelayMs = 0L
            )
            error("expected rate_limited")
        } catch (e: RoadSnapException) {
            assertEquals("rate_limited", e.code)
        }
        assertEquals(1, rateCalls)
    }

    @Test
    fun noMatchInvalidJsonAndShortTrackAreRejected() {
        val two = listOf(point(0, 55.75, 37.62), point(1, 55.751, 37.62))
        try {
            RoadSnapClient.snap(
                "https://example.test/road-snap",
                listOf(point(0, 55.75, 37.62)),
                transport = object : RoadSnapTransport {
                    override fun post(url: String, body: ByteArray, headers: Map<String, String>) =
                        RoadSnapHttpResponse(200, "{}")
                }
            )
            error("expected short track error")
        } catch (e: RoadSnapException) {
            assertEquals("not_enough_points", e.code)
        }
        try {
            RoadSnapClient.snap(
                "https://example.test/road-snap", two,
                transport = object : RoadSnapTransport {
                    override fun post(url: String, body: ByteArray, headers: Map<String, String>) =
                        RoadSnapHttpResponse(
                            422,
                            "{\"ok\":false,\"error\":{\"code\":\"no_match\",\"message\":\"no roads\"}}"
                        )
                }
            )
            error("expected no_match")
        } catch (e: RoadSnapException) {
            assertEquals("no_match", e.code)
        }
        try {
            RoadSnapClient.snap(
                "https://example.test/road-snap", two,
                transport = object : RoadSnapTransport {
                    override fun post(url: String, body: ByteArray, headers: Map<String, String>) =
                        RoadSnapHttpResponse(200, "not-json")
                }
            )
            error("expected bad_response")
        } catch (e: RoadSnapException) {
            assertEquals("bad_response", e.code)
        }
    }

    @Test
    fun nonHttpsEndpointIsRejected() {
        val points = listOf(point(0, 55.75, 37.62), point(1, 55.751, 37.62))
        try {
            RoadSnapClient.snap("http://example.test/road-snap", points)
            error("expected bad_request")
        } catch (e: RoadSnapException) {
            assertEquals("bad_request", e.code)
        }
    }

    @Test
    fun realFixtureSimplifiesToFitPublicPointBudget() {
        val stream = javaClass.classLoader!!.getResourceAsStream("bug_20261212_source.fit")
        assumeTrue("Test fixture bug_20261212_source.fit is not available", stream != null)
        val bytes = stream!!.use { it.readBytes() }
        val file = FixEngine.parseTrackFile(bytes)
        val points = file.trackPoints()
        val valid = points.count { it.hasCoordinates }
        val simplified = RoadSnapClient.simplifyPoints(points, 1.5, 1200)
        assertTrue("valid=$valid simplified=${simplified.size}", simplified.size in 100..250)
        assertTrue("expected a strong simplification", simplified.size * 5 < valid)
        assertEquals(points.first { it.hasCoordinates }.time, simplified.first().time)
        assertEquals(points.last { it.hasCoordinates }.time, simplified.last().time)
    }

    @Test
    fun roadSnapGeometryIsAppliedByTrackFixerAndPreservesSensors() {
        val sourcePoints = listOf(
            point(0, 55.7500, 37.6200, ele = 25.0, seconds = 0),
            point(1, 55.7501, 37.62018, ele = 25.5, seconds = 5),
            point(2, 55.7502, 37.62018, ele = 26.0, seconds = 10),
            point(3, 55.7503, 37.6200, ele = 26.5, seconds = 15),
            point(4, 55.7504, 37.6200, ele = 27.0, seconds = 20)
        )
        val road = listOf(
            RefVertex(55.7500, 37.6200),
            RefVertex(55.7504, 37.6200)
        )
        val response = RoadSnapResponse(
            paths = listOf(road),
            profile = "pedestrian",
            service = "valhalla",
            stats = RoadSnapServiceStats(
                inputPoints = 5,
                validPoints = 5,
                simplifiedPoints = 5,
                toleranceMeters = 1.5,
                chunks = 1,
                requests = 1,
                matchedCount = 5,
                shapes = 1
            ),
            warnings = listOf("partial_match")
        )
        val settings = FixSettings(
            maxDeviationMeters = 30.0,
            fillMissingElevation = false,
            followReference = false,
            detectPauses = false,
            roadSnapMaxDeviationMeters = 10.0,
            roadSnapProfile = "pedestrian",
            roadSnapReplaceAll = false
        )
        val processed = FixEngine.processRoadSnapWithGeometry(
            sourceGpx(sourcePoints), "source.gpx", settings, response
        )
        val output = GpxCodec.parse(processed.result.outputBytes)
        assertEquals(5, output.points.size)
        val outPoints = output.trackPoints()
        for (i in sourcePoints.indices) {
            assertEquals(sourcePoints[i].time, outPoints[i].time)
            assertEquals(sourcePoints[i].cadence, outPoints[i].cadence)
            assertEquals(sourcePoints[i].ele!!, outPoints[i].ele!!, 1e-9)
        }
        // On-road points are kept untouched; the two deviating points snap to the road line.
        for (i in listOf(0, 3, 4)) {
            assertEquals(sourcePoints[i].lat!!, outPoints[i].lat!!, 1e-9)
            assertEquals(sourcePoints[i].lon!!, outPoints[i].lon!!, 1e-9)
        }
        for (i in listOf(1, 2)) {
            assertTrue(Geo.distanceMeters(outPoints[i].lat!!, outPoints[i].lon!!, sourcePoints[i].lat!!, sourcePoints[i].lon!!) > 10.0)
            assertEquals(37.62, outPoints[i].lon!!, 1e-5)
        }
        assertEquals(5, processed.snap.matchedCount)
        assertEquals(2, processed.snap.changedCount)
        assertEquals(5, processed.snap.considered)
        assertTrue(processed.snap.averageDeviationBefore > 4.0)
        assertTrue(processed.snap.averageDeviationAfter < 0.5)
        assertEquals(2, processed.snap.offRoadBefore)
        assertEquals(0, processed.snap.offRoadAfter)
        assertTrue(processed.snap.maxDeviationAfter <= 10.0)
        assertEquals(listOf("partial_match"), processed.warnings)
    }

    @Test
    fun processRoadSnapSendsSimplifiedTrackToTransport() {
        val sourcePoints = listOf(
            point(0, 55.7500, 37.6200, seconds = 0),
            point(1, 55.7501, 37.62002, seconds = 5),
            point(2, 55.7502, 37.62002, seconds = 10),
            point(3, 55.7503, 37.62002, seconds = 15),
            point(4, 55.7504, 37.6200, seconds = 20)
        )
        var sentCount = 0
        val transport = object : RoadSnapTransport {
            override fun post(url: String, body: ByteArray, headers: Map<String, String>): RoadSnapHttpResponse {
                val json = JSONObject(String(body, Charsets.UTF_8))
                sentCount = json.getJSONArray("points").length()
                // A straight road with a bend keeps only endpoints and the bend point.
                return RoadSnapHttpResponse(
                    200,
                    """
                    {
                      "ok": true, "profile": "pedestrian", "service": "valhalla",
                      "paths": [[
                        {"lat": 55.7500, "lon": 37.6200},
                        {"lat": 55.7504, "lon": 37.6200}
                      ]],
                      "stats": {
                        "inputPoints": 5, "validPoints": 5, "simplifiedPoints": 3,
                        "toleranceMeters": 1.5, "chunks": 1, "requests": 1,
                        "matchedCount": 3, "shapes": 1
                      },
                      "warnings": []
                    }
                    """.trimIndent()
                )
            }
        }
        val settings = FixSettings(
            roadSnapMaxDeviationMeters = 0.5,
            roadSnapProfile = "pedestrian"
        )
        val processed = FixEngine.processRoadSnap(
            sourceGpx(sourcePoints), "source.gpx", settings,
            endpoint = "https://example.test/road-snap", transport = transport
        )
        assertTrue("track should be simplified before sending, got $sentCount", sentCount in 2..4)
        assertEquals(5, processed.result.stats.totalPoints)
        assertEquals(5, GpxCodec.parse(processed.result.outputBytes).trackPoints().size)
        assertEquals(37.62, GpxCodec.parse(processed.result.outputBytes).trackPoints()[1].lon!!, 1e-5)
        assertEquals(3, processed.snap.changedCount)
    }

    @Test
    fun stringsXmlHasHttpsRoadSnapEndpointAndOsmAttribution() {
        var root = File(".").absoluteFile
        while (!File(root, "app/src/main/res/values/strings.xml").exists()) {
            val parent = root.parentFile ?: break
            root = parent
        }
        val xml = File(root, "app/src/main/res/values/strings.xml").readText(Charsets.UTF_8)
        fun value(name: String): String {
            val match = Regex("<string name=\"$name\">([\\s\\S]*?)</string>").find(xml)
                ?: throw AssertionError("Missing string $name")
            return match.groupValues[1]
        }
        val endpoint = value("road_snap_endpoint")
        assertTrue(endpoint.startsWith("https://"))
        assertTrue(endpoint.endsWith("/road-snap"))
        assertTrue(value("road_snap_privacy").contains("OpenStreetMap"))
        assertTrue(value("road_snap_privacy").contains("ODbL"))
        assertTrue(value("road_snap_toggle").contains("OpenStreetMap"))
        assertNotNull(value("road_snap_consent_message"))
    }
}
