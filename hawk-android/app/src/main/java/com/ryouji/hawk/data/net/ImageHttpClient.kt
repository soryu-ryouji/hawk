package com.ryouji.hawk.data.net

import java.net.ProtocolException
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
            .addInterceptor { chain ->
                val request = chain.request()
                val response = chain.proceed(request)
                // Coil 请求整张图片，不能把部分响应交给解码器或写入图片缓存。
                if (request.header("Range") == null && response.isSuccessful &&
                    (response.code != 200 || response.header("Content-Range") != null)
                ) {
                    response.close()
                    throw ProtocolException("图片响应不完整")
                }
                response
            }
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(60, TimeUnit.SECONDS)
            .writeTimeout(30, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()
}
