package com.ryouji.hawk.util

import kotlin.math.max

/**
 * daemon 只提供 512/1024 两档缩略图。
 * 网格按卡片最长边实际显示的设备像素（dp × density）选档，未知尺寸或非法 density 退回 512。
 */
object ThumbnailSize {
    const val SMALL = 512
    const val LARGE = 1024

    fun forCard(widthDp: Float, heightDp: Float, density: Float): Int {
        val devicePixels = max(widthDp, heightDp) * density.coerceAtLeast(1f)
        return if (devicePixels > SMALL) LARGE else SMALL
    }
}
