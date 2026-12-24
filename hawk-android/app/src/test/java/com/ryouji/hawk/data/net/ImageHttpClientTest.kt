package com.ryouji.hawk.data.net

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ImageHttpClientTest {
    @Test
    fun `image http client bounds total and per host concurrency`() {
        val client = ImageHttpClient.create()

        assertEquals(ImageHttpClient.MAX_REQUESTS, client.dispatcher.maxRequests)
        assertEquals(ImageHttpClient.MAX_REQUESTS_PER_HOST, client.dispatcher.maxRequestsPerHost)
        assertTrue(ImageHttpClient.MAX_REQUESTS in 1..32)
        assertTrue(ImageHttpClient.MAX_REQUESTS_PER_HOST in 1..ImageHttpClient.MAX_REQUESTS)
    }
}
