package com.ryouji.hawk.ui.library

import android.content.Context
import android.graphics.Color as AndroidColor
import android.view.MotionEvent
import android.view.ViewConfiguration
import androidx.annotation.OptIn
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView
import com.ryouji.hawk.data.model.SkeletonItem
import com.ryouji.hawk.data.net.ApiClient
import com.ryouji.hawk.data.net.PlaybackSession
import com.ryouji.hawk.data.net.thumbnailSpec
import com.ryouji.hawk.ui.theme.HawkColors
import com.ryouji.hawk.util.ThumbnailSize
import kotlin.math.abs
import kotlinx.coroutines.CancellationException

@OptIn(UnstableApi::class)
@Composable
fun ActiveVideoPlayer(
    item: SkeletonItem,
    api: ApiClient,
    onReleaseSession: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    var session by remember(item.key) { mutableStateOf<PlaybackSession?>(null) }
    var sessionError by remember(item.key) { mutableStateOf<String?>(null) }

    LaunchedEffect(item.key) {
        try {
            session = api.createPlaybackSession(item.id, item.path)
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            sessionError = error.message?.takeIf { it.isNotBlank() } ?: "无法创建视频播放会话"
        }
    }

    DisposableEffect(session) {
        val activeSession = session
        onDispose {
            if (activeSession != null) onReleaseSession(activeSession.ticket)
        }
    }

    Box(modifier = modifier.fillMaxSize().background(Color.Black), contentAlignment = Alignment.Center) {
        VideoPoster(item = item, api = api)
        val activeSession = session
        if (activeSession != null) {
            SessionVideoPlayer(
                session = activeSession,
                api = api,
                modifier = Modifier.fillMaxSize(),
            )
        } else if (sessionError == null) {
            CircularProgressIndicator(color = HawkColors.Fg1)
        }
        sessionError?.let { message ->
            Text(
                text = message,
                color = Color.White,
                fontSize = 14.sp,
                textAlign = TextAlign.Center,
                modifier = Modifier.padding(28.dp),
            )
        }
    }
}

@OptIn(UnstableApi::class)
@Composable
private fun SessionVideoPlayer(
    session: PlaybackSession,
    api: ApiClient,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    var hasFrame by remember(session.url) { mutableStateOf(false) }
    var buffering by remember(session.url) { mutableStateOf(true) }
    var playbackError by remember(session.url) { mutableStateOf<String?>(null) }
    var resumeWhenForeground by remember(session.url) { mutableStateOf(true) }

    val player = remember(session.url) {
        ExoPlayer.Builder(context)
            .setMediaSourceFactory(
                DefaultMediaSourceFactory(OkHttpDataSource.Factory(api.httpClient)),
            )
            .build()
    }

    DisposableEffect(player, session.url) {
        val listener = object : Player.Listener {
            override fun onRenderedFirstFrame() {
                hasFrame = true
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                buffering = playbackState == Player.STATE_BUFFERING
                if (playbackState == Player.STATE_READY) playbackError = null
            }

            override fun onPlayerError(error: PlaybackException) {
                buffering = false
                playbackError = playbackErrorMessage(error)
            }
        }
        player.addListener(listener)
        player.setMediaItem(MediaItem.fromUri(session.url))
        player.prepare()
        player.playWhenReady = lifecycleOwner.lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)
        onDispose {
            player.playWhenReady = false
            player.pause()
            player.removeListener(listener)
            player.release()
        }
    }

    DisposableEffect(player, lifecycleOwner) {
        val observer = LifecycleEventObserver { _, event ->
            when (event) {
                Lifecycle.Event.ON_PAUSE -> {
                    resumeWhenForeground = player.playWhenReady
                    player.playWhenReady = false
                }
                Lifecycle.Event.ON_RESUME -> {
                    if (resumeWhenForeground) player.playWhenReady = true
                }
                else -> Unit
            }
        }
        lifecycleOwner.lifecycle.addObserver(observer)
        onDispose { lifecycleOwner.lifecycle.removeObserver(observer) }
    }

    Box(modifier = modifier, contentAlignment = Alignment.Center) {
        AndroidView(
            factory = { viewContext ->
                PagerPlayerView(viewContext).apply {
                    this.player = player
                    useController = true
                    controllerShowTimeoutMs = 3_000
                    resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
                    setShowBuffering(PlayerView.SHOW_BUFFERING_WHEN_PLAYING)
                    setBackgroundColor(AndroidColor.BLACK)
                    keepScreenOn = true
                }
            },
            update = { it.player = player },
            modifier = Modifier.fillMaxSize().alpha(if (hasFrame && playbackError == null) 1f else 0f),
        )
        if ((buffering || !hasFrame) && playbackError == null) {
            CircularProgressIndicator(color = HawkColors.Fg1)
        }
        playbackError?.let { message ->
            Text(
                text = message,
                color = Color.White,
                fontSize = 14.sp,
                textAlign = TextAlign.Center,
                modifier = Modifier.padding(28.dp),
            )
        }
    }
}

@Composable
private fun VideoPoster(item: SkeletonItem, api: ApiClient) {
    val thumbnail = remember(api, item) { api.thumbnailSpec(item, ThumbnailSize.LARGE) }
    RemoteImage(
        api = api,
        spec = thumbnail,
        modifier = Modifier.fillMaxSize(),
        contentScale = ContentScale.Fit,
        backgroundColor = Color.Black,
    )
}

private fun playbackErrorMessage(error: PlaybackException): String = when (error.errorCode) {
    PlaybackException.ERROR_CODE_DECODER_INIT_FAILED,
    PlaybackException.ERROR_CODE_DECODING_FAILED,
    PlaybackException.ERROR_CODE_DECODING_FORMAT_UNSUPPORTED,
    PlaybackException.ERROR_CODE_PARSING_CONTAINER_UNSUPPORTED,
    PlaybackException.ERROR_CODE_PARSING_CONTAINER_MALFORMED,
    -> "无法播放此视频：设备不支持其编码或容器格式"
    else -> "视频播放失败（${error.errorCodeName}）"
}

/** 横向拖动交还 pager；控制器内部进度条仍由自身处理。 */
@OptIn(UnstableApi::class)
private class PagerPlayerView(context: Context) : PlayerView(context) {
    private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
    private var downX = 0f
    private var downY = 0f
    private var pagerDrag = false

    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                downX = event.x
                downY = event.y
                pagerDrag = false
                parent?.requestDisallowInterceptTouchEvent(false)
            }
            MotionEvent.ACTION_MOVE -> {
                if (!pagerDrag && isPagerDrag(event.x - downX, event.y - downY, touchSlop)) {
                    pagerDrag = true
                    parent?.requestDisallowInterceptTouchEvent(false)
                }
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                val wasPagerDrag = pagerDrag
                pagerDrag = false
                if (wasPagerDrag) return false
            }
        }
        if (pagerDrag) return false
        return super.onTouchEvent(event)
    }
}

internal fun isPagerDrag(deltaX: Float, deltaY: Float, touchSlop: Int): Boolean =
    abs(deltaX) > touchSlop && abs(deltaX) > abs(deltaY)
