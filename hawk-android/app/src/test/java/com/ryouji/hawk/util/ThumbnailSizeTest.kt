package com.ryouji.hawk.util

import org.junit.Assert.assertEquals
import org.junit.Test

class ThumbnailSizeTest {
    @Test
    fun `selects 512 or 1024 by longest card side times density`() {
        assertEquals(512, ThumbnailSize.forCard(160f, 120f, 1f))
        assertEquals(512, ThumbnailSize.forCard(160f, 120f, 2f))
        // 300dp × 2 = 600 设备像素 > 512，需要 1024 档。
        assertEquals(1024, ThumbnailSize.forCard(300f, 160f, 2f))
        assertEquals(1024, ThumbnailSize.forCard(600f, 400f, 1f))
        assertEquals(1024, ThumbnailSize.forCard(120f, 300f, 2f))
        assertEquals(512, ThumbnailSize.forCard(512f, 300f, 1f))
        assertEquals(1024, ThumbnailSize.forCard(513f, 300f, 1f))
    }

    @Test
    fun `unknown size or invalid density falls back to 512`() {
        assertEquals(512, ThumbnailSize.forCard(0f, 0f, 2f))
        assertEquals(512, ThumbnailSize.forCard(300f, 160f, 0f))
        assertEquals(512, ThumbnailSize.forCard(300f, 160f, Float.NaN))
    }
}
