package com.ryouji.hawk.data.net

import com.ryouji.hawk.data.model.MediaInfo
import com.ryouji.hawk.data.model.MediaStatus
import com.ryouji.hawk.data.model.ResourceKind
import com.ryouji.hawk.data.model.SkeletonItem
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ImageCacheKeyTest {
    private val base = "http://192.168.1.10:27375/"
    private val url = "http://192.168.1.10:27375/api/v1/item/thumbnail?id=hash-1&size=1024"

    @Test
    fun `cache key isolates connection credential url size and version`() {
        val key = ImageCacheKey.forImage(base, "access-key-a", url, 1024, "v1")

        val otherConnection = ImageCacheKey.forImage(
            "http://192.168.1.11:27375/", "access-key-a", url, 1024, "v1",
        )
        val otherCredential = ImageCacheKey.forImage(base, "access-key-b", url, 1024, "v1")
        val otherUrl = ImageCacheKey.forImage(
            base, "access-key-a", "http://192.168.1.10:27375/api/v1/item/thumbnail?id=hash-2&size=1024",
            1024, "v1",
        )
        val otherSize = ImageCacheKey.forImage(base, "access-key-a", url, 512, "v1")
        val otherVersion = ImageCacheKey.forImage(base, "access-key-a", url, 1024, "v2")

        listOf(otherConnection, otherCredential, otherUrl, otherSize, otherVersion).forEach {
            assertNotEquals(key, it)
        }
        assertEquals(key, ImageCacheKey.forImage(base, "access-key-a", url, 1024, "v1"))
    }

    @Test
    fun `cache key contains neither access key nor plaintext connection or url`() {
        val key = ImageCacheKey.forImage(base, "access-key-a", url, 1024, "v1")

        assertFalse(key.contains("access-key-a"))
        assertFalse(key.contains("192.168.1.10"))
        assertFalse(key.contains("hash-1"))
        assertTrue(key.startsWith("hawk-image-v1:1024:"))
    }

    @Test
    fun `media version only uses stable resource kind and file size`() {
        val item = skeleton()
        val version = ImageCacheKey.mediaVersion(item)

        assertEquals(version, ImageCacheKey.mediaVersion(item.copy()))
        // 派生字段（路径、宽高、媒体状态/时长）晚到或变化时不能换键重下；id/path 已在 URL 中。
        assertEquals(version, ImageCacheKey.mediaVersion(item.copy(path = "photos/b.jpg")))
        assertEquals(version, ImageCacheKey.mediaVersion(item.copy(width = 1920)))
        assertEquals(version, ImageCacheKey.mediaVersion(item.copy(height = 1080)))
        assertEquals(
            version,
            ImageCacheKey.mediaVersion(item.copy(media = MediaInfo(status = MediaStatus.Pending))),
        )
        assertEquals(
            version,
            ImageCacheKey.mediaVersion(
                item.copy(media = MediaInfo(status = MediaStatus.Ready, durationMs = 5000))
            ),
        )
        assertNotEquals(version, ImageCacheKey.mediaVersion(item.copy(size = 99999)))
        assertNotEquals(
            version,
            ImageCacheKey.mediaVersion(item.copy(resourceKind = ResourceKind.Video)),
        )
    }

    @Test
    fun `thumbnail spec carries requested size without fixed decode size and keeps access key out of url`() {
        val api = api()
        val item = skeleton()
        val small = api.thumbnailSpec(item, 512)
        val large = api.thumbnailSpec(item, 1024)

        assertTrue(small.url.endsWith("/api/v1/item/thumbnail?id=hash-1&size=512"))
        assertTrue(large.url.endsWith("/api/v1/item/thumbnail?id=hash-1&size=1024"))
        assertFalse(small.url.contains("access-key-a"))
        assertFalse(small.cacheKey.contains("access-key-a"))
        // 缩略图不显式指定解码尺寸，由 AsyncImage 按实际视图约束解码。
        assertNull(small.maxPixelSize)
        assertNull(large.maxPixelSize)
        assertTrue(small.retryNotFound)
        assertTrue(large.retryNotFound)
        assertNotEquals(small.cacheKey, large.cacheKey)
        assertNotEquals(small.cacheKey, api.thumbnailSpec(item.copy(size = 99999), 512).cacheKey)
        // 宽高/媒体状态等派生信息变化不改变缩略图磁盘键（同一 id、档位与稳定版本）。
        assertEquals(
            large.cacheKey,
            api.thumbnailSpec(
                item.copy(
                    width = 1920,
                    height = 1080,
                    media = MediaInfo(status = MediaStatus.Pending),
                ),
                1024,
            ).cacheKey,
        )
    }

    @Test
    fun `original spec uses file url and is isolated from thumbnails and credentials`() {
        val api = api()
        val item = skeleton()
        val original = api.originalSpec(item)
        val thumbnail = api.thumbnailSpec(item, 1024)

        assertTrue(original.url.contains("/api/v1/item/file?id=hash-1&path=photos%2Fa.jpg"))
        assertFalse(original.url.contains("access-key-a"))
        assertEquals(ORIGINAL_MAX_PIXEL_SIZE, original.maxPixelSize)
        assertFalse(original.retryNotFound)
        assertNotEquals(original.cacheKey, thumbnail.cacheKey)
        assertNotEquals(
            original.cacheKey,
            ApiClient(api.baseUrl, "access-key-b").originalSpec(item).cacheKey,
        )
    }

    @Test
    fun `unsupported resource kinds do not request thumbnails`() {
        assertTrue(skeleton().supportsThumbnail())
        assertTrue(skeleton().copy(resourceKind = ResourceKind.Video).supportsThumbnail())
        val video = skeleton().copy(resourceKind = ResourceKind.Video)
        assertTrue(video.copy(media = MediaInfo(MediaStatus.Pending)).supportsThumbnail())
        assertFalse(video.copy(media = MediaInfo(MediaStatus.Failed)).supportsThumbnail())
        assertFalse(skeleton().copy(resourceKind = ResourceKind.Audio).supportsThumbnail())
        assertFalse(skeleton().copy(resourceKind = ResourceKind.Document).supportsThumbnail())
    }

    private fun api(): ApiClient = ApiClient(base.toHttpUrl(), "access-key-a")

    private fun skeleton(): SkeletonItem = SkeletonItem(
        id = "hash-1",
        path = "photos/a.jpg",
        width = 640,
        height = 480,
        size = 12345,
        resourceKind = ResourceKind.Image,
        media = MediaInfo(status = MediaStatus.Ready),
    )
}
