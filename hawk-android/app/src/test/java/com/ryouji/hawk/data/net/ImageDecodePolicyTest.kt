package com.ryouji.hawk.data.net

import com.ryouji.hawk.data.model.MediaInfo
import com.ryouji.hawk.data.model.MediaStatus
import com.ryouji.hawk.data.model.ResourceKind
import com.ryouji.hawk.data.model.SkeletonItem
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ImageDecodePolicyTest {
    private val base = "http://192.168.1.10:27375/"
    private val item = SkeletonItem(
        id = "hash-1",
        path = "photos/a.jpg",
        width = 640,
        height = 480,
        size = 12345,
        resourceKind = ResourceKind.Image,
        media = MediaInfo(status = MediaStatus.Ready),
    )
    private val api = ApiClient(base.toHttpUrl(), "access-key-a")

    @Test
    fun `thumbnails omit explicit decode size while original stays fixed at 4096`() {
        val thumbnail = api.thumbnailSpec(item, 512)
        val original = api.originalSpec(item)

        assertNull("缩略图应交给 AsyncImage 按实际视图约束解码", thumbnail.maxPixelSize)
        assertEquals(ORIGINAL_MAX_PIXEL_SIZE, original.maxPixelSize)
    }

    @Test
    fun `view sized thumbnails isolate memory cache by actual view pixels and scale`() {
        val thumbnail = api.thumbnailSpec(item, 512)
        val small = ImageDecodePolicy.memoryCacheKey(thumbnail, 320, 240, "fill")
        val large = ImageDecodePolicy.memoryCacheKey(thumbnail, 640, 480, "fill")

        // 同一档位/URL，但视图尺寸不同：不能复用为同一内存缓存条目。
        assertNotEquals(small, large)
        assertEquals(small, ImageDecodePolicy.memoryCacheKey(thumbnail, 320, 240, "fill"))
        assertNotEquals(small, ImageDecodePolicy.memoryCacheKey(thumbnail, 320, 240, "fit"))
        // 磁盘键保持内容/档位键，不随视图尺寸变化。
        assertTrue(small.startsWith("${thumbnail.cacheKey}#view:320x240:fill"))
        assertTrue(large.startsWith(thumbnail.cacheKey))
    }

    @Test
    fun `fixed original shares one memory entry across view sizes`() {
        val original = api.originalSpec(item)

        assertEquals(
            original.cacheKey,
            ImageDecodePolicy.memoryCacheKey(original, 1080, 2400, "fit"),
        )
        assertEquals(
            original.cacheKey,
            ImageDecodePolicy.memoryCacheKey(original, 480, 800, "fit"),
        )
    }

    @Test
    fun `unbounded or degenerate view dimensions stay deterministic`() {
        val thumbnail = api.thumbnailSpec(item, 512)

        assertEquals(
            ImageDecodePolicy.memoryCacheKey(thumbnail, 0, 0, "fill"),
            ImageDecodePolicy.memoryCacheKey(thumbnail, -10, -20, "fill"),
        )
    }
}
