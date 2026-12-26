package com.ryouji.hawk.ui.library

import com.ryouji.hawk.data.model.ResourceKind
import com.ryouji.hawk.data.model.SkeletonItem
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VideoPreviewTest {
    @Test
    fun `video header keeps only the index when navigation is available`() {
        val video = SkeletonItem("v", "v.mp4", 1920, 1080, resourceKind = ResourceKind.Video)
        assertEquals("2 / 3", previewSubtitle(index = 1, total = 3, item = video, scale = 1f))
        assertEquals("", previewSubtitle(index = 0, total = 1, item = video, scale = 1f))
    }

    @Test
    fun `video never lets a drag or seek page through the library`() {
        assertFalse(canSwipePreview(ResourceKind.Video, scale = 1f, showInfo = false))
        assertFalse(canSwipePreview(ResourceKind.Video, scale = 1f, showInfo = true))
    }

    @Test
    fun `only unzoomed images outside the info sheet allow paging gestures`() {
        assertTrue(canSwipePreview(ResourceKind.Image, scale = 1f, showInfo = false))
        assertFalse(canSwipePreview(ResourceKind.Image, scale = 2.5f, showInfo = false))
        assertFalse(canSwipePreview(ResourceKind.Image, scale = 1f, showInfo = true))
    }
}
