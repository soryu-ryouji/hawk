package com.ryouji.hawk.data.model

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class MediaModelsTest {
    @Test
    fun `video skeleton decodes frozen media contract`() {
        val item = HawkJson.decodeFromString(
            SkeletonItem.serializer(),
            """
            {
              "id":"hash-1",
              "path":"clips/demo.mp4",
              "width":1920,
              "height":1080,
              "star":0,
              "size":12345,
              "resource_kind":"video",
              "media":{
                "status":"ready",
                "duration_ms":65432,
                "mime_type":"video/mp4",
                "video_codec":"h264",
                "audio_codec":"aac",
                "has_audio":true
              }
            }
            """.trimIndent(),
        )

        assertEquals(ResourceKind.Video, item.resourceKind)
        assertEquals(MediaStatus.Ready, item.media?.status)
        assertEquals(65_432L, item.media?.durationMs)
        assertEquals("video/mp4", item.media?.mimeType)
        assertEquals("h264", item.media?.videoCodec)
        assertEquals("aac", item.media?.audioCodec)
        assertEquals(true, item.media?.hasAudio)
    }

    @Test
    fun `video detail decodes media and image omits it`() {
        val video = HawkJson.decodeFromString(
            Item.serializer(),
            """
            {
              "id":"hash-2",
              "path":"movie.mov",
              "name":"movie",
              "resource_kind":"video",
              "media":{"status":"pending","duration_ms":1000,"has_audio":false}
            }
            """.trimIndent(),
        )
        val image = HawkJson.decodeFromString(
            Item.serializer(),
            """{"id":"hash-3","path":"photo.jpg","name":"photo","resource_kind":"image"}""",
        )

        assertEquals(ResourceKind.Video, video.resourceKind)
        assertEquals(MediaStatus.Pending, video.media?.status)
        assertEquals(false, video.media?.hasAudio)
        assertEquals(ResourceKind.Image, image.resourceKind)
        assertNull(image.media)
    }
}
