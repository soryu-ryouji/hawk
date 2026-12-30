using System.IO;
using System.Net.Http;
using System.Text.Json;
using Hawk.Win.Core;
using Xunit;

namespace Hawk.Win.Tests;

public partial class DaemonTests
{
    [Fact]
    public async Task RemoteUploadReusesSeekableFileAndStillChecksAccess()
    {
        using var local = await Open(true);
        var lan = await local.Api.Get<LanSettings>("app/lan", local.Token);
        var key = await local.Api.Post<JsonElement>("app/lan/device-keys", new { label = "缓存测试" }, local.Token);
        using var peer = LibrarySession.Connect($"127.0.0.1:{lan.PeerActivePort}", key.GetProperty("access_key").GetString()!);
        await peer.Ready(_ => { });
        Assert.NotNull(peer.Api.Cache);
        Assert.Same(peer.Api.Cache, peer.IntegrationApi.Cache);
        var cache = peer.Api.Cache = peer.IntegrationApi.Cache = new RemoteCache("test", temp.FullName);
        var token = peer.Token;
        var source = Source();
        var bytes = await File.ReadAllBytesAsync(source, token);
        var form = new MultipartFormDataContent();
        form.Add(new StreamContent(new MemoryStream(bytes)), "file", "blob");
        var result = await peer.IntegrationApi.Upload(form, token);
        var item = new Location(result.Item.Id, result.Item.Path);
        Assert.Equal(bytes, await cache.Read(RemoteCache.FileKey(item.Id), token));
        Assert.NotNull(await peer.Api.CachedOriginal(item, token));
        Assert.Equal(bytes, await peer.Api.ImageBytes(item.Id, true, token));
        await peer.Api.Get<Hidden>("lock/list", token);
        await peer.Api.DetailAsync(item, token);
        Assert.NotEmpty(Directory.GetFiles(cache.Root, "m-*.cache"));
        var file = await peer.Api.Import(source, new View(Scope.Root, "根目录"), false, token);
        Assert.Equal(item.Id, file.Item.Id);
        lan = await local.Api.Get<LanSettings>("app/lan", token);
        await local.Api.Delete($"{Pairing.Keys}/{Assert.Single(lan.Keys).Id}", token);
        await Assert.ThrowsAsync<HttpRequestException>(() => peer.Api.CachedOriginal(item, token));
    }

    [Fact]
    public async Task RemoteDiskCacheScopesAndRetainsPinnedEntries()
    {
        var cache = new RemoteCache("first", temp.FullName);
        var key = RemoteCache.FileKey("../a");
        Assert.True(await cache.Put(key, new byte[] { 1, 2, 3 }, default));
        Assert.Null(new RemoteCache("second", temp.FullName).Find(key));
        var version = cache.Revision;
        cache.Invalidate();
        Assert.False(await cache.Put(cache.MetadataKey("old"), new byte[] { 4 }, default, version));
        cache.Pin("../a", true);
        cache.Trim(true);
        var reopened = new RemoteCache("first", temp.FullName);
        Assert.True(reopened.Pinned("../a"));
        Assert.Equal(3L, reopened.Usage());
        reopened.Pin("../a", false);
        reopened.Trim(true);
        Assert.Null(reopened.Find(key));
        reopened.Configure(new RemoteCache.Options(false, 1));
        Assert.False(new RemoteCache("first", temp.FullName).Enabled);
    }
}
