package com.trackfix.app.bugreport

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class BugReportClientTest {
    private val files = listOf(
        BugReportFile("ride.gpx", ByteArray(1024)),
        BugReportFile("watch.fit", ByteArray(2048))
    )
    private val meta = BugReportMeta("android", "1.8.0", "FIX")

    @Test
    fun validReportPassesValidation() {
        assertNull(BugReportClient.validate(files, "Bug details", "runner@example.com"))
    }

    @Test
    fun invalidInputsAreRejected() {
        assertEquals(
            BugReportValidationError.NO_FILES,
            BugReportClient.validate(emptyList(), "Bug details", "runner@example.com")
        )
        assertEquals(
            BugReportValidationError.BAD_EXTENSION,
            BugReportClient.validate(
                listOf(BugReportFile("notes.txt", ByteArray(1))),
                "Bug details",
                "runner@example.com"
            )
        )
        assertEquals(
            BugReportValidationError.TOO_LARGE,
            BugReportClient.validate(
                listOf(BugReportFile("big.gpx", ByteArray(BugReportClient.MAX_TOTAL_BYTES + 1))),
                "Bug details",
                "runner@example.com"
            )
        )
        assertEquals(
            BugReportValidationError.NO_COMMENT,
            BugReportClient.validate(files, " ", "runner@example.com")
        )
        assertEquals(
            BugReportValidationError.BAD_EMAIL,
            BugReportClient.validate(files, "Bug details", "runner.example.com")
        )
    }

    @Test
    fun multipartBodyContainsFieldsAndBothAttachments() {
        val body = String(
            BugReportClient.buildMultipart("TESTBOUNDARY", files, " Bug details ", " runner@example.com ", meta),
            Charsets.UTF_8
        )
        assertTrue(body.contains("name=\"comment\"\r\n\r\nBug details"))
        assertTrue(body.contains("name=\"email\"\r\n\r\nrunner@example.com"))
        assertTrue(body.contains("name=\"client\"\r\n\r\nandroid"))
        assertTrue(body.contains("name=\"version\"\r\n\r\n1.8.0"))
        assertTrue(body.contains("name=\"files\"; filename=\"ride.gpx\""))
        assertTrue(body.contains("name=\"files\"; filename=\"watch.fit\""))
        assertTrue(body.endsWith("--TESTBOUNDARY--\r\n"))
    }

    @Test
    fun responseParserReadsIssueUrlAndNumber() {
        val result = BugReportClient.parseResponse(
            "{\"ok\":true,\"issueNumber\":42,\"issueUrl\":\"https://github.com/example/issues/42\"}"
        )
        assertEquals(42, result.issueNumber)
        assertEquals("https://github.com/example/issues/42", result.issueUrl)
    }

    @Test(expected = BugReportException::class)
    fun responseWithoutIssueUrlFails() {
        BugReportClient.parseResponse("{\"ok\":true}")
    }

    @Test
    fun androidStringsMatchTheExactRussianLabels() {
        val button = "\u043f\u043e\u0434\u0435\u043b\u0438\u0442\u044c\u0441\u044f \u0431\u0430\u0433\u043e\u043c"
        val hint = "\u0443\u043a\u0430\u0436\u0438\u0442\u0435 \u043f\u0440\u0438\u043c\u0435\u0440\u044b \u0444\u0430\u0439\u043b\u043e\u0432 \u0441 \u043e\u0448\u0438\u0431\u043a\u043e\u0439, \u0434\u043e\u0431\u0430\u0432\u044c\u0442\u0435 \u043f\u043e\u0434\u0440\u043e\u0431\u043d\u043e\u0441\u0442\u0438 - \u043a\u0430\u043a\u043e\u0439 \u0440\u0435\u0436\u0438\u043c \u0438\u0441\u043f\u043e\u043b\u044c\u0437\u043e\u0432\u0430\u043b\u0438, \u043a\u0430\u043a\u0438\u0435 \u0433\u0430\u043b\u043e\u0447\u043a\u0438"
        val send = "\u043e\u0442\u043f\u0440\u0430\u0432\u0438\u0442\u044c"
        var root = File(".").absoluteFile
        while (!File(root, "app/src/main/res/values/strings.xml").exists()) {
            val parent = root.parentFile ?: break
            root = parent
        }
        val xml = File(root, "app/src/main/res/values/strings.xml").readText()
        fun value(name: String): String {
            val match = Regex("<string name=\"$name\">([^<]*)</string>").find(xml)
                ?: throw AssertionError("Missing string $name")
            return match.groupValues[1]
        }
        assertEquals(button, value("bug_report_button"))
        assertEquals(hint, value("bug_report_hint"))
        assertEquals(send, value("bug_report_send"))
        assertTrue(value("bug_report_endpoint").startsWith("https://"))
        assertFalse(value("bug_report_error").contains("null"))
    }
}
