using System.IO;
using System.Net.Http;
using System.IO.Compression;
using System.Security.Cryptography;
using SkiaSharp;
using System.Text.Json;
using Hawk.Win.Core;
using Xunit;

namespace Hawk.Win.Tests;

public partial class DaemonTests
{
    [Fact]
    public async Task DropMovesPositionsButGroupsContentOnce()
    {
        using var session = await Open();
        var token = session.Token;
        var api = session.Api;
        var browser = new LibraryBrowser(session);
        var source = Source();
        await api.Import(source, browser.Current, true, token);
        await api.Post<ImportResult>("item/add", new { path = source, name = "副本" }, token);
        var both = (await browser.Load(true))!.Items;
        Assert.Equal(2, both.Length);
        var category = new View(Scope.Category, "参考", "参考");
        var tag = new View(Scope.Tag, "橙色", "橙色");
        Assert.Single(BatchChange.For(both, category).Ids);
        await BatchChange.For(both, tag).Apply(session, "添加");
        await BatchChange.For(both, category).Apply(session, "添加");
        var aggregate = await api.Post<CommonMetadata>("item/aggregate", new { ids = BatchChange.Unique(both) }, token);
        Assert.Equal(["参考"], aggregate.CommonCategories);
        Assert.Equal(["橙色"], aggregate.CommonTags);
        var folder = new View(Scope.Folder, "目标", "目标");
        await api.Post<Folder>("folder/create", new { name = folder.Value }, token);
        var move = BatchChange.For(both, folder);
        Assert.Equal(2, move.Ids.Length);
        Assert.Equal(both.Select(x => x.Path), move.Paths);
        await move.Apply(session, "移动");
        browser.Go(folder);
        var moved = (await browser.Load(true))!.Items;
        Assert.Equal(2, moved.Length);
        Assert.Empty(BatchChange.For(moved, folder).Ids);
        Assert.All(moved, i => Assert.True(File.Exists(Path.Combine(Root, i.Path))));
        await BatchChange.For([moved[0]], new(Scope.Root, "根目录")).Apply(session, "移动");
        Assert.Single((await browser.Load(true))!.Items);
        await BatchChange.For(moved, category, true).Apply(session, "移除");
        var detail = await api.DetailAsync(moved[1].Key, token);
        Assert.Empty(detail.Categories);
        Assert.Equal(["橙色"], detail.Tags);
        var page = await api.Post<DuplicatePage>("item/duplicates", new { limit = 10 }, token);
        Assert.Equal(2, Assert.Single(page.Groups).Entries.Length);
    }

    [Fact]
    public async Task LocksSortRenameAndPermanentTrash()
    {
        using var session = await Open();
        var token = session.Token;
        var api = session.Api;
        var browser = new LibraryBrowser(session);
        await api.Post<Folder>("folder/create", new { name = "上级" }, token);
        await api.Post<Folder>("folder/create", new { parent_path = "上级", name = "内部" }, token);
        var folder = new View(Scope.Folder, "内部", "上级/内部");
        var item = (await api.Import(Source(), folder, true, token)).Item;
        browser.Go(folder);
        await api.Put<JsonElement>("view/preference", new { scope = "folder:上级", order_by = "star", order = "asc" }, token);
        Assert.Single((await browser.Load(true))!.Items);
        Assert.Equal("star", browser.OrderBy);
        Assert.True(browser.Ascending);
        await api.Delete("view/preference?scope=" + Uri.EscapeDataString("folder:上级"), token);
        var entry = new Dimension("folder", "上级");
        var category = new Dimension("category", "参考");
        var tag = new Dimension("tag", "风景");
        var body = new { dimension = "folder", name = "上级", password = "测试口令" };
        await api.Post("lock/set", body, token);
        await api.Post("lock/set", new { dimension = "category", name = "参考", password = body.password }, token);
        await api.Post("lock/set", new { dimension = "tag", name = "风景", password = body.password }, token);
        Assert.Empty((await browser.Load(true))!.Items);
        Assert.Equal(entry, browser.Locked);
        Assert.True(await api.Unlock(category, body.password, token));
        Assert.True(api.HasUnlockTicket);
        Assert.True(api.Unlocked(entry));
        Assert.True(api.Unlocked(tag));
        Assert.Single((await browser.Load(true))!.Items);
        Assert.NotEmpty(await api.OriginalBytes(new(item.Id, item.Path), token));
        await Assert.ThrowsAsync<HttpRequestException>(() => session.IntegrationApi.OriginalBytes(new(item.Id, item.Path), token));
        api.Relock(tag);
        Assert.False(api.HasUnlockTicket);
        Assert.False(api.Unlocked(entry));
        Assert.False(api.Unlocked(category));
        Assert.Empty((await browser.Load(false))!.Items);
        await api.Post("lock/remove", body, token);
        await api.Post("lock/remove", new { dimension = "category", name = "参考", password = body.password }, token);
        await api.Post("lock/remove", new { dimension = "tag", name = "风景", password = body.password }, token);
        var updated = await api.Post<Folder>("folder/update", new { path = folder.Value, name = "新名称" }, token);
        browser.Rename(folder, updated.Path);
        var moved = Assert.Single((await browser.Load(true))!.Items);
        Assert.StartsWith("上级/新名称/", moved.Path);
        await api.Post("item/delete", moved.Key, token);
        browser.Go(new(Scope.Trash, "回收站"));
        Assert.Single((await browser.Load(true))!.Items);
        await api.Post("trash/clear", new { }, token);
        Assert.Empty((await browser.Load(true))!.Items);
    }

    [Fact]
    public async Task RotateAndReplaceSingleLocation()
    {
        using var session = await Open();
        var token = session.Token;
        var api = session.Api;
        var source = Source();
        var item = (await api.Import(source, new(Scope.All, "全部"), true, token)).Item;
        var rotated = Images.Rotate(File.ReadAllBytes(source), source, 90);
        var updated = await api.Replace(new(item.Id, item.Path), rotated, token);
        Assert.NotEqual(item.Id, updated.Id);
        Assert.Equal(item.Path, updated.Path);
        Assert.Equal(rotated, await api.OriginalBytes(new(updated.Id, updated.Path), token));
        Assert.Equal(rotated, File.ReadAllBytes(Path.Combine(Root, item.Path)));
    }

    [Fact]
    public async Task SandboxedScriptAndKeywordCommandUseRealLibrary()
    {
        using var session = await Open();
        var item = (await session.Api.Import(Source(), new(Scope.All, "全部"), true, session.Token)).Item;
        using var plugins = new PluginService(session, new Preferences(), temp.FullName);
        await plugins.Manage("install", File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "orientation.hawk.js")));
        const string id = "studio.orientation";
        await plugins.Manage("toggle", new { id, enabled = true });
        Assert.Equal(3, plugins.Commands.Count());
        await plugins.Run(id, "tag", [item.Id]);
        Assert.NotEmpty((await session.Api.DetailAsync(new(item.Id, item.Path), session.Token)).Tags);
        Assert.Contains("方图", (await plugins.Run(id, "summary")).GetString());
        Assert.Equal(item.Id, Assert.Single((await plugins.Run(id, "ratio", input: "1:1")).Deserialize<string[]>()!));
        await plugins.Manage("remove", id);
        Assert.Empty(plugins.Commands);
    }

    [Theory]
    [InlineData(".jpg", SKEncodedImageFormat.Jpeg)]
    [InlineData(".png", SKEncodedImageFormat.Png)]
    [InlineData(".webp", SKEncodedImageFormat.Webp)]
    public void RotationPreservesFormatAndSwapsDimensions(string ext, SKEncodedImageFormat format)
    {
        using var image = new SKBitmap(25, 48);
        using var source = image.Encode(format, 90);
        var rotated = Images.Rotate(source.ToArray(), "file" + ext, 270);
        using var codec = SKCodec.Create(new MemoryStream(rotated));
        Assert.Equal(format, codec.EncodedFormat);
        Assert.Equal(48, codec.Info.Width);
        Assert.Equal(25, codec.Info.Height);
    }

    [Fact]
    public async Task FolderDropPreservesEmptyDirectoriesAndMergesExistingFolders()
    {
        using var session = await Open();
        var source = temp.CreateSubdirectory("下载");
        source.CreateSubdirectory("空目录");
        File.Copy(Source(), Path.Combine(source.CreateSubdirectory("分类").FullName, "图.png"));
        File.WriteAllText(Path.Combine(source.CreateSubdirectory(".hidden").FullName, "x"), "ignored");
        var target = new View(Scope.Root, "根目录");
        var plan = ImportPlan.Collect([source.FullName], target, true, session.Token);
        await plan.EnsureFolders(session);
        await plan.EnsureFolders(session);
        Assert.True(Directory.Exists(Path.Combine(Root, "下载", "空目录")));
        var (file, folder) = Assert.Single(plan.Files);
        var result = await session.Api.Import(file, folder, true, session.Token);
        Assert.Equal("下载/分类/图.png", result.Item.Path);
        var flat = ImportPlan.Collect([source.FullName], target, false, session.Token);
        Assert.Empty(flat.Directories);
        Assert.Equal(target, Assert.Single(flat.Files).Target);
    }

    [Fact]
    public void CacheCopyMovesOnlyGeneratedThumbnails()
    {
        var source = temp.CreateSubdirectory("from");
        var target = temp.CreateSubdirectory("to");
        var path = Path.Combine("库_0123456789abcdef", "thumbnails", "512");
        var dir = source.CreateSubdirectory(path);
        var file = Path.Combine(path, new string('a', 64) + ".webp");
        File.WriteAllText(Path.Combine(source.FullName, file), "cache");
        File.WriteAllText(Path.Combine(dir.FullName, "keep.webp"), "mine");
        var copied = CacheStorage.Copy(source.FullName, target.FullName);
        Assert.Single(copied);
        Assert.Equal("cache", File.ReadAllText(Path.Combine(target.FullName, file)));
        CacheStorage.RemoveOriginals(copied);
        Assert.Equal("mine", File.ReadAllText(Path.Combine(dir.FullName, "keep.webp")));
        Assert.Throws<IOException>(() => CacheStorage.Validate(Root, source.FullName, target.FullName));
    }

    [Fact]
    public void NativeUpdateRejectsCorruptAndForeignPackages()
    {
        string[] files = ["hawk.exe", "hawk-daemon.exe", "hawk-media.exe"];
        using var bytes = new MemoryStream();
        using (var archive = new ZipArchive(bytes, ZipArchiveMode.Create, true))
            foreach (var name in files)
            {
                using var stream = archive.CreateEntry(name).Open();
                stream.WriteByte(1);
            }
        bytes.Position = 0;
        Assert.Throws<InvalidDataException>(() => Updates.Extract(bytes, "bad", temp.FullName));
        bytes.Position = 0;
        Updates.Extract(bytes, Convert.ToHexString(SHA256.HashData(bytes.ToArray())), temp.FullName);
        Assert.Equal(files.Order(), temp.GetFiles().Select(file => file.Name).Order());
        using (var archive = new ZipArchive(bytes, ZipArchiveMode.Update, true))
        using (var stream = archive.CreateEntry("../escape").Open()) stream.WriteByte(1);
        bytes.Position = 0;
        Assert.Throws<InvalidDataException>(() => Updates.Extract(bytes, Convert.ToHexString(SHA256.HashData(bytes.ToArray())), temp.FullName));
        using (var archive = new ZipArchive(bytes, ZipArchiveMode.Update, true)) archive.GetEntry("hawk-media.exe")!.Delete();
        bytes.Position = 0;
        Assert.Throws<InvalidDataException>(() => Updates.Extract(bytes, Convert.ToHexString(SHA256.HashData(bytes.ToArray())), temp.FullName));
    }

    [Fact]
    public async Task WebsitePairingApprovalAndRevocation()
    {
        using var session = await Open(true);
        var token = session.Token;
        var api = session.Api;
        var lan = await api.Get<LanSettings>("app/lan", token);
        var address = $"127.0.0.1:{lan.PeerActivePort}";
        var task = Pairing.Request(address, token);
        PairRequest? request = null;
        for (int i = 0; i < 30 && request == null; i++)
        {
            await Task.Delay(100, token);
            request = (await api.Get<PairRequests>(Pairing.Requests, token)).Requests.FirstOrDefault();
        }
        Assert.NotNull(request);
        await api.Post($"{Pairing.Requests}/{request.Id}/decision", new { allow = true }, token);
        var saved = await task;
        using var peer = saved.Connect();
        await peer.Ready(_ => { });
        Assert.True(peer.CanEdit);
        lan = await api.Put<LanSettings>("app/lan", new { enabled = true, lan.Port, lan.PeerEnabled, lan.PeerPort }, token);
        Assert.True(lan.Active);
        using var http = new HttpClient();
        Assert.Contains("<html", await http.GetStringAsync($"http://127.0.0.1:{lan.ActivePort}/", token));
        var key = Assert.Single(lan.Keys);
        var detail = await api.Get<DeviceKey>($"{Pairing.Keys}/{key.Id}", token);
        Assert.NotNull(detail.AccessKey);
        await api.Delete($"{Pairing.Keys}/{key.Id}", token);
        await Assert.ThrowsAsync<HttpRequestException>(() => peer.Api.Get<AppInfo>("app/info", token));
    }
}
