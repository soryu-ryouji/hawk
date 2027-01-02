package com.ryouji.hawk.data.net

import coil3.network.HttpException
import java.io.IOException
import java.net.ProtocolException
import kotlinx.coroutines.CancellationException

/**
 * 图片暂时性失败重试策略：新入库素材的缩略图可能短暂 404，
 * 网络/超时/限流/5xx 也值得重试；401/403 等永久错误不重试。
 * 主动取消交由 Compose/Coil 终止，不在此处触发重试或错误态。
 */
object ImageRetryPolicy {
    const val MAX_RETRIES = 3
    const val RETRY_DELAY_MS = 1_500L

    fun isTransient(error: Throwable, retryNotFound: Boolean): Boolean {
        if (error is CancellationException || error is ProtocolException) return false
        val status = (error as? HttpException)?.response?.code
        if (status != null) {
            if (status == 404) return retryNotFound
            return status == 408 ||
                status == 425 ||
                status == 429 ||
                status in 500..599
        }
        return error is IOException
    }

    fun shouldRetry(error: Throwable, attempt: Int, retryNotFound: Boolean): Boolean =
        attempt < MAX_RETRIES && isTransient(error, retryNotFound)
}
