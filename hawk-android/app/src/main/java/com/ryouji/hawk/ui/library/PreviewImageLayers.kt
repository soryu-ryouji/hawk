package com.ryouji.hawk.ui.library

/**
 * 预览页图片图层决策：
 * - 当前页原图解码成功前：缩略图作底图，同时加载原图；
 * - 当前页原图成功后：隐藏缩略图，避免透明原图透出底图重影；
 * - 非当前页：只显示 1024 缩略图，不保留原图层。
 */
data class PreviewImageLayers(
    val isCurrent: Boolean,
    val originalLoaded: Boolean,
) {
    val showThumbnail: Boolean get() = !isCurrent || !originalLoaded
    val showOriginal: Boolean get() = isCurrent
}
