package com.trackfix.app.update

import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.Locale

/**
 * The latest stable GitHub release with an Android APK asset.
 * [apkUrl] is the GitHub asset API URL, or null when the release has no
 * `.apk` attachment.
 */
data class GitHubRelease(
    val tag: String,
    val version: String,
    val apkUrl: String?,
    val apkName: String?,
    val apkSize: Long
)

/**
 * Reads the latest release from the public TrackFix GitHub repository and
 * downloads its APK. No token is needed: the repository is public.
 */
object GitHubUpdate {
    const val REPO_URL = "https://github.com/RomanLyavin/TrackFix"
    const val API_URL =
        "https://api.github.com/repos/RomanLyavin/TrackFix/releases/latest"

    private const val MAX_APK_BYTES = 80L * 1024L * 1024L
    private const val CONNECT_TIMEOUT_MS = 15_000
    private const val READ_TIMEOUT_MS = 30_000
    private const val MAX_REDIRECTS = 5

    // GitHub serves release files from a few well-known hosts. Anything else
    // (a compromised API response, a typo) must not be able to point the app
    // at an arbitrary server.
    private val allowedHosts = setOf(
        "github.com",
        "api.github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com"
    )

    fun parseLatestRelease(json: String): GitHubRelease? {
        val root = JSONObject(json)
        if (root.optBoolean("draft", false) || root.optBoolean("prerelease", false)) {
            return null
        }
        val tag = root.optString("tag_name").trim()
        if (tag.isEmpty()) return null
        val version = normalizeTag(tag)
        val assets = root.optJSONArray("assets")
            ?: return GitHubRelease(tag, version, null, null, 0L)

        var best: JSONObject? = null
        for (index in 0 until assets.length()) {
            val asset = assets.optJSONObject(index) ?: continue
            val name = asset.optString("name")
            if (!name.endsWith(".apk", ignoreCase = true)) continue
            if (best == null) {
                best = asset
                continue
            }
            val bestName = best.optString("name")
            val exact = name.contains(version, ignoreCase = true)
            val bestExact = bestName.contains(version, ignoreCase = true)
            if (exact && !bestExact) best = asset
        }

        val apk = best ?: return GitHubRelease(tag, version, null, null, 0L)
        val apiUrl = apk.optString("url").takeIf { it.isNotBlank() }
        val browserUrl = apk.optString("browser_download_url").takeIf { it.isNotBlank() }
        return GitHubRelease(
            tag = tag,
            version = version,
            apkUrl = apiUrl ?: browserUrl,
            apkName = apk.optString("name").takeIf { it.isNotBlank() },
            apkSize = apk.optLong("size", 0L).coerceAtLeast(0L)
        )
    }

    /** Converts `v1.7.1` or `1.7.1-beta` to `1.7.1`. */
    fun normalizeTag(tag: String): String =
        tag.trim()
            .removePrefix("v")
            .removePrefix("V")
            .substringBefore('-')
            .substringBefore('+')

    fun isNewer(remote: String, current: String): Boolean =
        compareVersions(remote, current) > 0

    /**
     * Compares numeric version parts. A missing part is treated as zero, so
     * `1.7` and `1.7.0` are equal. Invalid versions compare as equal.
     */
    fun compareVersions(first: String, second: String): Int {
        val left = numericParts(first) ?: return 0
        val right = numericParts(second) ?: return 0
        val size = maxOf(left.size, right.size)
        for (index in 0 until size) {
            val a = left.getOrElse(index) { 0 }
            val b = right.getOrElse(index) { 0 }
            if (a != b) return a.compareTo(b)
        }
        return 0
    }

    fun fetchLatest(currentVersion: String): GitHubRelease {
        val connection = openFollowingRedirects(
            API_URL,
            currentVersion,
            "application/vnd.github+json"
        )
        try {
            val code = connection.responseCode
            if (code != HttpURLConnection.HTTP_OK) {
                throw IOException("GitHub HTTP $code")
            }
            val json = connection.inputStream.bufferedReader().use { it.readText() }
            return parseLatestRelease(json)
                ?: throw IOException("GitHub release has no version")
        } finally {
            connection.disconnect()
        }
    }

    fun downloadApk(
        url: String,
        target: File,
        expectedSize: Long,
        currentVersion: String,
        onProgress: (Int) -> Unit
    ): File {
        if (!isAllowedUrl(url)) {
            throw IOException("APK URL is not allowed")
        }
        if (expectedSize > MAX_APK_BYTES) {
            throw IOException("APK is too large")
        }
        var connection: HttpURLConnection? = null
        try {
            connection = openFollowingRedirects(
                url,
                currentVersion,
                "application/octet-stream"
            )
            val code = connection.responseCode
            if (code != HttpURLConnection.HTTP_OK) {
                throw IOException("APK HTTP $code")
            }
            val total = connection.contentLengthLong.takeIf { it > 0L }
                ?: expectedSize
            if (total > MAX_APK_BYTES) throw IOException("APK is too large")

            target.parentFile?.mkdirs()
            var downloaded = 0L
            connection.inputStream.use { input ->
                FileOutputStream(target).use { output ->
                    val buffer = ByteArray(64 * 1024)
                    while (true) {
                        val read = input.read(buffer)
                        if (read < 0) break
                        downloaded += read
                        if (downloaded > MAX_APK_BYTES) {
                            throw IOException("APK is too large")
                        }
                        output.write(buffer, 0, read)
                        if (total > 0L) {
                            val percent = ((downloaded * 100L) / total)
                                .toInt()
                                .coerceIn(0, 100)
                            onProgress(percent)
                        }
                    }
                }
            }
            if (downloaded <= 0L) throw IOException("Downloaded APK is empty")
            return target
        } catch (e: Exception) {
            // Never leave a partial APK behind: a retry must start clean.
            target.delete()
            throw e
        } finally {
            connection?.disconnect()
        }
    }

    internal fun isAllowedUrl(url: String): Boolean {
        return try {
            val parsed = URL(url)
            parsed.protocol.equals("https", ignoreCase = true) &&
                parsed.host.lowercase(Locale.US) in allowedHosts
        } catch (e: Exception) {
            false
        }
    }

    private fun numericParts(version: String): List<Int>? {
        val cleaned = normalizeTag(version)
        if (cleaned.isEmpty()) return null
        val parts = cleaned.split('.')
        val result = ArrayList<Int>(parts.size)
        for (part in parts) {
            val digits = part.takeWhile { it.isDigit() }
            if (digits.isEmpty()) return null
            result.add(digits.toIntOrNull() ?: return null)
        }
        return result
    }

    /**
     * Follows redirects manually so every hop can be checked against the
     * host allowlist. [HttpURLConnection] would otherwise follow an arbitrary
     * Location header on its own.
     */
    private fun openFollowingRedirects(
        url: String,
        currentVersion: String,
        accept: String
    ): HttpURLConnection {
        var current = url
        repeat(MAX_REDIRECTS + 1) {
            if (!isAllowedUrl(current)) {
                throw IOException("URL host is not allowed")
            }
            val connection = openConnection(current, currentVersion, accept)
            val code = connection.responseCode
            if (code !in 300..399) return connection
            val location = connection.getHeaderField("Location")
            connection.disconnect()
            if (location.isNullOrBlank()) {
                throw IOException("Redirect without Location")
            }
            current = URL(URL(current), location).toString()
        }
        throw IOException("Too many redirects")
    }

    private fun openConnection(
        url: String,
        currentVersion: String,
        accept: String
    ): HttpURLConnection {
        val connection = URL(url).openConnection() as HttpURLConnection
        connection.connectTimeout = CONNECT_TIMEOUT_MS
        connection.readTimeout = READ_TIMEOUT_MS
        connection.instanceFollowRedirects = false
        connection.setRequestProperty("Accept", accept)
        connection.setRequestProperty("User-Agent", "TrackFix/$currentVersion")
        connection.setRequestProperty("X-GitHub-Api-Version", "2022-11-28")
        return connection
    }
}
