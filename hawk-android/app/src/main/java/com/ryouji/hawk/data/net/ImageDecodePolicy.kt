package com.ryouji.hawk.data.net

/**
 * 解码尺寸与内存缓存键策略：
 * - 缩略图不设固定解码尺寸，由 AsyncImage 按实际视图约束解码；内存缓存键附带实际视图像素与缩放方式，
 *   不同卡片/预览尺寸不会复用同一低分辨率 bitmap。磁盘缓存键仍为 [ImageSpec.cacheKey]（内容与 512/1024 档位）。
 * - 原图固定按 [ImageSpec.maxPixelSize]（4096）解码，所有视图尺寸共享同一内存条目。
 */
object ImageDecodePolicy {
    fun memoryCacheKey(
        spec: ImageSpec,
        viewWidthPx: Int,
        viewHeightPx: Int,
        decodeScale: String,
    ): String {
        if (spec.maxPixelSize != null) return spec.cacheKey
        val width = viewWidthPx.coerceAtLeast(0)
        val height = viewHeightPx.coerceAtLeast(0)
        return "${spec.cacheKey}#view:${width}x$height:$decodeScale"
    }
}
