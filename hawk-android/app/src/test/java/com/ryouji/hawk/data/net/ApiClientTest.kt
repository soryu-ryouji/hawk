package com.ryouji.hawk.data.net

import com.sun.net.httpserver.HttpExchange
import com.sun.net.httpserver.HttpServer
import java.io.ByteArrayOutputStream
import java.net.InetSocketAddress
import java.util.Collections
import kotlinx.coroutines.runBlocking
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Test

class ApiClientTest {
    @Test
    fun `thumbnail url defaults to 1024 and carries requested size`() {
        val api = ApiClient("http://127.0.0.1:27375/".toHttpUrl(), "secret")

        assertEquals(
            "http://127.0.0.1:27375/api/v1/item/thumbnail?id=hash-1&size=1024",
            api.thumbnailUrl("hash-1"),
        )
        assertEquals(
            "http://127.0.0.1:27375/api/v1/item/thumbnail?id=hash-1&size=512",
            api.thumbnailUrl("hash-1", 512),
        )
        assertFalse(api.thumbnailUrl("hash-1", 512).contains("secret"))
    }

    @Test
    fun `thumbnail url rejects unsupported sizes`() {
        val api = ApiClient("http://127.0.0.1:27375/".toHttpUrl(), "secret")

        listOf(0, 256, 2048).forEach { size ->
            assertThrows(IllegalArgumentException::class.java) { api.thumbnailUrl("hash-1", size) }
        }
    }

    @Test
    fun `playback session resolves api relative url and ticket`() = withApi(
        handler = { exchange ->
            exchange.record()
            if (exchange.requestMethod == "POST") {
                exchange.respondJson(
                    """
                    {"status":"success","data":{
                      "url":"item/file?id=hash-1&path=clips%2Fdemo.mp4&playback=ticket-1&unlock=u%2F1",
                      "expires_at":1735689600123
                    }}
                    """.trimIndent(),
                )
            }
        },
    ) { api, requests ->
        val session = runBlocking { api.createPlaybackSession("hash-1", "clips/demo.mp4") }
        val playbackUrl = session.url.toHttpUrl()

        assertEquals("/api/v1/item/file", playbackUrl.encodedPath)
        assertEquals("hash-1", playbackUrl.queryParameter("id"))
        assertEquals("clips/demo.mp4", playbackUrl.queryParameter("path"))
        assertEquals("u/1", playbackUrl.queryParameter("unlock"))
        assertEquals("ticket-1", session.ticket)
        assertEquals(1_735_689_600_123L, session.expiresAt)
        assertEquals("POST", requests.single().method)
        assertEquals("Bearer secret", requests.single().authorization)
        assertEquals("""{"id":"hash-1","path":"clips/demo.mp4"}""", requests.single().body)
    }

    @Test
    fun `playback release accepts success without data`() = withApi(
        handler = { exchange ->
            exchange.record()
            exchange.respondJson("""{"status":"success"}""")
        },
    ) { api, requests ->
        runBlocking { api.releasePlaybackSession("ticket-1") }

        assertEquals("DELETE", requests.single().method)
        assertEquals("/api/v1/item/playback/ticket-1", requests.single().path)
    }

    @Test
    fun `file download streams selected path to output`() = withApi(
        handler = { exchange ->
            exchange.record()
            val bytes = ByteArray(32 * 1024 + 17) { index -> (index % 251).toByte() }
            exchange.responseHeaders.add("Content-Type", "video/mp4")
            exchange.sendResponseHeaders(200, bytes.size.toLong())
            exchange.responseBody.use { it.write(bytes) }
        },
    ) { api, requests ->
        val output = ByteArrayOutputStream()
        runBlocking { api.streamFile("hash-1", "clips/a b.mp4", output) }

        val expected = ByteArray(32 * 1024 + 17) { index -> (index % 251).toByte() }
        assertArrayEquals(expected, output.toByteArray())
        assertEquals("/api/v1/item/file", requests.single().path)
        assertEquals("hash-1", requests.single().query["id"])
        assertEquals("clips/a b.mp4", requests.single().query["path"])
        assertEquals("Bearer secret", requests.single().authorization)
    }

    @Test
    fun `playback resolver retains configured base path`() {
        val base = "https://example.com/hawk/".toHttpUrl()
        val resolved = resolvePlaybackUrl(base, "item/file?id=hash&playback=ticket")

        assertEquals(
            "https://example.com/hawk/api/v1/item/file?id=hash&playback=ticket",
            resolved.toString(),
        )
    }

    @Test
    fun `playback resolver rejects external origin`() {
        val base = "https://example.com/api-root/".toHttpUrl()
        val invalid = listOf(
            "https://evil.example/item/file?id=hash&playback=ticket",
            "http://example.com/api-root/api/v1/item/file?id=hash&playback=ticket",
            "https://example.com:444/api-root/api/v1/item/file?id=hash&playback=ticket",
        )

        invalid.forEach { value ->
            assertThrows(ApiException::class.java) { resolvePlaybackUrl(base, value) }
        }
    }

    @Test
    fun `playback resolver rejects wrong path and missing ticket`() {
        val base = "https://example.com/".toHttpUrl()
        val invalid = listOf(
            "item/thumbnail?id=hash&playback=ticket",
            "../item/file?id=hash&playback=ticket",
            "item/file?id=hash",
            "item/file?id=hash&playback=",
        )

        invalid.forEach { value ->
            assertThrows(ApiException::class.java) { resolvePlaybackUrl(base, value) }
        }
    }
}

private data class RecordedRequest(
    val method: String,
    val path: String,
    val query: Map<String, String?>,
    val authorization: String?,
    val body: String,
)

private val recordedRequests = Collections.synchronizedList(mutableListOf<RecordedRequest>())

private fun HttpExchange.record() {
    val url = "http://localhost$requestURI".toHttpUrl()
    recordedRequests += RecordedRequest(
        method = requestMethod,
        path = url.encodedPath,
        query = url.queryParameterNames.associateWith { url.queryParameter(it) },
        authorization = requestHeaders.getFirst("Authorization"),
        body = requestBody.bufferedReader().use { it.readText() },
    )
}

private fun HttpExchange.respondJson(json: String, status: Int = 200) {
    val bytes = json.toByteArray()
    responseHeaders.add("Content-Type", "application/json")
    sendResponseHeaders(status, bytes.size.toLong())
    responseBody.use { it.write(bytes) }
}

private fun withApi(
    handler: (HttpExchange) -> Unit,
    block: (ApiClient, List<RecordedRequest>) -> Unit,
) {
    recordedRequests.clear()
    val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
    server.createContext("/") { exchange ->
        try {
            handler(exchange)
        } finally {
            exchange.close()
        }
    }
    server.start()
    try {
        val api = ApiClient(
            baseUrl = "http://127.0.0.1:${server.address.port}/".toHttpUrl(),
            accessKey = "secret",
        )
        block(api, recordedRequests)
    } finally {
        server.stop(0)
        recordedRequests.clear()
    }
}
