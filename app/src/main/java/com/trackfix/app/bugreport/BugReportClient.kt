package com.trackfix.app.bugreport

import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import org.json.JSONObject

data class BugReportFile(val name: String, val bytes: ByteArray)

data class BugReportMeta(
    val client: String,
    val version: String,
    val mode: String,
    val settings: Map<String, Any?> = emptyMap()
)

data class BugReportResult(val issueUrl: String, val issueNumber: Int)

enum class BugReportValidationError {
    NO_FILES,
    BAD_EXTENSION,
    TOO_LARGE,
    NO_COMMENT,
    BAD_EMAIL
}

class BugReportException(message: String) : Exception(message)

object BugReportClient {
    const val MAX_TOTAL_BYTES = 20 * 1024 * 1024
    private const val CONNECT_TIMEOUT_MS = 15_000
    private const val READ_TIMEOUT_MS = 30_000
    private val allowedExtensions = setOf("gpx", "fit")
    private val emailPattern = Regex("^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$")

    fun validate(files: List<BugReportFile>, comment: String, email: String): BugReportValidationError? {
        if (files.isEmpty()) return BugReportValidationError.NO_FILES
        if (files.any { extensionOf(it.name) !in allowedExtensions }) {
            return BugReportValidationError.BAD_EXTENSION
        }
        if (files.sumOf { it.bytes.size } > MAX_TOTAL_BYTES) {
            return BugReportValidationError.TOO_LARGE
        }
        if (comment.isBlank()) return BugReportValidationError.NO_COMMENT
        if (!emailPattern.matches(email.trim())) return BugReportValidationError.BAD_EMAIL
        return null
    }

    private fun extensionOf(name: String): String {
        val index = name.lastIndexOf('.')
        return if (index < 0) "" else name.substring(index + 1).lowercase()
    }

    private fun writePart(output: ByteArrayOutputStream, boundary: String, name: String, value: String) {
        output.write("--$boundary\r\n".toByteArray(Charsets.UTF_8))
        output.write("Content-Disposition: form-data; name=\"$name\"\r\n".toByteArray(Charsets.UTF_8))
        output.write("\r\n".toByteArray(Charsets.UTF_8))
        output.write(value.toByteArray(Charsets.UTF_8))
        output.write("\r\n".toByteArray(Charsets.UTF_8))
    }

    fun buildMultipart(
        boundary: String,
        files: List<BugReportFile>,
        comment: String,
        email: String,
        meta: BugReportMeta
    ): ByteArray {
        val output = ByteArrayOutputStream()
        writePart(output, boundary, "comment", comment.trim())
        writePart(output, boundary, "email", email.trim())
        writePart(output, boundary, "client", meta.client)
        writePart(output, boundary, "version", meta.version)
        writePart(output, boundary, "mode", meta.mode)
        val settings = JSONObject(meta.settings).toString()
        writePart(output, boundary, "settings", settings)
        files.forEach { file ->
            val safeName = file.name.replace("\"", "_").replace("\r", "_").replace("\n", "_")
            output.write("--$boundary\r\n".toByteArray(Charsets.UTF_8))
            output.write(
                "Content-Disposition: form-data; name=\"files\"; filename=\"$safeName\"\r\n"
                    .toByteArray(Charsets.UTF_8)
            )
            output.write("Content-Type: application/octet-stream\r\n\r\n".toByteArray(Charsets.UTF_8))
            output.write(file.bytes)
            output.write("\r\n".toByteArray(Charsets.UTF_8))
        }
        output.write("--$boundary--\r\n".toByteArray(Charsets.UTF_8))
        return output.toByteArray()
    }

    internal fun parseResponse(text: String): BugReportResult {
        val json = JSONObject(text)
        val url = json.optString("issueUrl")
        if (url.isBlank()) throw BugReportException("Response has no issue URL")
        return BugReportResult(url, json.optInt("issueNumber"))
    }

    fun submit(
        endpoint: String,
        files: List<BugReportFile>,
        comment: String,
        email: String,
        meta: BugReportMeta
    ): BugReportResult {
        val error = validate(files, comment, email)
        if (error != null) throw BugReportException(error.name)
        require(endpoint.startsWith("https://")) { "Bug-report endpoint must use HTTPS" }

        val boundary = "----TrackFixBugReport${System.currentTimeMillis()}-${UUID.randomUUID()}"
        val body = buildMultipart(boundary, files, comment, email, meta)
        val connection = URL(endpoint).openConnection() as HttpURLConnection
        connection.requestMethod = "POST"
        connection.connectTimeout = CONNECT_TIMEOUT_MS
        connection.readTimeout = READ_TIMEOUT_MS
        connection.instanceFollowRedirects = false
        connection.doOutput = true
        connection.setFixedLengthStreamingMode(body.size)
        connection.setRequestProperty("Content-Type", "multipart/form-data; boundary=$boundary")
        connection.setRequestProperty("Accept", "application/json")
        connection.setRequestProperty("User-Agent", "TrackFix/${meta.version}")

        try {
            connection.outputStream.use { it.write(body) }
            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
            if (status !in 200..299) throw BugReportException("HTTP $status: ${text.take(200)}")
            return parseResponse(text)
        } finally {
            connection.disconnect()
        }
    }
}
