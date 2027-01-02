package com.ryouji.hawk.data.net

import coil3.network.HttpException
import coil3.network.NetworkResponse
import java.io.IOException
import java.net.ProtocolException
import java.net.SocketTimeoutException
import kotlinx.coroutines.CancellationException
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ImageRetryPolicyTest {
    @Test
    fun `thumbnail 404 retries while original 404 fails immediately`() {
        assertTrue(ImageRetryPolicy.isTransient(http(404), retryNotFound = true))
        assertTrue(ImageRetryPolicy.shouldRetry(http(404), 0, retryNotFound = true))
        assertFalse(ImageRetryPolicy.isTransient(http(404), retryNotFound = false))
        assertFalse(ImageRetryPolicy.shouldRetry(http(404), 0, retryNotFound = false))
    }

    @Test
    fun `transient failures retry up to three times for both thumbnail and original`() {
        listOf(408, 425, 429, 500, 503).forEach { code ->
            assertTrue("HTTP $code should be transient", ImageRetryPolicy.isTransient(http(code), true))
            assertTrue("HTTP $code should be transient", ImageRetryPolicy.isTransient(http(code), false))
        }
        assertTrue(ImageRetryPolicy.isTransient(IOException("connection reset"), true))
        assertTrue(ImageRetryPolicy.isTransient(SocketTimeoutException("timeout"), false))

        assertTrue(ImageRetryPolicy.shouldRetry(http(503), 0, retryNotFound = false))
        assertTrue(ImageRetryPolicy.shouldRetry(http(503), ImageRetryPolicy.MAX_RETRIES - 1, false))
        assertFalse(ImageRetryPolicy.shouldRetry(http(503), ImageRetryPolicy.MAX_RETRIES, false))
        assertFalse(ImageRetryPolicy.shouldRetry(http(503), ImageRetryPolicy.MAX_RETRIES + 1, false))
    }

    @Test
    fun `permanent failures and cancellation do not retry`() {
        listOf(400, 401, 403, 410).forEach { code ->
            assertFalse("HTTP $code should be permanent", ImageRetryPolicy.isTransient(http(code), true))
            assertFalse(ImageRetryPolicy.shouldRetry(http(code), 0, retryNotFound = true))
        }
        assertFalse(ImageRetryPolicy.shouldRetry(ProtocolException("partial image"), 0, true))
        assertFalse(ImageRetryPolicy.isTransient(CancellationException("cancelled"), true))
        assertFalse(ImageRetryPolicy.shouldRetry(CancellationException("cancelled"), 0, true))
        assertFalse(ImageRetryPolicy.isTransient(IllegalStateException("decode failed"), true))
        assertFalse(ImageRetryPolicy.shouldRetry(IllegalStateException("decode failed"), 0, true))
    }

    private fun http(code: Int): HttpException =
        HttpException(NetworkResponse(code = code))
}
