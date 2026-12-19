package com.ryouji.hawk.util

import com.ryouji.hawk.data.model.ResourceKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class MediaSaverTest {
    @Test
    fun `video mime prefers valid metadata`() {
        assertEquals(
            "video/webm",
            MediaSaver.mimeType(ResourceKind.Video, "mp4", "video/webm"),
        )
        assertEquals(
            "video/quicktime",
            MediaSaver.mimeType(ResourceKind.Video, "mov", "application/octet-stream"),
        )
        assertEquals(
            "video/x-matroska",
            MediaSaver.mimeType(ResourceKind.Video, "mkv"),
        )
        assertEquals("video/x-ms-wmv", MediaSaver.mimeType(ResourceKind.Video, "wmv"))
        assertEquals("video/x-flv", MediaSaver.mimeType(ResourceKind.Video, "flv"))
        assertEquals("video/3gpp2", MediaSaver.mimeType(ResourceKind.Video, "3g2"))
        assertEquals("video/ogg", MediaSaver.mimeType(ResourceKind.Video, "ogv"))
    }

    @Test
    fun `image mime keeps existing formats`() {
        assertEquals("image/jpeg", MediaSaver.mimeType(ResourceKind.Image, "jpg"))
        assertEquals("image/webp", MediaSaver.mimeType(ResourceKind.Image, "webp"))
        assertEquals("image/avif", MediaSaver.mimeType(ResourceKind.Image, "avif"))
        assertEquals(
            "image/png",
            MediaSaver.mimeType(ResourceKind.Image, "jpg", "video/mp4"),
        )
    }

    @Test
    fun `unknown video extension is not mislabeled as mp4`() {
        assertThrows(SaveMediaException::class.java) {
            MediaSaver.mimeType(ResourceKind.Video, "unknown")
        }
    }
}
