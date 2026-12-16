package com.trackfix.app.roadsnap

import com.trackfix.app.core.Geo
import com.trackfix.app.core.RefVertex
import com.trackfix.app.core.TrackPoint
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL

data class RoadSnapServiceStats(
    val inputPoints: Int = 0,
    val validPoints: Int = 0,
    val simplifiedPoints: Int = 0,
    val toleranceMeters: Double = 0.0,
    val chunks: Int = 0,
    val requests: Int = 0,
    val matchedCount: Int = 0,
    val shapes: Int = 0
)

data class RoadSnapResponse(
    val paths: List<List<RefVertex>>,
    val profile: String,
    val service: String,
    val stats: RoadSnapServiceStats,
    val warnings: List<String>
)

data class RoadSnapSummary(
    val profile: String,
    val service: String,
    val matchedCount: Int,
    val considered: Int,
    val changedCount: Int,
    val averageDeviationBefore: Double,
    val averageDeviationAfter: Double,
    val maxDeviationBefore: Double,
    val maxDeviationAfter: Double,
    val offRoadBefore: Int,
    val offRoadAfter: Int,
    val chunks: Int,
    val requests: Int,
    val tracePoints: Int,
    val simplifiedPoints: Int
)

class RoadSnapException(
    val code: String,
    message: String,
    val details: String? = null
) : Exception(message)

data class RoadSnapHttpResponse(val status: Int, val body: String)

data class RoadSnapAttempt(
    val attempt: Int,
    val maxAttempts: Int,
    val retrying: Boolean = false,
    val previousErrorCode: String? = null
)

interface RoadSnapTransport {
    fun post(url: String, body: ByteArray, headers: Map<String, String>): RoadSnapHttpResponse
}

/**
 * Android client for the TrackFix road-snap server endpoint (/road-snap).
 *
 * The track is simplified with Ramer-Douglas-Peucker before sending so a long
 * recording fits the public Valhalla point budget. The server talks to
 * Valhalla/OSRM and returns road geometry only; timestamps, sensors and
 * elevation never leave the device. FixEngine applies that geometry locally
 * with TrackFixer.
 */
object RoadSnapClient {
    const val DEFAULT_SIMPLIFY_TOLERANCE_METERS = 1.5
    const val DEFAULT_MAX_TRACE_POINTS = 1200
    const val MAX_POINTS = 30000
    const val MAX_BODY_BYTES = 2 * 1024 * 1024
    const val MAX_RESPONSE_BYTES = 8 * 1024 * 1024
    const val CONNECT_TIMEOUT_MS = 15_000
    const val READ_TIMEOUT_MS = 45_000
    const val DEFAULT_MAX_ATTEMPTS = 3
    const val DEFAULT_RETRY_DELAY_MS = 1_500L

    private const val USER_AGENT = "TrackFix-Android/1.10.0 (road-snap)"

    private fun isFiniteNumber(value: Any?): Boolean =
        value is Number && value.toDouble().isFinite()

    private fun keepRdpIndices(
        points: List<TrackPoint>,
        validIndices: List<Int>,
        toleranceMeters: Double
    ): List<Int> {
        val count = validIndices.size
        if (count <= 2 || !(toleranceMeters > 0.0)) return validIndices.toList()
        val keep = BooleanArray(count)
        keep[0] = true
        keep[count - 1] = true
        val stack = ArrayDeque<IntArray>()
        stack.add(intArrayOf(0, count - 1))
        while (stack.isNotEmpty()) {
            val range = stack.removeLast()
            val a = range[0]
            val b = range[1]
            if (b - a < 2) continue
            val first = points[validIndices[a]]
            val last = points[validIndices[b]]
            var maxDistance = -1.0
            var maxIndex = -1
            for (pos in a + 1 until b) {
                val point = points[validIndices[pos]]
                val projection = Geo.projectOnSegment(
                    point.lat!!, point.lon!!,
                    first.lat!!, first.lon!!,
                    last.lat!!, last.lon!!
                )
                if (projection.distance > maxDistance) {
                    maxDistance = projection.distance
                    maxIndex = pos
                }
            }
            if (maxDistance > toleranceMeters && maxIndex >= 0) {
                keep[maxIndex] = true
                stack.add(intArrayOf(a, maxIndex))
                stack.add(intArrayOf(maxIndex, b))
            }
        }
        val result = ArrayList<Int>(count)
        for (i in 0 until count) {
            if (keep[i]) result.add(validIndices[i])
        }
        return result
    }

    /**
     * Ramer-Douglas-Peucker simplification of a track. Returns the original
     * points whose indices are kept, so timestamps and all fields survive.
     */
    fun simplifyPoints(
        points: List<TrackPoint>,
        toleranceMeters: Double = DEFAULT_SIMPLIFY_TOLERANCE_METERS,
        maxTracePoints: Int = DEFAULT_MAX_TRACE_POINTS
    ): List<TrackPoint> {
        val validIndices = ArrayList<Int>(points.size)
        for (i in points.indices) {
            if (points[i].hasCoordinates) validIndices.add(i)
        }
        if (validIndices.size <= 2) return validIndices.map { points[it] }
        var tolerance = if (toleranceMeters.isFinite() && toleranceMeters > 0.0) toleranceMeters else 0.0
        var kept = if (tolerance > 0.0) {
            keepRdpIndices(points, validIndices, tolerance)
        } else {
            validIndices.toList()
        }
        var guard = 0
        while (maxTracePoints > 0 && kept.size > maxTracePoints && guard < 12) {
            tolerance = if (tolerance > 0.0) tolerance * 1.5 else 1.0
            kept = keepRdpIndices(points, validIndices, tolerance)
            guard++
        }
        return kept.map { points[it] }
    }

    fun buildRequestBody(
        points: List<TrackPoint>,
        profile: String = "auto",
        activityType: String? = null,
        simplifyToleranceMeters: Double = DEFAULT_SIMPLIFY_TOLERANCE_METERS,
        maxTracePoints: Int = DEFAULT_MAX_TRACE_POINTS
    ): String {
        if (points.size > MAX_POINTS) {
            throw RoadSnapException("invalid_input", "Track has too many points.")
        }
        val simplified = simplifyPoints(points, simplifyToleranceMeters, maxTracePoints)
        if (simplified.size < 2) {
            throw RoadSnapException("not_enough_points", "Track has fewer than 2 valid GPS points.")
        }
        val root = JSONObject()
        val array = JSONArray()
        for (point in simplified) {
            val item = JSONObject()
            item.put("lat", point.lat)
            item.put("lon", point.lon)
            point.time?.let { item.put("timeMs", it.toEpochMilli()) }
            array.put(item)
        }
        root.put("points", array)
        root.put("profile", profile.ifBlank { "auto" })
        if (!activityType.isNullOrBlank()) root.put("activityType", activityType)
        if (simplifyToleranceMeters.isFinite() && simplifyToleranceMeters > 0.0) {
            root.put("simplifyToleranceMeters", simplifyToleranceMeters)
        }
        return root.toString()
    }

    private fun parseErrorCode(status: Int): String = when (status) {
        429 -> "rate_limited"
        504 -> "timeout"
        in 400..499 -> "bad_request"
        else -> "server_error"
    }

    private fun parseResponse(text: String): RoadSnapResponse {
        val root = try {
            JSONObject(text)
        } catch (e: Exception) {
            throw RoadSnapException("bad_response", "Road service returned invalid JSON.")
        }
        if (!root.optBoolean("ok", true)) {
            val error = root.optJSONObject("error")
            val code = error?.optString("code")?.takeIf { it.isNotBlank() } ?: "server_error"
            val message = error?.optString("message")?.takeIf { it.isNotBlank() }
                ?: "Road service returned an error."
            throw RoadSnapException(code, message)
        }
        val pathsArray = root.optJSONArray("paths")
        if (pathsArray == null) {
            throw RoadSnapException("bad_response", "Road service response has no paths.")
        }
        val paths = ArrayList<List<RefVertex>>()
        for (i in 0 until pathsArray.length()) {
            val pathArray = pathsArray.optJSONArray(i) ?: continue
            val path = ArrayList<RefVertex>()
            for (j in 0 until pathArray.length()) {
                val item = pathArray.optJSONObject(j) ?: continue
                if (!isFiniteNumber(item.opt("lat")) || !isFiniteNumber(item.opt("lon"))) continue
                val lat = item.optDouble("lat")
                val lon = item.optDouble("lon")
                if (!Geo.isValidCoordinate(lat, lon)) continue
                path.add(RefVertex(lat, lon, null))
            }
            if (path.size >= 2) paths.add(path)
        }
        if (paths.isEmpty()) {
            throw RoadSnapException("no_match", "Road service returned no road geometry.")
        }
        val statsJson = root.optJSONObject("stats")
        val stats = if (statsJson == null) {
            RoadSnapServiceStats()
        } else {
            RoadSnapServiceStats(
                inputPoints = statsJson.optInt("inputPoints", 0),
                validPoints = statsJson.optInt("validPoints", 0),
                simplifiedPoints = statsJson.optInt("simplifiedPoints", 0),
                toleranceMeters = statsJson.optDouble("toleranceMeters", 0.0),
                chunks = statsJson.optInt("chunks", 0),
                requests = statsJson.optInt("requests", 0),
                matchedCount = statsJson.optInt("matchedCount", 0),
                shapes = statsJson.optInt("shapes", 0)
            )
        }
        val warnings = ArrayList<String>()
        val warningsArray = root.optJSONArray("warnings")
        if (warningsArray != null) {
            for (i in 0 until warningsArray.length()) {
                val warning = warningsArray.optString(i, "")
                if (warning.isNotBlank()) warnings.add(warning)
            }
        }
        return RoadSnapResponse(
            paths = paths,
            profile = root.optString("profile", "auto").ifBlank { "auto" },
            service = root.optString("service", "valhalla").ifBlank { "valhalla" },
            stats = stats,
            warnings = warnings
        )
    }

    internal fun parseHttpError(status: Int, body: String): RoadSnapException {
        var code: String? = null
        var message: String? = null
        try {
            val json = JSONObject(body)
            val error = json.optJSONObject("error")
            if (error != null) {
                code = error.optString("code").takeIf { it.isNotBlank() }
                message = error.optString("message").takeIf { it.isNotBlank() }
            }
            if (code == null) {
                code = json.optString("code").takeIf { it.isNotBlank() }
                message = json.optString("message").takeIf { it.isNotBlank() }
            }
        } catch (_: Exception) {
            // Plain-text or empty error response.
        }
        if (code.isNullOrBlank()) code = parseErrorCode(status)
        if (message.isNullOrBlank()) message = "Road service error (HTTP $status)."
        return RoadSnapException(code, message)
    }

    private fun readLimited(stream: InputStream, limit: Int): String {
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(8192)
        var total = 0
        try {
            while (true) {
                val read = stream.read(buffer)
                if (read < 0) break
                total += read
                if (total > limit) {
                    throw RoadSnapException("bad_response", "Road service response is too large.")
                }
                output.write(buffer, 0, read)
            }
        } finally {
            try { stream.close() } catch (_: IOException) { }
        }
        return output.toString("UTF-8")
    }

    private object HttpUrlTransport : RoadSnapTransport {
        override fun post(url: String, body: ByteArray, headers: Map<String, String>): RoadSnapHttpResponse {
            val connection = URL(url).openConnection() as HttpURLConnection
            connection.requestMethod = "POST"
            connection.connectTimeout = CONNECT_TIMEOUT_MS
            connection.readTimeout = READ_TIMEOUT_MS
            connection.instanceFollowRedirects = false
            connection.doOutput = true
            connection.setFixedLengthStreamingMode(body.size)
            connection.setRequestProperty("Content-Type", "application/json")
            connection.setRequestProperty("Accept", "application/json")
            connection.setRequestProperty("User-Agent", USER_AGENT)
            for ((name, value) in headers) connection.setRequestProperty(name, value)
            try {
                connection.outputStream.use { it.write(body) }
                val status = connection.responseCode
                val stream = if (status in 200..299) {
                    connection.inputStream
                } else {
                    connection.errorStream
                }
                val text = if (stream != null) readLimited(stream, MAX_RESPONSE_BYTES) else ""
                return RoadSnapHttpResponse(status, text)
            } finally {
                connection.disconnect()
            }
        }
    }

    /**
     * Simplify and send the track to the road-snap endpoint, then parse the
     * returned road geometry. [transport] is injectable for unit tests.
     *
     * Transient network/timeout/5xx failures are retried automatically (the
     * server and CDN occasionally drop a request); validation errors and
     * no-match answers are returned immediately.
     */
    fun snap(
        endpoint: String,
        points: List<TrackPoint>,
        profile: String = "auto",
        activityType: String? = null,
        simplifyToleranceMeters: Double = DEFAULT_SIMPLIFY_TOLERANCE_METERS,
        maxTracePoints: Int = DEFAULT_MAX_TRACE_POINTS,
        transport: RoadSnapTransport? = null,
        maxAttempts: Int = DEFAULT_MAX_ATTEMPTS,
        retryDelayMs: Long = DEFAULT_RETRY_DELAY_MS,
        onAttempt: ((RoadSnapAttempt) -> Unit)? = null
    ): RoadSnapResponse {
        if (points.isEmpty()) {
            throw RoadSnapException("invalid_input", "Track has no points.")
        }
        if (points.count { it.hasCoordinates } < 2) {
            throw RoadSnapException("not_enough_points", "Track has fewer than 2 valid GPS points.")
        }
        val trimmedEndpoint = endpoint.trim()
        if (trimmedEndpoint.isEmpty()) {
            throw RoadSnapException("bad_request", "Road snapping endpoint is empty.")
        }
        if (transport == null && !trimmedEndpoint.startsWith("https://")) {
            throw RoadSnapException("bad_request", "Road snapping endpoint must use HTTPS.")
        }
        val bodyText = buildRequestBody(
            points, profile, activityType, simplifyToleranceMeters, maxTracePoints
        )
        val body = bodyText.toByteArray(Charsets.UTF_8)
        if (body.size > MAX_BODY_BYTES) {
            throw RoadSnapException("invalid_input", "Track is too large to send.")
        }
        val transportImpl = transport ?: HttpUrlTransport
        val attempts = maxAttempts.coerceAtLeast(1)
        var attempt = 1
        var previousErrorCode: String? = null
        while (true) {
            onAttempt?.invoke(
                RoadSnapAttempt(
                    attempt = attempt,
                    maxAttempts = attempts,
                    retrying = attempt > 1,
                    previousErrorCode = previousErrorCode
                )
            )
            val error: RoadSnapException = try {
                val response = transportImpl.post(trimmedEndpoint, body, emptyMap())
                if (response.status in 200..299) {
                    return parseResponse(response.body)
                }
                parseHttpError(response.status, response.body)
            } catch (e: RoadSnapException) {
                e
            } catch (e: SocketTimeoutException) {
                RoadSnapException("timeout", "Road service timed out.")
            } catch (e: IOException) {
                RoadSnapException(
                    "network",
                    "Could not reach road service: ${e.message ?: "network error"}"
                )
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
                throw RoadSnapException("network", "Road service request was cancelled.")
            } catch (e: Exception) {
                RoadSnapException("bad_request", e.message ?: "Road service request failed.")
            }
            if (!isRetryable(error.code) || attempt >= attempts) throw error
            previousErrorCode = error.code
            val delay = retryDelayMs.coerceAtLeast(0L) * attempt
            if (delay > 0L) {
                try {
                    Thread.sleep(delay)
                } catch (e: InterruptedException) {
                    Thread.currentThread().interrupt()
                    throw RoadSnapException("network", "Road service request was cancelled.")
                }
            }
            attempt++
        }
    }

    private fun isRetryable(code: String): Boolean =
        code == "timeout" || code == "network" || code == "server_error"
}
