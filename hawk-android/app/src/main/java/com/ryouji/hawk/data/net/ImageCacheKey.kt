package com.ryouji.hawk.data.net

import com.ryouji.hawk.data.model.MediaStatus
import com.ryouji.hawk.data.model.ResourceKind
import com.ryouji.hawk.data.model.SkeletonItem
import com.ryouji.hawk.util.ThumbnailSize
import java.security.MessageDigest

/**
 * 一次远程图片请求的地址、磁盘缓存键与解码尺寸策略。
 * [maxPixelSize] 为固定解码边长（原图 4096）；为 null 时缩略图不显式指定尺寸，
 * 由 AsyncImage 按实际视图约束解码，内存缓存键另由 [ImageDecodePolicy] 按视图像素隔离。
 */
data class ImageSpec(
    val url: String,
    val cacheKey: String,
    val maxPixelSize: Int?,
    /** 仅缩略图把 404 视为「后台尚未生成」的暂时性失败；原图 404 直接失败。 */
    val retryNotFound: Boolean,
)

/**
 * 图片缓存键：把连接、凭证、完整 URL、解码尺寸与媒体版本一起做 SHA-256。
 * 键中不包含 AccessKey、连接地址或素材路径明文；凭证只以散列材料参与计算。
 * Android 暂无 SSE item.updated / mediaRevision，版本只取稳定的 resourceKind/size，
 * 避免宽高、媒体状态等派生字段晚到后换键重下；内容 ID 与路径已包含在 URL 中。
 */
object ImageCacheKey {
    private const val PREFIX = "hawk-image-v1"

    fun forImage(
        baseUrl: String,
        accessKey: String,
        url: String,
        maxPixelSize: Int,
        version: String,
    ): String {
        val material = listOf(
            baseUrl.trimEnd('/'),
            accessKey,
            url,
            maxPixelSize.toString(),
            version,
        ).joinToString("\n")
        return "$PREFIX:$maxPixelSize:${sha256Hex(material)}"
    }

    fun mediaVersion(item: SkeletonItem): String = buildString {
        append(item.resourceKind.name)
        append('|').append(item.size)
    }

    private fun sha256Hex(value: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
        val digits = "0123456789abcdef"
        return buildString(digest.size * 2) {
            for (byte in digest) {
                val value = byte.toInt() and 0xFF
                append(digits[value ushr 4])
                append(digits[value and 0x0F])
            }
        }
    }
}

/** 缩略图：URL 与磁盘键带 512/1024 档位；解码跟随实际视图尺寸，内存键由 RemoteImage 按视图像素生成。 */
fun ApiClient.thumbnailSpec(item: SkeletonItem, size: Int): ImageSpec {
    val url = thumbnailUrl(item.id, size)
    return ImageSpec(
        url = url,
        cacheKey = ImageCacheKey.forImage(
            baseUrl = baseUrl.toString(),
            accessKey = accessKey,
            url = url,
            maxPixelSize = size,
            version = ImageCacheKey.mediaVersion(item),
        ),
        maxPixelSize = null,
        retryNotFound = true,
    )
}

/** 原图：预览当前页专属，按 4096px 上限解码；缓存键与 1024 缩略图隔离。 */
fun ApiClient.originalSpec(item: SkeletonItem): ImageSpec {
    val url = fileUrl(item.id, item.path)
    return ImageSpec(
        url = url,
        cacheKey = ImageCacheKey.forImage(
            baseUrl = baseUrl.toString(),
            accessKey = accessKey,
            url = url,
            maxPixelSize = ORIGINAL_MAX_PIXEL_SIZE,
            version = ImageCacheKey.mediaVersion(item),
        ),
        maxPixelSize = ORIGINAL_MAX_PIXEL_SIZE,
        retryNotFound = false,
    )
}

/** 视频派生失败时不再请求海报；等待处理中仍允许重试。 */
fun SkeletonItem.supportsThumbnail(): Boolean =
    resourceKind == ResourceKind.Image || (resourceKind == ResourceKind.Video && media?.status != MediaStatus.Failed)

/** 预览原图解码上限（与既有实现一致）。 */
const val ORIGINAL_MAX_PIXEL_SIZE = 4096
