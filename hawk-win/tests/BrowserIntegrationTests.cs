using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Hawk.Win.Core;
using Xunit;

namespace Hawk.Win.Tests;

public partial class DaemonTests
{
    private sealed class Clock : TimeProvider
    {
        public DateTimeOffset Now { get; set; } = DateTimeOffset.UtcNow;
        public override DateTimeOffset GetUtcNow() => Now;
    }

    private static HttpClient Extension(BrowserIntegration integration)
    {
        Assert.True(integration.Port.HasValue, integration.Status);
        Assert.InRange(integration.Port.Value, 27401, 27410);
        return new HttpClient(new HttpClientHandler { UseProxy = false, AllowAutoRedirect = false })
        {
            BaseAddress = new Uri($"http://127.0.0.1:{integration.Port}/integration/v1/"),
            Timeout = TimeSpan.FromSeconds(10)
        };
    }

    private static StringContent JsonBody(object value) => new(JsonSerializer.Serialize(value), Encoding.UTF8, "application/json");

    private static async Task<string> Authorize(HttpClient client)
    {
        using var status = await client.GetAsync("status");
        status.EnsureSuccessStatusCode();
        Assert.True(status.Headers.CacheControl?.NoStore);
        Assert.False(status.Headers.Contains("Access-Control-Allow-Origin"));
        var data = (await status.Content.ReadFromJsonAsync<JsonElement>()).GetProperty("data");
        Assert.Equal(3, data.EnumerateObject().Count());
        var token = data.GetProperty("token").GetString()!;
        client.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", token);
        client.DefaultRequestHeaders.Remove("X-Hawk-Target");
        client.DefaultRequestHeaders.Add("X-Hawk-Target", data.GetProperty("target_id").GetString());
        return token;
    }

    [Fact]
    public async Task ExtensionApiSavesToLocalAndPeerWithSourceAndHashName()
    {
        using var local = await Open(true);
        var lan = await local.Api.Get<LanSettings>("app/lan", local.Token);
        var key = await local.Api.Post<JsonElement>("app/lan/device-keys", new { label = "浏览器测试" }, local.Token);
        using var peer = LibrarySession.Connect($"127.0.0.1:{lan.PeerActivePort}", key.GetProperty("access_key").GetString()!);
        await peer.Ready(_ => { });
        using var integration = new BrowserIntegration();
        integration.SetEnabled(true);
        using var client = Extension(integration);
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await client.GetAsync("status")).StatusCode);
        foreach (var target in new[] { local, peer })
        {
            integration.SetTarget(target);
            if (target == peer)
            {
                using var stale = await client.PostAsync("folders", JsonBody(new { name = "错误的库" }));
                Assert.Equal(HttpStatusCode.Conflict, stale.StatusCode);
                Assert.False(Directory.Exists(Path.Combine(Root, "错误的库")));
            }
            await Authorize(client);
            var folder = target.Local ? "本机收藏" : "远程收藏";
            var start = new ProcessStartInfo("node")
            {
                WorkingDirectory = AppContext.BaseDirectory,
                CreateNoWindow = true,
                UseShellExecute = false,
                RedirectStandardError = true,
                ArgumentList = { "browser-smoke.mjs", integration.Port!.Value.ToString(), folder }
            };
            using var process = Process.Start(start)!;
            var errors = process.StandardError.ReadToEndAsync();
            await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(25));
            Assert.True(process.ExitCode == 0, await errors);
            var file = Assert.Single(Directory.GetFiles(Path.Combine(Root, folder)));
            Assert.Equal(".png", Path.GetExtension(file));
            Assert.Equal(File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "source.png")), File.ReadAllBytes(file));
            var id = Path.GetFileNameWithoutExtension(file);
            var detail = await local.Api.DetailAsync(new Location(id, folder + "/" + Path.GetFileName(file)), local.Token);
            Assert.Equal("https://example.org/images?id=1", detail.Url);
        }
        integration.SetTarget(null);
        integration.UpdateLabel(peer, "旧请求返回");
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await client.GetAsync("folders")).StatusCode);
        integration.SetEnabled(false);
        Assert.Null(integration.Port);
    }

    [Fact]
    public async Task BrowserRejectsLockedDuplicatesEvenWhenDesktopIsUnlocked()
    {
        using var local = await Open();
        using var integration = new BrowserIntegration();
        integration.SetTarget(local);
        integration.SetEnabled(true);
        using var client = Extension(integration);
        await Authorize(client);

        const string locked = "私密收藏";
        const string other = "公开收藏";
        const string original = "https://x.com/artist/status/98765/video/1";
        const string password = "测试口令";
        var api = local.Api;
        var token = local.Token;
        await api.Post("folder/create", new { name = locked }, token);
        await api.Post("folder/create", new { name = other }, token);
        await api.Post("lock/set", new { dimension = "folder", name = locked, password }, token);

        var video = File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "frame.mp4"));
        async Task<HttpResponseMessage> Save(string folder, string website)
        {
            using var form = new MultipartFormDataContent();
            form.Add(new ByteArrayContent(video), "file", "blob");
            form.Add(new StringContent(folder), "folder_path");
            form.Add(new StringContent(website), "website");
            return await client.PostAsync("items", form);
        }

        async Task RejectDuplicate(string folder)
        {
            using var reply = await Save(folder, "https://x.com/another/status/12345/video/1");
            Assert.Equal(HttpStatusCode.Forbidden, reply.StatusCode);
            const string message = "内容已锁定，可能已收藏相同素材。请在 Hawk 解锁后检查素材库和回收站。扩展不共享桌面解锁状态。";
            // 锁定响应只给操作提示，不能包含已收藏素材的路径、标识或来源。
            Assert.Equal(JsonSerializer.Serialize(new { status = "error", error = new { message } }), await reply.Content.ReadAsStringAsync());
        }

        using var first = await Save(locked, original);
        Assert.Equal(HttpStatusCode.OK, first.StatusCode);
        Assert.Equal("{\"status\":\"success\"}", await first.Content.ReadAsStringAsync());
        await RejectDuplicate(locked);

        Assert.True(await api.Unlock(new Dimension("folder", locked), password, token));
        Assert.False(local.IntegrationApi.HasUnlockTicket);
        await RejectDuplicate(locked);
        await RejectDuplicate(other);
        Assert.Empty(Directory.GetFiles(Path.Combine(Root, other)));
        var asset = Assert.Single((await new LibraryBrowser(local).Load(true))!.Items);
        Assert.Equal(locked + "/" + asset.Id + ".mp4", asset.Path);
        Assert.Equal(original, (await api.DetailAsync(asset.Key, token)).Url);
    }

    [Fact]
    public async Task BrowserForwardsLargeVideoWithSourceAndUnchangedBytes()
    {
        using var local = await Open();
        using var integration = new BrowserIntegration();
        integration.SetTarget(local);
        integration.SetEnabled(true);
        using var client = Extension(integration);
        client.Timeout = TimeSpan.FromMinutes(2);
        await Authorize(client);

        const string website = "https://x.com/artist/status/98765/video/1";
        const long size = 257L << 20;
        using var video = File.Create(Path.Combine(temp.FullName, "video.mp4"));
        video.Write(File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "frame.mp4")));
        // 大小为零的 free box 延伸到文件末尾，避免在内存中构造整段视频。
        video.Write("\0\0\0\0free"u8);
        video.SetLength(size);
        video.Position = 0;
        var expected = SHA256.HashData(video);
        video.Position = 0;
        using var form = new MultipartFormDataContent();
        form.Add(new StreamContent(video), "file", "external.mp4");
        form.Add(new StringContent(website), "website");
        using var reply = await client.PostAsync("items", form);
        Assert.True(reply.IsSuccessStatusCode, await reply.Content.ReadAsStringAsync());
        var asset = Assert.Single((await new LibraryBrowser(local).Load(true))!.Items);
        Assert.True(asset.IsVideo);
        Assert.Equal(size, asset.Size);
        Assert.Equal(asset.Id + ".mp4", asset.Path);
        Assert.Equal(website, (await local.Api.DetailAsync(asset.Key, local.Token)).Url);
        using var saved = File.OpenRead(Path.Combine(Root, asset.Path));
        Assert.Equal(expected, SHA256.HashData(saved));
    }

    [Fact]
    public async Task BrowserChecksTextFieldsEvenForRequestsOverTwoGiB()
    {
        using var local = await Open();
        using var integration = new BrowserIntegration();
        integration.SetTarget(local);
        integration.SetEnabled(true);
        using var client = Extension(integration);
        await Authorize(client);

        // 用文件长度声明大请求。前两个字段合计超限，读取到它们时就应返回，无须暂存整个文件。
        using var video = File.Create(Path.Combine(temp.FullName, "large.mp4"));
        video.SetLength((2L << 30) + 1);
        using var form = new MultipartFormDataContent();
        form.Add(new StringContent(new string('x', 1 << 19)), "folder_path");
        form.Add(new StringContent(new string('y', (1 << 19) + 1)), "website");
        form.Add(new StreamContent(video), "file", "blob");
        Assert.True(form.Headers.ContentLength > (2L << 30));
        using var tooMuchText = await client.PostAsync("items", form);
        Assert.Equal(HttpStatusCode.RequestEntityTooLarge, tooMuchText.StatusCode);
        Assert.Contains("1 MiB", await tooMuchText.Content.ReadAsStringAsync());
        Assert.Empty((await new LibraryBrowser(local).Load(true))!.Items);
    }

    [Fact]
    public async Task BrowserBatchUsesAnAvailablePortAndForwardsLargeImagesOnce()
    {
        using var local = await Open();
        using var other = new BrowserIntegration();
        other.SetEnabled(true);
        using var integration = new BrowserIntegration();
        integration.SetTarget(local);
        integration.SetEnabled(true);
        Assert.NotNull(other.Port);
        Assert.NotEqual(other.Port, integration.Port);
        using var client = Extension(integration);
        client.DefaultRequestHeaders.Add("Origin", "safari-web-extension://test");
        var token = await Authorize(client);
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var connected = new TaskCompletionSource();
        var changed = new TaskCompletionSource();
        var events = local.Api.Events(() => connected.TrySetResult(), _ => changed.TrySetResult(), stop.Token);
        await connected.Task.WaitAsync(stop.Token);

        var png = File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "source.png"));
        var inputs = await Task.WhenAll(Enumerable.Range(1, 3).Select(async n =>
        {
            // 超过内存缓冲阈值，附加不同字节验证三份数据独立入库。
            var image = new byte[256 * 1024 + n];
            png.CopyTo(image, 0);
            image[^1] = (byte)n;
            using var form = new MultipartFormDataContent();
            form.Add(new ByteArrayContent(image), "file", "blob");
            using var reply = await client.PostAsync("items", form);
            Assert.Equal(HttpStatusCode.OK, reply.StatusCode);
            Assert.Equal("{\"status\":\"success\"}", await reply.Content.ReadAsStringAsync());
            return image;
        }));
        await changed.Task.WaitAsync(stop.Token);
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => events);
        var files = Directory.GetFiles(Root, "*.png").OrderBy(path => new FileInfo(path).Length).ToArray();
        Assert.Equal(3, files.Length);
        for (var i = 0; i < files.Length; i++) Assert.Equal(inputs[i], File.ReadAllBytes(files[i]));
        integration.SetEnabled(false);
        integration.SetEnabled(true);
        using var fresh = Extension(integration);
        Assert.NotEqual(token, await Authorize(fresh));
    }

    [Fact]
    public async Task BrowserRejectsCrossOriginStaleTokensAndExtraFields()
    {
        using var local = await Open();
        var time = new Clock();
        using var integration = new BrowserIntegration(time);
        integration.SetTarget(local);
        integration.SetEnabled(true);
        using var client = Extension(integration);
        client.DefaultRequestHeaders.Host = "example.org";
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("status")).StatusCode);
        client.DefaultRequestHeaders.Host = null;
        client.DefaultRequestHeaders.Add("Origin", "https://example.org");
        Assert.Equal(HttpStatusCode.Forbidden, (await client.GetAsync("status")).StatusCode);
        client.DefaultRequestHeaders.Remove("Origin");
        client.DefaultRequestHeaders.Add("Origin", "moz-extension://test");
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("folders")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await client.GetAsync("lan")).StatusCode);
        var token = await Authorize(client);
        Assert.Equal(token, await Authorize(client));
        var status = await client.GetStringAsync("status");
        Assert.DoesNotContain("127.0.0.1", status);
        Assert.DoesNotContain(temp.Name, status);
        Assert.DoesNotContain("credential", status, StringComparison.OrdinalIgnoreCase);
        time.Now = time.Now.AddMinutes(30);
        Assert.Equal(HttpStatusCode.Unauthorized, (await client.GetAsync("folders")).StatusCode);
        Assert.NotEqual(token, await Authorize(client));
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsync("folders", JsonBody(new { name = "x", parent_path = "sub" }))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsync("folders", JsonBody(new { name = new string('x', 8192) }))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsJsonAsync("folders", new { name = "chunked" })).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsync("items", JsonBody(new { path = "x" }))).StatusCode);
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsync("folders", new StringContent("{\"name\":\"a\",\"name\":\"b\"}", Encoding.UTF8, "application/json"))).StatusCode);
        foreach (var field in new[] { "path", "name", "tags", "file", "website" })
        {
            using var body = new MultipartFormDataContent();
            body.Add(new ByteArrayContent([1, 2, 3]), "file", "file.png");
            body.Add(new StringContent("https://example.org"), "website");
            body.Add(new StringContent("x"), field);
            Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsync("items", body)).StatusCode);
        }
        using var empty = new MultipartFormDataContent();
        empty.Add(new ByteArrayContent([]), "file", "blob");
        Assert.Equal(HttpStatusCode.BadRequest, (await client.PostAsync("items", empty)).StatusCode);
        Assert.Empty((await new LibraryBrowser(local).Load(true))!.Items);
    }
}
