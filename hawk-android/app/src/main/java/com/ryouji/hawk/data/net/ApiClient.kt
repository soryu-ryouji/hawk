package com.ryouji.hawk.data.net

import com.ryouji.hawk.data.model.ApiEnvelope
import com.ryouji.hawk.data.model.ApiErrorPayload
import com.ryouji.hawk.data.model.HawkJson
import com.ryouji.hawk.data.model.PlaybackRequest
import com.ryouji.hawk.data.model.PlaybackSessionResponse
import com.ryouji.hawk.util.ThumbnailSize
import java.io.IOException
import java.io.OutputStream
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import kotlinx.serialization.KSerializer
import kotlinx.serialization.builtins.serializer
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.serializer
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody

class ApiException(
    val code: String,
    override val message: String,
    val status: Int,
) : Exception(message) {
    val isUnauthorized: Boolean get() = status == 401 || code == "UNAUTHORIZED"
    val isNotReady: Boolean get() = code == "NOT_READY" || status == 503
}

/**
 * hawk REST 客户端：所有响应都是 `{ status, data, error }` 信封。
 * 每个请求都带 `Authorization: Bearer <access_key>`（含缩略图与原图）。
 */
class ApiClient(
    val baseUrl: HttpUrl,
    val accessKey: String,
    val httpClient: OkHttpClient = defaultClient(),
) {
    private val json = HawkJson
    private val jsonMediaType = "application/json".toMediaType()

    suspend fun <T> get(
        path: String,
        query: List<Pair<String, String>> = emptyList(),
        deserializer: KSerializer<T>,
    ): T = send("GET", path, query, null, deserializer)

    suspend inline fun <reified T> get(
        path: String,
        query: List<Pair<String, String>> = emptyList(),
    ): T = get(path, query, serializer())

    suspend fun <T> post(
        path: String,
        bodyJson: String,
        deserializer: KSerializer<T>,
    ): T = send("POST", path, emptyList(), bodyJson, deserializer)

    suspend inline fun <reified Body, reified T> post(path: String, body: Body): T =
        post(path, HawkJson.encodeToString(serializer<Body>(), body), serializer<T>())

    /** 缩略图地址：仅支持 daemon 提供的 512/1024 两档，凭证只走 Authorization 头。 */
    fun thumbnailUrl(id: String, size: Int = ThumbnailSize.LARGE): String {
        require(size == ThumbnailSize.SMALL || size == ThumbnailSize.LARGE) {
            "缩略图尺寸仅支持 ${ThumbnailSize.SMALL}/${ThumbnailSize.LARGE}"
        }
        return buildUrl(
            "/api/v1/item/thumbnail",
            listOf("id" to id, "size" to size.toString()),
        ).toString()
    }

    fun fileUrl(id: String, path: String? = null): String = buildUrl(
        "/api/v1/item/file",
        listOfNotNull("id" to id, path?.let { "path" to it }),
    ).toString()

    suspend fun createPlaybackSession(id: String, path: String): PlaybackSession {
        val response: PlaybackSessionResponse = post(
            "/api/v1/item/playback",
            PlaybackRequest(id = id, path = path),
        )
        val url = resolvePlaybackUrl(baseUrl, response.url)
        val ticket = url.queryParameter("playback")?.takeIf { it.isNotEmpty() }
            ?: throw ApiException("DECODE", "播放会话缺少票据", 0)
        return PlaybackSession(url = url.toString(), ticket = ticket, expiresAt = response.expiresAt)
    }

    suspend fun releasePlaybackSession(ticket: String) {
        val data = perform("DELETE", "/api/v1/item/playback/$ticket", emptyList(), null)
        val envelope = try {
            json.decodeFromString(ApiEnvelope.serializer(JsonElement.serializer()), data)
        } catch (_: Exception) {
            throw ApiException("DECODE", "无法解析服务端响应", 0)
        }
        if (envelope.status == "error") throw envelopeError(envelope.error, 200)
    }

    /** 将原始文件流式写入目标，不在内存中聚合完整文件。 */
    suspend fun streamFile(id: String, path: String, expectedSize: Long, output: OutputStream) {
        val request = Request.Builder()
            .url(fileUrl(id, path))
            .header("Accept", "*/*")
            .header("Authorization", "Bearer $accessKey")
            .build()
        withContext<Unit>(Dispatchers.IO) {
            try {
                httpClient.newCall(request).execute().use { response ->
                    if (!response.isSuccessful) {
                        val payload = parseError(response.body.string())
                        throw ApiException(
                            payload?.code ?: "HTTP_${response.code}",
                            payload?.message ?: "下载素材失败（HTTP ${response.code}）",
                            response.code,
                        )
                    }
                    val length = response.body.contentLength()
                    if (response.code != 200 || response.header("Content-Range") != null ||
                        expectedSize < 0 || (length >= 0 && length != expectedSize)
                    ) {
                        throw ApiException("INCOMPLETE_FILE", "原文件响应不完整", response.code)
                    }
                    // 分块传输可能没有 Content-Length，仍需按条目字节数校验后才能发布相册项。
                    val input = response.body.byteStream()
                    val buffer = ByteArray(DEFAULT_BUFFER_SIZE)
                    var remaining = expectedSize
                    while (true) {
                        ensureActive()
                        val count = input.read(buffer)
                        if (count == -1) break
                        ensureActive()
                        if (count > remaining) {
                            throw ApiException("INCOMPLETE_FILE", "原文件超过预期大小", response.code)
                        }
                        output.write(buffer, 0, count)
                        remaining -= count
                    }
                    if (remaining != 0L) {
                        throw ApiException("INCOMPLETE_FILE", "原文件下载不完整", response.code)
                    }
                }
            } catch (error: ApiException) {
                throw error
            } catch (error: IOException) {
                throw ApiException("NETWORK", networkMessage(error), 0)
            }
        }
    }

    private suspend fun <T> send(
        method: String,
        path: String,
        query: List<Pair<String, String>>,
        bodyJson: String?,
        deserializer: KSerializer<T>,
    ): T {
        val data = perform(method, path, query, bodyJson)
        val envelope = try {
            json.decodeFromString(ApiEnvelope.serializer(deserializer), data)
        } catch (error: Exception) {
            throw ApiException("DECODE", "无法解析服务端响应", 0)
        }
        if (envelope.status == "error") throw envelopeError(envelope.error, 200)
        return envelope.data ?: throw ApiException("EMPTY_RESPONSE", "服务端返回为空", 200)
    }

    private suspend fun perform(
        method: String,
        path: String,
        query: List<Pair<String, String>>,
        bodyJson: String?,
    ): String {
        val url = buildUrl(path, query)
        val body = bodyJson?.toRequestBody(jsonMediaType)
        val builder = Request.Builder()
            .url(url)
            .header("Accept", "application/json")
            .method(method, body)
        if (accessKey.isNotEmpty()) {
            builder.header("Authorization", "Bearer $accessKey")
        }
        val request = builder.build()
        return withContext(Dispatchers.IO) {
            try {
                httpClient.newCall(request).execute().use { response ->
                    val text = response.body.string()
                    if (!response.isSuccessful) {
                        val payload = parseError(text)
                        throw ApiException(
                            payload?.code ?: "HTTP_${response.code}",
                            payload?.message ?: "请求失败（HTTP ${response.code}）",
                            response.code,
                        )
                    }
                    text
                }
            } catch (error: ApiException) {
                throw error
            } catch (error: IOException) {
                throw ApiException("NETWORK", networkMessage(error), 0)
            }
        }
    }

    private fun buildUrl(path: String, query: List<Pair<String, String>>): HttpUrl {
        val builder = baseUrl.newBuilder()
        path.trim('/').split('/').filter { it.isNotEmpty() }.forEach(builder::addPathSegment)
        query.forEach { (name, value) -> builder.addQueryParameter(name, value) }
        return builder.build()
    }

    private fun parseError(text: String): ApiErrorPayload? = runCatching {
        json.decodeFromString(ErrorEnvelope.serializer(), text).error
    }.getOrNull()

    private fun envelopeError(error: ApiErrorPayload?, status: Int): ApiException =
        ApiException(
            error?.code ?: "INTERNAL",
            error?.message ?: "请求失败",
            status,
        )

    companion object {
        fun defaultClient(): OkHttpClient =
            OkHttpClient.Builder()
                .connectTimeout(15, TimeUnit.SECONDS)
                .readTimeout(60, TimeUnit.SECONDS)
                .writeTimeout(30, TimeUnit.SECONDS)
                .retryOnConnectionFailure(true)
                .build()

        fun networkMessage(error: IOException): String = when (error) {
            is UnknownHostException ->
                "无法连接素材库服务：请确认地址与端口，以及设备是否在同一网络"
            is SocketTimeoutException -> "连接素材库超时，请检查服务地址与网络"
            is ConnectException -> "无法连接素材库服务（连接被拒绝）"
            is SSLException -> "服务端证书校验失败，请检查 HTTPS 配置"
            else -> "无法连接素材库服务（${error.message ?: "网络错误"}）"
        }
    }
}

data class PlaybackSession(
    val url: String,
    val ticket: String,
    val expiresAt: Long,
)

internal fun resolvePlaybackUrl(baseUrl: HttpUrl, relativeUrl: String): HttpUrl {
    val apiBase = baseUrl.newBuilder().addPathSegments("api/v1/").build()
    val fileUrl = apiBase.resolve("item/file")
        ?: throw ApiException("DECODE", "播放会话地址无效", 0)
    val resolved = apiBase.resolve(relativeUrl)
        ?: throw ApiException("DECODE", "播放会话地址无效", 0)
    if (
        resolved.scheme != baseUrl.scheme ||
        resolved.host != baseUrl.host ||
        resolved.port != baseUrl.port ||
        resolved.encodedPath != fileUrl.encodedPath ||
        resolved.queryParameter("playback").isNullOrEmpty()
    ) {
        throw ApiException("DECODE", "播放会话地址不受信任", 0)
    }
    return resolved
}

@kotlinx.serialization.Serializable
private data class ErrorEnvelope(val error: ApiErrorPayload? = null)
