using System.IO;
using System.Net.Http;
using System.Text.Json;
using Hawk.Win.Core;
using Xunit;

namespace Hawk.Win.Tests;

public partial class DaemonTests : IDisposable
{
    private readonly DirectoryInfo temp = Directory.CreateTempSubdirectory("hawk-win-test-");
    private string Root => Path.Combine(temp.FullName, "素材 库");

    public void Dispose() => temp.Delete(true);

    private async Task<LibrarySession> Open(bool peer = false)
    {
        var config = Directory.CreateDirectory(Path.Combine(Root, ".hawk"));
        File.WriteAllText(Path.Combine(config.FullName, "config.toml"),
            $"[web]\npeer_enabled = {peer.ToString().ToLowerInvariant()}\npeer_port = 34525\n");
        var session = LibrarySession.OpenLocal(Root, temp.FullName);
        try { await session.Ready(_ => { }).WaitAsync(TimeSpan.FromSeconds(30)); }
        catch { session.Dispose(); throw; }
        return session;
    }

    private string Source()
    {
        var file = Path.Combine(temp.FullName, "图片 #1.png");
        File.Copy(Path.Combine(AppContext.BaseDirectory, "source.png"), file);
        return file;
    }

    [Fact]
    public async Task LocalRoundTripWithEventsMetadataAndDuplicateLocations()
    {
        using var session = await Open();
        var token = session.Token;
        var api = session.Api;
        var browser = new LibraryBrowser(session);
        Assert.Empty((await browser.Load(true))!.Items);
        var connected = new TaskCompletionSource();
        var changed = new TaskCompletionSource();
        using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var stream = api.Events(() => connected.TrySetResult(), _ => changed.TrySetResult(), stop.Token);
        await connected.Task.WaitAsync(stop.Token);
        var file = Source();
        var item = (await api.Import(file, browser.Current, true, token)).Item;
        await changed.Task.WaitAsync(stop.Token);
        stop.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => stream);
        Assert.True((await api.Import(file, browser.Current, true, token)).Skipped);
        var thumbnail = await session.Images.Load(ImageKey.Thumbnail(item.Id), token);
        Assert.True(thumbnail.IsFrozen);
        Assert.True(thumbnail.PixelWidth > 0);
        Assert.Equal(File.ReadAllBytes(file), await api.OriginalBytes(new(item.Id, item.Path), token));
        var asset = Assert.Single((await browser.Load(true))!.Items);
        var data = await api.DetailAsync(asset.Key, token);
        await api.Post<Folder>("folder/create", new { name = "作品", parent_path = "" }, token);
        var edit = MetadataEdit.From(data) with { Name = "图像", Folder = "作品", Tags = "甲,乙，甲", Star = 5, Annotation = "日落" };
        var updated = await api.Post<Detail>("item/update", edit.Patch(data), token);
        Assert.Equal("作品/图像.png", updated.Path);
        Assert.Equal(["甲", "乙"], updated.Tags);
        browser.Search = "图像";
        browser.Filters = new(Star: 5, Ext: "png");
        var matches = (await browser.Load(true))!;
        Assert.Equal(1, matches.FilterCounts!.Stars[5]);
        Assert.Equal(1, matches.FilterCounts.Extensions["png"]);
        var result = Assert.Single(matches.Items);
        Assert.Equal("日落", (await api.DetailAsync(result.Key, token)).Annotation);
        var batch = MetadataEdit.From(updated) with { Tags = "丙" };
        await api.Post<BatchResult>("item/batch_update", batch.Batch([result]), token);
        Assert.Contains("甲", (await api.DetailAsync(result.Key, token)).Tags);
        await api.Post<ImportResult>("item/add", new { path = file, name = "保留" }, token);
        await api.Post("item/delete", result.Key, token);
        browser.Go(new(Scope.Trash, "回收站"));
        var trash = Assert.Single((await browser.Load(true))!.Items);
        Assert.Equal(trash.Path, (await api.DetailAsync(trash.Key, token, true)).Path);
        Assert.True(File.Exists(Path.Combine(Root, "保留.png")));
        await api.Post("item/restore", trash.Key, token);
        browser.Step(-1);
        Assert.Equal(2, (await browser.Load(true))!.Items.Length);
        session.Dispose();
        Assert.True(token.IsCancellationRequested);
        using var reopened = await Open();
        Assert.Equal(2, (await new LibraryBrowser(reopened).Load(true))!.Items.Length);
    }

    [Fact]
    public async Task PublicDuplicateOpensWhenPrimaryFolderIsLocked()
    {
        using var session = await Open();
        var api = session.Api;
        var token = session.Token;
        var file = Source();
        var first = (await api.Post<ImportResult>("item/add", new { path = file, folder_path = "A" }, token)).Item;
        var second = (await api.Post<ImportResult>("item/add", new { path = file, folder_path = "B" }, token)).Item;
        Assert.Equal(first.Id, second.Id);
        Assert.Equal("A/" + Path.GetFileName(file), first.Path);
        await api.Post("lock/set", new { dimension = "folder", name = "A", password = "测试口令" }, token);
        var visible = Assert.Single((await new LibraryBrowser(session).Load(true))!.Items);
        Assert.Equal("B/" + Path.GetFileName(file), visible.Path);
        Assert.Equal(File.ReadAllBytes(file), await api.OriginalBytes(visible.Key, token));
        Assert.True((await session.Images.Load(ImageKey.Original(visible.Key), token)).PixelWidth > 0);
        var exported = Path.Combine(temp.FullName, "导出.png");
        File.WriteAllText(exported, "old");
        await api.Export(visible, exported, token);
        Assert.Equal(File.ReadAllBytes(file), File.ReadAllBytes(exported));
        // 同一内容的公开原图虽已进内存缓存，另一位置仍须独立鉴权。
        var locked = ImageKey.Original(new(first.Id, first.Path));
        var denied = await Assert.ThrowsAsync<HttpRequestException>(() => session.Images.Load(locked, token));
        Assert.Equal(System.Net.HttpStatusCode.Forbidden, denied.StatusCode);
    }

    [Fact]
    public async Task LibrarySettingsPersistInDaemon()
    {
        using var session = await Open();
        var token = session.Token;
        var api = session.Api;
        var before = await api.Get<LibraryInfo>("library/info", token);
        var periodic = !before.Scan!.Periodic;
        var changed = await api.SetPeriodic(periodic, token);
        Assert.Equal(periodic, changed.Scan!.Periodic);
        Assert.Equal(before.Scan.Interval, changed.Scan.Interval);
        var lan = await api.Get<LanSettings>("app/lan", token);
        Assert.False(lan.PeerEnabled);
        var roundTrip = await api.SetPeerEnabled(lan, false, token);
        Assert.Equal(lan.PeerPort, roundTrip.PeerPort);
        var report = await api.Post<CleanupResult>("library/cleanup_index", new { }, token);
        Assert.Equal(0, report.Removed);
        await api.Post("tag/create", new { name = "隐藏示例" }, token);
        await api.SetHidden("tag", "隐藏示例", true, token);
        session.Dispose();
        using var reopened = LibrarySession.OpenLocal(Root, temp.FullName);
        await reopened.Ready(_ => { });
        Assert.Equal(periodic, (await reopened.Api.Get<LibraryInfo>("library/info", reopened.Token)).Scan!.Periodic);
        Assert.Contains("隐藏示例", (await reopened.Api.Get<Hidden>("global_filter/list", reopened.Token)).Tags);
        await reopened.Api.SetHidden("tag", "隐藏示例", false, reopened.Token);
        Assert.Empty((await reopened.Api.Get<Hidden>("global_filter/list", reopened.Token)).Tags);
    }

    [Fact]
    public async Task SavedPeerRestoresWithCurrentUserAndKeepsOfflineProfile()
    {
        using var local = await Open(true);
        var lan = await local.Api.Get<LanSettings>("app/lan", local.Token);
        var address = $"127.0.0.1:{lan.PeerActivePort}";
        var key = await local.Api.Post<JsonElement>("app/lan/device-keys", new { label = "重连" }, local.Token);
        var accessKey = key.GetProperty("access_key").GetString()!;
        var file = Path.Combine(temp.FullName, "settings.json");
        using (var manual = LibrarySession.Connect(address, accessKey))
        {
            await manual.Ready(_ => { });
            var settings = Preferences.Read(file);
            settings.Remember(Root);
            settings.RememberPeer(manual.SavePeer());
        }

        Assert.DoesNotContain(accessKey, File.ReadAllText(file));
        var reopened = Preferences.Read(file);
        Assert.Null(reopened.LastLibrary);
        var saved = Assert.Single(reopened.SavedPeers);
        Assert.Same(saved, reopened.LastPeer);
        using (var restored = saved.Connect())
        {
            await restored.Ready(_ => { });
            Assert.Equal(saved.Id, restored.Peer!.PeerId);
            Assert.True(restored.CanEdit);
            reopened.RememberPeer(restored.SavePeer());
            Assert.Single(reopened.SavedPeers);
        }
        Assert.Throws<System.Security.Cryptography.CryptographicException>(() =>
            (saved with { Address = "http://127.0.0.1:12345" }).Connect());
        using var different = LibrarySession.Connect(address, accessKey, "other-device");
        await Assert.ThrowsAsync<InvalidDataException>(() => different.Ready(_ => { }));
        using var invalid = SavedPeer.Create(new PeerInfo(saved.Id, "设备", "库", 3), different.Address, "invalid").Connect();
        await Assert.ThrowsAsync<HttpRequestException>(() => invalid.Ready(_ => { }));
        Assert.Equal(saved.Id, Preferences.Read(file).LastPeerId);

        local.Dispose();
        using var offline = saved.Connect();
        await Assert.ThrowsAsync<HttpRequestException>(() => offline.Ready(_ => { }));
        Assert.NotNull(Preferences.Read(file).LastPeer);
        reopened.Remember(Root);
        Assert.Null(Preferences.Read(file).LastPeer);
        Assert.Single(Preferences.Read(file).SavedPeers);
        reopened.ForgetPeer(saved.Id);
        Assert.Empty(Preferences.Read(file).SavedPeers);
        Assert.Equal(Root, Preferences.Read(file).LastLibrary);
    }

    [Fact]
    public async Task PeerUsesBearerAndUploadsUnicodeFile()
    {
        using var local = await Open(true);
        var info = await local.Api.Get<JsonElement>("app/info", local.Token);
        var port = info.GetProperty("lan").GetProperty("peer_port").GetInt32();
        var address = $"127.0.0.1:{port}";
        using var bad = LibrarySession.Connect(address, "invalid");
        await Assert.ThrowsAsync<HttpRequestException>(() => bad.Ready(_ => { }));
        var key = await local.Api.Post<JsonElement>("app/lan/device-keys", new { label = "测试" }, local.Token);
        using var peer = LibrarySession.Connect(address, key.GetProperty("access_key").GetString()!);
        await peer.Ready(_ => { });
        Assert.True(peer.CanEdit);
        var file = Source();
        var result = await peer.Api.Import(file, new(Scope.Tag, "测试", "测试"), false, peer.Token);
        Assert.Equal(Path.GetFileName(file), result.Item.Path);
        Assert.Contains("测试", result.Item.Tags);
        Assert.Equal(File.ReadAllBytes(file), await peer.Api.OriginalBytes(new(result.Item.Id, result.Item.Path), peer.Token));
        var lan = await local.Api.Get<LanSettings>("app/lan", local.Token);
        Assert.True(lan.PeerActive);
        var stopped = await local.Api.SetPeerEnabled(lan, false, local.Token);
        Assert.False(stopped.PeerEnabled);
        Assert.False(stopped.PeerActive);
        Assert.Equal(lan.Enabled, stopped.Enabled);
    }
}
