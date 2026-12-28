using System.Net;
using System.Security.Cryptography;
using System.Text.Json;

namespace Hawk.Win.Core;

// hawk-daemon/openapi.json 中的 /integration/v1，由桌面端实现。
internal sealed class BrowserListener : IDisposable
{
    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower, MaxDepth = 256 };
    private readonly HttpListener listener = new();
    private readonly CancellationTokenSource lifetime = new();
    private readonly Func<BrowserTarget?> current;
    private readonly TimeProvider clock;
    private readonly Lock tokenLock = new();
    private string? bearer;
    private DateTimeOffset expires;
    public int Port { get; }

    public BrowserListener(int port, Func<BrowserTarget?> current, TimeProvider clock)
    {
        Port = port;
        this.current = current;
        this.clock = clock;
        listener.Prefixes.Add($"http://127.0.0.1:{port}/");
        try { listener.Start(); }
        catch { Dispose(); throw; }
        var token = lifetime.Token;
        _ = Task.Run(() => Listen(token));
    }

    public void Dispose()
    {
        lifetime.Cancel();
        listener.Abort();
        lifetime.Dispose();
    }

    private async Task Listen(CancellationToken token)
    {
        while (!token.IsCancellationRequested)
        {
            try
            {
                var context = await listener.GetContextAsync();
                _ = Respond(context, token);
            }
            catch (Exception) when (token.IsCancellationRequested) { break; }
            catch (HttpListenerException) { if (!listener.IsListening) break; }
        }
    }

    private static (int, object) Fail(int code, string message) => (code, new { status = "error", error = new { message } });

    private async Task Respond(HttpListenerContext context, CancellationToken token)
    {
        using var response = context.Response;
        response.ContentType = "application/json; charset=utf-8";
        response.Headers["Cache-Control"] = "no-store";
        response.Headers["X-Content-Type-Options"] = "nosniff";
        try
        {
            (int code, object result) reply;
            try { reply = await Handle(context.Request, token); }
            catch (HttpRequestException e) when (e.StatusCode is >= HttpStatusCode.BadRequest)
            {
                reply = Fail((int)e.StatusCode.Value, e.Message);
            }
            catch (Exception)
            {
                reply = Fail(502, "无法连接当前素材库，请检查 hawk 的连接状态");
            }
            var bytes = JsonSerializer.SerializeToUtf8Bytes(reply.result, Json);
            response.StatusCode = reply.code;
            response.ContentLength64 = bytes.Length;
            await response.OutputStream.WriteAsync(bytes, token);
        }
        catch (Exception e) when (token.IsCancellationRequested || e is IOException or HttpListenerException or ObjectDisposedException) { }
    }

    private string StatusToken()
    {
        lock (tokenLock)
        {
            var now = clock.GetUtcNow();
            if (bearer == null || now >= expires)
            {
                bearer = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32));
                expires = now.AddMinutes(30);
            }
            return bearer;
        }
    }

    private bool Authorized(string? header)
    {
        lock (tokenLock) return bearer != null && clock.GetUtcNow() < expires && header == "Bearer " + bearer;
    }

    private async Task<(int, object)> Handle(HttpListenerRequest request, CancellationToken token)
    {
        var host = request.Headers["Host"];
        if (!IPAddress.IsLoopback(request.RemoteEndPoint.Address) || !IPAddress.IsLoopback(request.LocalEndPoint.Address) ||
            (host != $"127.0.0.1:{Port}" && host != $"localhost:{Port}"))
            return Fail(403, "仅支持本机访问");
        var origin = request.Headers["Origin"];
        if (origin != null && (!Uri.TryCreate(origin, UriKind.Absolute, out var uri) ||
            uri.Scheme is not ("chrome-extension" or "moz-extension" or "safari-web-extension") || uri.Host == ""))
            return Fail(403, "不支持网页跨源访问");

        var route = (request.HttpMethod, request.RawUrl);
        var status = route == ("GET", "/integration/v1/status");
        var list = route == ("GET", "/integration/v1/folders");
        var item = route == ("POST", "/integration/v1/items");
        if (!status && !list && !item && route != ("POST", "/integration/v1/folders")) return Fail(404, "未知接口");
        if (!status && !Authorized(request.Headers["Authorization"])) return Fail(401, "插件凭证已失效，请重新操作");

        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        if (!item) deadline.CancelAfter(TimeSpan.FromSeconds(90));
        using var upload = item ? new MultipartFormDataContent() : null;
        string? name = null;
        try
        {
            if (upload != null) await BrowserUpload.ReadItem(request, upload, deadline.Token);
            else if (!status && !list) name = await BrowserUpload.FolderName(request, deadline.Token);
        }
        catch (Exception e) when (e is JsonException or InvalidDataException or IOException or ArgumentException or FormatException)
        {
            return Fail(400, "插件请求参数或长度无效");
        }

        // 不重放写入。切库时，旧会话的取消令牌也会中止已发出的请求。
        var target = current();
        if (target == null || target.Session.Token.IsCancellationRequested) return Fail(503, "请先在 hawk 中打开素材库或等待连接恢复");
        if (status) return (200, new { status = "success", data = new { target_id = target.Id, target.Label, token = StatusToken() } });
        if (request.Headers["X-Hawk-Target"] != target.Id) return Fail(409, "素材库已切换，请重新选择保存位置");
        if (!list && !target.Session.CanImport) return Fail(403, "当前连接没有导入权限");

        using var call = CancellationTokenSource.CreateLinkedTokenSource(deadline.Token, target.Session.Token);
        if (!item) call.CancelAfter(TimeSpan.FromSeconds(30));
        var api = target.Session.IntegrationApi;
        try
        {
            if (list) return (200, new { status = "success", data = await api.Get<Folder>("folder/list", call.Token) });
            if (upload != null) await api.Upload(upload, call.Token);
            else await api.Post("folder/create", new { name }, call.Token);
            return (200, new { status = "success" });
        }
        catch (HawkApi.LockedException e)
        {
            return Fail(403, item
                ? "内容已锁定，可能已收藏相同素材。请在 Hawk 解锁后检查素材库和回收站。扩展不共享桌面解锁状态。"
                : e.Message);
        }
    }
}
