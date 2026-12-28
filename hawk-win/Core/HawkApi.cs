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
    private string? unlockTicket;
    private int unlockVersion;

    public bool HasUnlockTicket => unlockTicket != null;
    // 所有锁共用一份全局票据：任一入口解锁后全部锁解锁，任一入口重新锁定都清空它。
    public bool Unlocked(Dimension entry) => unlockTicket != null;
    public void Relock(Dimension? entry = null)
    {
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
        Send<T>(new HttpRequestMessage(HttpMethod.Get, path), token);

    public Task<T> Post<T>(string path, object body, CancellationToken token) =>
        Send<T>(new HttpRequestMessage(HttpMethod.Post, path) { Content = JsonContent.Create(body, options: Json) }, token);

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

    private async Task<T> Send<T>(HttpRequestMessage request, CancellationToken token)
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
            return response.Data ?? throw new InvalidDataException("服务返回的数据为空。");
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
        Delete($"item/playback/{Uri.EscapeDataString(ticket)}", token);

    public async Task Download(Location item, Stream target, CancellationToken token)
    {
        var path = $"item/file?id={Uri.EscapeDataString(item.Id)}&path={Uri.EscapeDataString(item.Path)}";
        using var request = new HttpRequestMessage(HttpMethod.Get, path);
        using var response = await SendRequest(request, token, HttpCompletionOption.ResponseHeadersRead).ConfigureAwait(false);
        response.EnsureSuccessStatusCode();
        await response.Content.CopyToAsync(target, token).ConfigureAwait(false);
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

    public Task<ImportResult> Upload(MultipartFormDataContent form, CancellationToken token) =>
        Send<ImportResult>(new HttpRequestMessage(HttpMethod.Post, "item/upload") { Content = form }, token);

    internal const int ThumbnailRetries = 8;
    internal static TimeSpan ThumbnailRetryDelay(int attempt) => TimeSpan.FromMilliseconds(150 * (attempt + 1));
    internal static HttpRequestException ThumbnailMissing() =>
        new("缩略图尚未生成。", null, HttpStatusCode.NotFound);

    // 单次读取图片：仅缩略图的 404（daemon 尚未生成 WebP）返回 null，由调用方决定退避重试。
    internal async Task<byte[]?> TryImageBytes(string id, bool original, CancellationToken token)
    {
        var escaped = Uri.EscapeDataString(id);
        var path = original ? $"item/file?id={escaped}" : $"item/thumbnail?id={escaped}&size=512";
        using var request = new HttpRequestMessage(HttpMethod.Get, path);
        using var response = await SendRequest(request, token).ConfigureAwait(false);
        if (!original && response.StatusCode == HttpStatusCode.NotFound) return null;
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadAsByteArrayAsync(token).ConfigureAwait(false);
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
            if (item.EventType is not ("task.progress" or "lan.access.changed")) changed(item.EventType);
        }
    }
}
