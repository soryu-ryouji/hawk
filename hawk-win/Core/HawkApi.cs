using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Net.ServerSentEvents;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.AspNetCore.WebUtilities;

namespace Hawk.Win.Core;

internal sealed class HawkApi : IDisposable
{
    private readonly HttpClient http;
    internal RemoteCache? Cache { get; set; }
    private RemoteCache? ActiveCache => unlockTicket == null && Cache is { Enabled: true } ? Cache : null;
    private string? unlockTicket;
    private int unlockVersion;

    public bool HasUnlockTicket => unlockTicket != null;
    // 所有锁共用一份全局票据：任一入口解锁后全部锁解锁，任一入口重新锁定都清空它。
    public bool Unlocked(Dimension entry) => unlockTicket != null;
    public void Relock(Dimension? entry = null)
    {
        Cache?.Invalidate();
        unlockVersion++;
        unlockTicket = null;
    }

    public async Task<bool> Unlock(Dimension entry, string password, CancellationToken token)
    {
        var version = unlockVersion;
        var grant = await Post<Ticket>("lock/unlock", new { dimension = entry.DimensionName, entry.Name, password }, token);
        // 关窗或重新锁定时，已经提交但尚未返回的密码验证也作废。
        if (version != unlockVersion || token.IsCancellationRequested) return false;
        unlockTicket = grant.UnlockToken;
        return true;
    }

    private async Task<HttpResponseMessage> SendRequest(HttpRequestMessage request, CancellationToken token,
        HttpCompletionOption completion = HttpCompletionOption.ResponseContentRead)
    {
        if (unlockTicket != null) request.Headers.Add("X-Hawk-Unlock", unlockTicket);
        // 上传沿用调用方和会话的取消令牌，避免按总耗时截断大文件。
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        if (request.Content is not MultipartFormDataContent) deadline.CancelAfter(TimeSpan.FromSeconds(60));
        return await http.SendAsync(request, completion, deadline.Token).ConfigureAwait(false);
    }
    private static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        MaxDepth = 256
    };
    private record ApiError(string Code, string Message);
    internal sealed class LockedException(string message) : IOException(message);
    internal sealed class ExistsException(string message) : IOException(message);
    private record Envelope<T>(string Status, T? Data, ApiError? Error);

    public HawkApi(Uri address) : this(address, new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false, UseCookies = false }) { }

    internal HawkApi(Uri address, HttpMessageHandler handler)
    {
        http = new HttpClient(handler)
        {
            BaseAddress = new Uri(address, "/api/v1/"),
            Timeout = Timeout.InfiniteTimeSpan
        };
    }

    public void Authorize(string key) => http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", key);

    public void Dispose() => http.Dispose();

    public Task<T> Get<T>(string path, CancellationToken token) =>
        Query<T>(path, null, token);

    public Task<T> Post<T>(string path, object body, CancellationToken token) =>
        Query<T>(path, body, token);

    private volatile bool metadataAllowed;
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, byte> checkedKeys = new();
    public event Action? CacheChanged;
    private async Task<T> Query<T>(string path, object? body, CancellationToken token)
    {
        Task<T> Fetch() => Send<T>(body == null ? new HttpRequestMessage(HttpMethod.Get, path) :
            new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body, options: Json) }, token);
        if (path == "lock/list")
        {
            var locks = await Fetch().ConfigureAwait(false);
            metadataAllowed = locks is Hidden { Folders.Length: 0, Tags.Length: 0, Categories.Length: 0 } && !HasUnlockTicket;
            if (!metadataAllowed) Cache?.Invalidate();
            return locks;
        }
        if (!metadataAllowed || ActiveCache is not { Settings.Metadata: true } cache ||
            path.Split('?')[0] is not ("item/list" or "item/skeleton" or "item/detail" or "folder/list" or "tag/list" or "category/list")) return await Fetch().ConfigureAwait(false);
        int version = cache.Revision;
        var key = cache.MetadataKey(typeof(T).Name + "\n" + path + "\n" + JsonSerializer.Serialize(body, Json));
        var bytes = await cache.Read(key, token).ConfigureAwait(false);
        if (bytes != null && version == cache.Revision && metadataAllowed && cache == ActiveCache)
        {
            try
            {
                if (JsonSerializer.Deserialize<T>(bytes, Json) is { } hit)
                {
                    if (checkedKeys.TryAdd(key, 0)) _ = Refresh(bytes);
                    return hit;
                }
            }
            catch (JsonException) { }
        }
        var value = await Fetch().ConfigureAwait(false);
        await cache.Put(key, JsonSerializer.SerializeToUtf8Bytes(value, Json), token, version).ConfigureAwait(false);
        checkedKeys.TryAdd(key, 0);
        return value;

        async Task Refresh(byte[] previous)
        {
            try
            {
                var updated = JsonSerializer.SerializeToUtf8Bytes(await Fetch().ConfigureAwait(false), Json);
                if (await cache.Put(key, updated, token, version).ConfigureAwait(false) && !previous.AsSpan().SequenceEqual(updated)) CacheChanged?.Invoke();
            }
            catch (Exception e) when (e is IOException or HttpRequestException or OperationCanceledException or ObjectDisposedException or JsonException)
            {
                checkedKeys.TryRemove(key, out _);
                if (e is LockedException or HttpRequestException { StatusCode: HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized })
                {
                    metadataAllowed = false;
                    cache.Invalidate();
                    CacheChanged?.Invoke();
                }
            }
        }
    }

    public Task Delete(string path, CancellationToken token) => Send<JsonElement>(new HttpRequestMessage(HttpMethod.Delete, path), token);

    public Task<LibraryInfo> Rename(string name, CancellationToken token) =>
        Send<LibraryInfo>(new HttpRequestMessage(HttpMethod.Patch, "library/info") { Content = JsonContent.Create(new { name }) }, token);

    public Task<T> Put<T>(string path, object body, CancellationToken token) =>
        Send<T>(new HttpRequestMessage(HttpMethod.Put, path) { Content = JsonContent.Create(body, options: Json) }, token);

    public Task<LibraryInfo> SetPeriodic(bool periodic, CancellationToken token) =>
        Put<LibraryInfo>("library/scan", new { periodic }, token);

    public Task<LanSettings> SetPeerEnabled(LanSettings current, bool enabled, CancellationToken token) =>
        Put<LanSettings>("app/lan", new { current.Enabled, current.Port, PeerEnabled = enabled, current.PeerPort }, token);

    public Task SetHidden(string kind, string name, bool hidden, CancellationToken token) =>
        Put<JsonElement>("global_filter", new { kind, name, hidden }, token);

    public Task Post(string path, object body, CancellationToken token) => Post<JsonElement>(path, body, token);

    private async Task<T> Send<T>(HttpRequestMessage request, CancellationToken token, Func<T, Task>? beforeDispose = null)
    {
        using (request)
        using (var result = await SendRequest(request, token).ConfigureAwait(false))
        {
            if (result.Content.Headers.ContentType?.MediaType != "application/json")
                throw new InvalidDataException($"服务未返回 hawk 数据（HTTP {(int)result.StatusCode}），请检查直连地址和端口。");
            var response = await result.Content.ReadFromJsonAsync<Envelope<T>>(Json, token).ConfigureAwait(false);
            if (response?.Error is { Code: "LOCKED" } locked) throw new LockedException(locked.Message);
            if (response?.Error is { Code: "FILE_EXISTS" } exists) throw new ExistsException(exists.Message);
            if (!result.IsSuccessStatusCode || response?.Status != "success")
                throw new HttpRequestException(response?.Error?.Message ?? $"HTTP {(int)result.StatusCode}", null, result.StatusCode);
            var data = response.Data ?? throw new InvalidDataException("服务返回的数据为空。");
            if (request.Method != HttpMethod.Get && request.RequestUri?.AbsolutePath is not ("/api/v1/item/list" or "/api/v1/item/skeleton" or "/api/v1/item/playback")) Cache?.Invalidate();
            if (beforeDispose != null) await beforeDispose(data).ConfigureAwait(false);
            return data;
        }
    }

    private record Details(Detail[] Items);

    public async Task<Detail> DetailAsync(Location item, CancellationToken token, bool trash = false)
    {
        // 同一内容仍有库内副本时 detail 按非回收站视图查找，回收站按位置从列表取。
        if (trash)
        {
            var response = await Post<Details>("item/list", new { ids = new[] { item.Id }, in_trash = true, limit = int.MaxValue }, token);
            return response.Items.FirstOrDefault(d => d.Path == item.Path) ?? throw new IOException("素材位置已经改变。");
        }
        return await Get<Detail>($"item/detail?id={Uri.EscapeDataString(item.Id)}&path={Uri.EscapeDataString(item.Path)}", token);
    }

    public Task<Detail> Replace(Location item, byte[] bytes, CancellationToken token)
    {
        var form = new MultipartFormDataContent();
        form.Add(new StringContent(item.Id), "id");
        form.Add(new StringContent(item.Path), "path");
        form.Add(new ByteArrayContent(bytes), "file", Path.GetFileName(item.Path));
        return Send<Detail>(new HttpRequestMessage(HttpMethod.Post, "item/replace") { Content = form }, token);
    }

    private record PlaybackGrant(string Url, long ExpiresAt);
    internal sealed record PlaybackSession(string Ticket, Uri Url, long ExpiresAt);

    public async Task<PlaybackSession> StartPlayback(Location item, CancellationToken token)
    {
        if (await CachedOriginal(item, token) is { } local) return new("", new Uri(local), long.MaxValue);
        var grant = await Post<PlaybackGrant>("item/playback", new { item.Id, item.Path }, token);
        if (string.IsNullOrWhiteSpace(grant.Url) || !grant.Url.StartsWith("item/file?", StringComparison.Ordinal))
            throw new InvalidDataException("服务返回的播放地址无效。");
        var url = new Uri(http.BaseAddress!, grant.Url);
        var query = QueryHelpers.ParseQuery(url.Query);
        if (!query.TryGetValue("playback", out var values) || values.Count != 1 || string.IsNullOrEmpty(values[0]))
            throw new InvalidDataException("服务返回的播放票据无效。");
        return new(values[0]!, url, grant.ExpiresAt);
    }

    public Task DeletePlayback(string ticket, CancellationToken token) =>
        ticket == "" ? Task.CompletedTask : Delete($"item/playback/{Uri.EscapeDataString(ticket)}", token);

    public async Task Download(Location item, Stream target, CancellationToken token)
    {
        if (await CachedOriginal(item, token).ConfigureAwait(false) is { } cached)
        {
            await using var input = File.OpenRead(cached);
            await input.CopyToAsync(target, token).ConfigureAwait(false);
            return;
        }
        var cache = ActiveCache;
        var path = OriginalUrl(item);
        using var request = new HttpRequestMessage(HttpMethod.Get, path);
        using var response = await SendRequest(request, token, HttpCompletionOption.ResponseHeadersRead).ConfigureAwait(false);
        response.EnsureSuccessStatusCode();
        await response.Content.CopyToAsync(target, token).ConfigureAwait(false);
        if (cache is { Settings.Videos: true } && target.CanRead && target.CanSeek)
        {
            target.Position = 0;
            await cache.Put(RemoteCache.FileKey(item.Id), target, token).ConfigureAwait(false);
        }
    }

    public Task<ImportResult> Import(string file, View view, bool local, CancellationToken token, bool skipExisting = true)
    {
        var folder = view.FolderPath;
        string[]? tags = view.Scope == Scope.Tag ? [view.Value] : null;
        string[]? categories = view.Scope == Scope.Category ? [view.Value] : null;
        if (local)
            return Post<ImportResult>("item/add", new { path = file, folder_path = folder, tags, categories, skip_existing = skipExisting }, token);

        var form = new MultipartFormDataContent();
        form.Add(new StreamContent(File.OpenRead(file)), "file", Path.GetFileName(file));
        if (skipExisting) form.Add(new StringContent("true"), "skip_existing");
        form.Add(new StringContent(folder), "folder_path");
        if (tags != null) form.Add(new StringContent(view.Value), "tags");
        if (categories != null) form.Add(new StringContent(view.Value), "categories");
        return Upload(form, token);
    }

    public Task<ImportResult> Upload(MultipartFormDataContent form, CancellationToken token)
    {
        var cache = ActiveCache;
        return Send<ImportResult>(new HttpRequestMessage(HttpMethod.Post, "item/upload") { Content = form }, token, async result =>
        {
            if (cache is not { Settings.Uploads: true } || result.Item == null) return;
            var file = form.FirstOrDefault(part => part.Headers.ContentDisposition?.Name?.Trim('"') == "file");
            if (file == null) return;
            try
            {
                var stream = await file.ReadAsStreamAsync(token).ConfigureAwait(false);
                if (!stream.CanSeek || result.Item.Size > 0 && stream.Length != result.Item.Size) return;
                stream.Position = 0;
                await cache.Put(RemoteCache.FileKey(result.Item.Id), stream, token).ConfigureAwait(false);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or OperationCanceledException or ObjectDisposedException) { }
        });
    }

    private static string OriginalUrl(Location item) =>
        $"item/file?id={Uri.EscapeDataString(item.Id)}&path={Uri.EscapeDataString(item.Path)}";

    private async Task<bool> Validate(string path, long size, CancellationToken token)
    {
        using var request = new HttpRequestMessage(HttpMethod.Head, path);
        using var response = await SendRequest(request, token).ConfigureAwait(false);
        response.EnsureSuccessStatusCode();
        return response.Content.Headers.ContentLength is not long expected || expected == size;
    }

    public async Task<string?> CachedOriginal(Location item, CancellationToken token)
    {
        var cache = ActiveCache;
        if (cache?.Find(RemoteCache.FileKey(item.Id)) is not { } file) return null;
        try { return await Validate(OriginalUrl(item), new FileInfo(file).Length, token).ConfigureAwait(false) && cache == ActiveCache && File.Exists(file) ? file : null; }
        catch (FileNotFoundException) { return null; }
    }

    public async Task<bool> Keep(Location item, bool pin, CancellationToken token)
    {
        if (ActiveCache is not { } cache) return false;
        if (await CachedOriginal(item, token).ConfigureAwait(false) == null)
        {
            using var request = new HttpRequestMessage(HttpMethod.Get, OriginalUrl(item));
            using var response = await SendRequest(request, token, HttpCompletionOption.ResponseHeadersRead).ConfigureAwait(false);
            response.EnsureSuccessStatusCode();
            if (response.Content.Headers.ContentLength > cache.Limit) return false;
            await using var stream = await response.Content.ReadAsStreamAsync(token).ConfigureAwait(false);
            if (!await cache.Put(RemoteCache.FileKey(item.Id), stream, token).ConfigureAwait(false)) return false;
        }
        if (pin) cache.Pin(item.Id, true);
        return true;
    }

    internal const int ThumbnailRetries = 8;
    internal static TimeSpan ThumbnailRetryDelay(int attempt) => TimeSpan.FromMilliseconds(150 * (attempt + 1));
    internal static HttpRequestException ThumbnailMissing() =>
        new("缩略图尚未生成。", null, HttpStatusCode.NotFound);

    // 单次读取图片：仅缩略图的 404（daemon 尚未生成 WebP）返回 null，由调用方决定退避重试。
    internal async Task<byte[]?> TryImageBytes(string id, bool original, CancellationToken token)
    {
        var escaped = Uri.EscapeDataString(id);
        var path = original ? $"item/file?id={escaped}" : $"item/thumbnail?id={escaped}&size=512";
        var cache = ActiveCache;
        var key = original ? RemoteCache.FileKey(id) : RemoteCache.ThumbKey(id);
        if (cache?.Find(key) is { } file)
        {
            try
            {
                if (await Validate(path, new FileInfo(file).Length, token).ConfigureAwait(false) &&
                    await cache.Read(key, token).ConfigureAwait(false) is { } cached) return cached;
            }
            catch (HttpRequestException e) when (!original && e.StatusCode == HttpStatusCode.NotFound) { return null; }
            catch (FileNotFoundException) { }
        }
        using var request = new HttpRequestMessage(HttpMethod.Get, path);
        using var response = await SendRequest(request, token).ConfigureAwait(false);
        if (!original && response.StatusCode == HttpStatusCode.NotFound) return null;
        response.EnsureSuccessStatusCode();
        var data = await response.Content.ReadAsByteArrayAsync(token).ConfigureAwait(false);
        if (cache != null && (original ? cache.Settings.Images : cache.Settings.Thumbnails))
            await cache.Put(key, data, token).ConfigureAwait(false);
        return data;
    }

    public async Task<byte[]> ImageBytes(string id, bool original, CancellationToken token)
    {
        // 首次扫描时 daemon 排队生成 WebP，尚未就绪返回 404。主动取消由 token 抛出，不进入下一轮。
        for (var attempt = 0; ; attempt++)
        {
            var bytes = await TryImageBytes(id, original, token).ConfigureAwait(false);
            if (bytes != null) return bytes;
            if (attempt >= ThumbnailRetries) throw ThumbnailMissing();
            await Task.Delay(ThumbnailRetryDelay(attempt), token).ConfigureAwait(false);
        }
    }

    public async Task Events(Action connected, Action<string> changed, CancellationToken token)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, "events");
        using var response = await SendRequest(request, token, HttpCompletionOption.ResponseHeadersRead);
        response.EnsureSuccessStatusCode();
        using var stream = await response.Content.ReadAsStreamAsync(token);
        connected();
        await foreach (var item in SseParser.Create(stream).EnumerateAsync(token))
        {
            if (item.EventType == "task.progress") continue;
            Cache?.Invalidate();
            checkedKeys.Clear();
            if (item.EventType is "locks.changed" or "lan.access.changed") metadataAllowed = false;
            if (item.EventType != "lan.access.changed" || Cache != null) changed(item.EventType);
        }
    }
}
