package com.ryouji.hawk.ui.library

import android.content.Context
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.size
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.BrokenImage
import androidx.compose.material3.Icon
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import coil3.compose.AsyncImage
import coil3.network.NetworkHeaders
import coil3.network.httpHeaders
import coil3.request.ImageRequest
import coil3.request.crossfade
import com.ryouji.hawk.data.net.ApiClient
import com.ryouji.hawk.data.net.ImageDecodePolicy
import com.ryouji.hawk.data.net.ImageRetryPolicy
import com.ryouji.hawk.data.net.ImageSpec
import com.ryouji.hawk.ui.theme.HawkColors
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay

/**
 * 远程图片（缩略图或原图）：显式缓存键隔离连接/凭证/尺寸/版本。
 * 新入库素材的缩略图可能短暂 404；暂时性失败在同一 URL 上退避重试，不再用 retry=N 绕开缓存。
 * 取消由 Compose/Coil 随组合离场终止，不进入错误态、不触发重试。
 */
@Composable
fun RemoteImage(
    api: ApiClient,
    spec: ImageSpec?,
    modifier: Modifier = Modifier,
    contentScale: ContentScale = ContentScale.Crop,
    backgroundColor: Color = HawkColors.Bg2,
    showErrorIcon: Boolean = true,
    crossfade: Boolean = true,
    onSuccess: () -> Unit = {},
) {
    val context = LocalContext.current
    val decodeScale = if (contentScale == ContentScale.Crop || contentScale == ContentScale.FillBounds) {
        "fill"
    } else {
        "fit"
    }
    BoxWithConstraints(modifier = modifier.background(backgroundColor)) {
        // 缩略图跟随 AsyncImage 的实际约束解码，内存缓存键必须带上视图实际像素与缩放方式；
        // 原图为固定 4096 解码，所有视图尺寸共用 spec.cacheKey。
        val viewWidthPx = if (constraints.hasBoundedWidth) constraints.maxWidth else 0
        val viewHeightPx = if (constraints.hasBoundedHeight) constraints.maxHeight else 0
        val memoryCacheKey = spec?.let {
            ImageDecodePolicy.memoryCacheKey(it, viewWidthPx, viewHeightPx, decodeScale)
        }
        val requestKey = memoryCacheKey
        val retryNotFound = spec?.retryNotFound == true
        var attempt by remember(requestKey) { mutableIntStateOf(0) }
        var retrying by remember(requestKey) { mutableStateOf(false) }
        var failed by remember(requestKey) { mutableStateOf(false) }

        LaunchedEffect(retrying, attempt, requestKey) {
            if (!retrying) return@LaunchedEffect
            delay(ImageRetryPolicy.RETRY_DELAY_MS)
            retrying = false
            attempt += 1
        }

        val request = remember(context, spec, api.accessKey, crossfade, memoryCacheKey) {
            if (spec != null && memoryCacheKey != null) {
                buildImageRequest(context, spec, api.accessKey, crossfade, memoryCacheKey)
            } else {
                null
            }
        }

        if (request != null) {
            // attempt 变化时重建 AsyncImage：同一 URL 与缓存键重新发起请求，旧请求随旧 painter 离场被取消。
            key(attempt) {
                AsyncImage(
                    model = request,
                    contentDescription = null,
                    contentScale = contentScale,
                    modifier = Modifier.fillMaxSize(),
                    onError = { state ->
                        val error = state.result.throwable
                        when {
                            // 主动取消不显示错误、不触发重试。
                            error is CancellationException -> Unit
                            ImageRetryPolicy.shouldRetry(error, attempt, retryNotFound) -> {
                                retrying = true
                            }
                            else -> failed = true
                        }
                    },
                    onSuccess = { _ ->
                        retrying = false
                        failed = false
                        onSuccess()
                    },
                )
            }
        }
        if (failed && showErrorIcon) {
            Icon(
                Icons.Outlined.BrokenImage,
                contentDescription = null,
                tint = HawkColors.Fg1.copy(alpha = 0.5f),
                modifier = Modifier.align(Alignment.Center).size(18.dp),
            )
        }
    }
}

private fun buildImageRequest(
    context: Context,
    spec: ImageSpec,
    accessKey: String,
    crossfade: Boolean,
    memoryCacheKey: String,
): ImageRequest =
    ImageRequest.Builder(context)
        .data(spec.url)
        .memoryCacheKey(memoryCacheKey)
        .diskCacheKey(spec.cacheKey)
        // 缩略图不显式设置 size：由 AsyncImage 的 ConstraintsSizeResolver 按实际视图约束解码。
        // 原图仍固定按 4096 上限解码。
        .apply { spec.maxPixelSize?.let { size(it, it) } }
        .apply {
            if (accessKey.isNotEmpty()) {
                httpHeaders(
                    NetworkHeaders.Builder()
                        .add("Authorization", "Bearer $accessKey")
                        .build()
                )
            }
        }
        .apply { if (crossfade) this.crossfade(true) }
        .build()
