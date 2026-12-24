package com.ryouji.hawk.ui.library

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PreviewImageLayersTest {
    @Test
    fun `current page shows thumbnail base until original decodes`() {
        val loading = PreviewImageLayers(isCurrent = true, originalLoaded = false)
        assertTrue(loading.showThumbnail)
        assertTrue(loading.showOriginal)

        val loaded = PreviewImageLayers(isCurrent = true, originalLoaded = true)
        assertFalse("原图成功后必须隐藏缩略图底图，透明图才不透出重影", loaded.showThumbnail)
        assertTrue(loaded.showOriginal)
    }

    @Test
    fun `neighbor pages only show thumbnail and never original`() {
        val neighbor = PreviewImageLayers(isCurrent = false, originalLoaded = false)
        assertTrue(neighbor.showThumbnail)
        assertFalse(neighbor.showOriginal)

        // 即使离开当前页时还带着旧的已加载标记，也不能渲染原图层。
        val stale = PreviewImageLayers(isCurrent = false, originalLoaded = true)
        assertTrue(stale.showThumbnail)
        assertFalse(stale.showOriginal)
    }
}
