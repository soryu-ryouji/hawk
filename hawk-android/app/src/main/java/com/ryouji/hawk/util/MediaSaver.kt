package com.ryouji.hawk.util

import android.Manifest
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.net.Uri
import androidx.core.content.ContextCompat
import com.ryouji.hawk.data.model.ItemKey
import com.ryouji.hawk.data.model.ResourceKind
import com.ryouji.hawk.data.model.SkeletonItem
import com.ryouji.hawk.data.net.ApiClient
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive

class SaveMediaException(message: String) : Exception(message)

object MediaSaver {
    /** 保存原始图片或视频；API 29+ 通过 MediaStore 写入公共媒体目录。 */
    suspend fun save(
        context: Context,
        api: ApiClient,
        item: SkeletonItem,
        fileName: String,
        preferredMimeType: String? = null,
    ) {
        if (Build.VERSION.SDK_INT <= Build.VERSION_CODES.P &&
            ContextCompat.checkSelfPermission(context, Manifest.permission.WRITE_EXTERNAL_STORAGE) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            throw SaveMediaException("没有相册写入权限，请在系统设置中允许 hawk 添加照片或视频")
        }
        val collection: Uri
        val directory: String
        when (item.resourceKind) {
            ResourceKind.Image -> {
                collection = MediaStore.Images.Media.EXTERNAL_CONTENT_URI
                directory = Environment.DIRECTORY_PICTURES
            }
            ResourceKind.Video -> {
                collection = MediaStore.Video.Media.EXTERNAL_CONTENT_URI
                directory = Environment.DIRECTORY_MOVIES
            }
            else -> throw SaveMediaException("暂不支持导出${item.resourceKind.label}素材")
        }
        val mime = mimeType(item.resourceKind, ItemKey.ext(item.path), preferredMimeType)
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, fileName)
            put(MediaStore.MediaColumns.MIME_TYPE, mime)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                put(MediaStore.MediaColumns.RELATIVE_PATH, "$directory/hawk")
                put(MediaStore.MediaColumns.IS_PENDING, 1)
            }
        }
        val resolver = context.contentResolver
        val uri = resolver.insert(collection, values)
            ?: throw SaveMediaException("无法创建相册条目")
        try {
            val output = resolver.openOutputStream(uri) ?: throw SaveMediaException("无法写入相册")
            output.use { api.streamFile(item.id, item.path, item.size, it) }
            currentCoroutineContext().ensureActive()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                values.clear()
                values.put(MediaStore.MediaColumns.IS_PENDING, 0)
                if (resolver.update(uri, values, null, null) != 1) {
                    throw SaveMediaException("无法完成媒体保存")
                }
            }
        } catch (error: Exception) {
            resolver.delete(uri, null, null)
            if (error is CancellationException) throw error
            throw if (error is SaveMediaException) error
            else SaveMediaException("保存到相册失败（${error.message ?: "未知错误"}）")
        }
    }

    fun needsLegacyPermission(): Boolean =
        Build.VERSION.SDK_INT <= Build.VERSION_CODES.P

    internal fun mimeType(kind: ResourceKind, ext: String, preferred: String? = null): String {
        val prefix = if (kind == ResourceKind.Video) "video/" else "image/"
        preferred?.takeIf { it.startsWith(prefix, ignoreCase = true) }?.let { return it }
        if (kind == ResourceKind.Video) {
            return when (ext.lowercase()) {
                "mp4", "m4v" -> "video/mp4"
                "webm" -> "video/webm"
                "mkv" -> "video/x-matroska"
                "mov" -> "video/quicktime"
                "avi" -> "video/x-msvideo"
                "wmv" -> "video/x-ms-wmv"
                "flv" -> "video/x-flv"
                "mpeg", "mpg" -> "video/mpeg"
                "3gp", "3gpp" -> "video/3gpp"
                "3g2" -> "video/3gpp2"
                "ogv" -> "video/ogg"
                "ts", "m2ts" -> "video/mp2t"
                "m2t" -> "video/mp2t"
                else -> throw SaveMediaException("暂不支持导出此视频格式")
            }
        }
        return when (ext.lowercase()) {
            "png" -> "image/png"
            "webp" -> "image/webp"
            "gif" -> "image/gif"
            "bmp" -> "image/bmp"
            "avif" -> "image/avif"
            "heic" -> "image/heic"
            "jpeg", "jpg", "" -> "image/jpeg"
            else -> "image/${ext.lowercase()}"
        }
    }
}
