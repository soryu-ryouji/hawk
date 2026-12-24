package com.ryouji.hawk

import android.app.Application
import coil3.ImageLoader
import coil3.PlatformContext
import coil3.SingletonImageLoader
import coil3.annotation.ExperimentalCoilApi
import coil3.disk.DiskCache
import coil3.memory.MemoryCache
import coil3.network.DeDupeConcurrentRequestStrategy
import coil3.network.cachecontrol.CacheControlCacheStrategy
import coil3.network.okhttp.OkHttpNetworkFetcherFactory
import coil3.request.crossfade
import com.ryouji.hawk.data.net.ImageHttpClient
import java.io.File
import okhttp3.OkHttpClient
import okio.Path.Companion.toOkioPath

@OptIn(ExperimentalCoilApi::class)
class HawkApplication : Application(), SingletonImageLoader.Factory {
    /** Coil 专用图片客户端：与 REST 客户端分开，在途图片请求有全局/单主机上限。 */
    private val imageHttpClient: OkHttpClient by lazy { ImageHttpClient.create() }

    override fun newImageLoader(context: PlatformContext): ImageLoader =
        ImageLoader.Builder(context)
            .components {
                add(
                    OkHttpNetworkFetcherFactory(
                        callFactory = { imageHttpClient },
                        // 按 daemon 的 Cache-Control 读写磁盘缓存：成功响应 immutable 长期复用，
                        // 404/403 等 no-store 失败响应不落盘。
                        cacheStrategy = { CacheControlCacheStrategy() },
                        // DeDupe 以 NetworkFetcher 的 diskCacheKey 为合并键；RemoteImage 把它设为含
                        // 连接、凭证散列、尺寸与版本的 cacheKey，因此不会跨凭证共享响应。
                        concurrentRequestStrategy = { DeDupeConcurrentRequestStrategy() },
                    )
                )
            }
            .memoryCache {
                MemoryCache.Builder()
                    .maxSizePercent(context, MEMORY_CACHE_PERCENT)
                    .build()
            }
            .diskCache {
                DiskCache.Builder()
                    .directory(File(cacheDir, "image_cache").toOkioPath())
                    .maxSizeBytes(DISK_CACHE_BYTES)
                    .build()
            }
            .crossfade(true)
            .build()

    private companion object {
        const val MEMORY_CACHE_PERCENT = 0.25
        const val DISK_CACHE_BYTES = 512L * 1024 * 1024
    }
}
