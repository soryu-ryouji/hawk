package com.ryouji.hawk.data.net

import java.util.concurrent.TimeUnit
import okhttp3.Dispatcher
import okhttp3.OkHttpClient

/**
 * Coil 专用图片客户端：限制全局与单主机在途图片请求数，
 * 避免快速滚动或预览原图占满连接，给缩略图与后续页面留出调度空间。
 */
object ImageHttpClient {
    const val MAX_REQUESTS = 12
    const val MAX_REQUESTS_PER_HOST = 4

    fun create(): OkHttpClient =
        OkHttpClient.Builder()
            .dispatcher(
                Dispatcher().apply {
                    maxRequests = MAX_REQUESTS
                    maxRequestsPerHost = MAX_REQUESTS_PER_HOST
                }
            )
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
}
