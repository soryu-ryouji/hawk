using System.Collections.Concurrent;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using Hawk.Win.Core;
using Xunit;

namespace Hawk.Win.Tests;

public class ImageTests
{
    private static ImageKey Original(string id) => ImageKey.Original(new(id, id + ".png"));
    private static readonly byte[] SourceBytes = File.ReadAllBytes(Path.Combine(AppContext.BaseDirectory, "source.png"));

    [Fact]
    public async Task QueueServesOriginalsFirstAndNewestThumbnailBeforeOlderOnes()
    {
        var queue = new ImageQueue(2);
        using var blocker1 = await queue.EnterAsync(false, CancellationToken.None);
        using var blocker2 = await queue.EnterAsync(false, CancellationToken.None);
        Assert.Equal(2, queue.ActiveCount);

        var oldThumbnail = queue.EnterAsync(false, CancellationToken.None).AsTask();
        var olderThumbnail = queue.EnterAsync(false, CancellationToken.None).AsTask();
        var newThumbnail = queue.EnterAsync(false, CancellationToken.None).AsTask();
        var firstOriginal = queue.EnterAsync(true, CancellationToken.None).AsTask();
        var secondOriginal = queue.EnterAsync(true, CancellationToken.None).AsTask();
        Assert.Equal(5, queue.WaitingCount);
        Assert.False(oldThumbnail.IsCompleted);

        blocker1.Dispose();
        using var original1 = await Granted(firstOriginal);
        Assert.False(secondOriginal.IsCompleted);
        Assert.False(newThumbnail.IsCompleted);
        original1.Dispose();

        using var original2 = await Granted(secondOriginal);
        Assert.False(newThumbnail.IsCompleted);
        original2.Dispose();

        using var thumbNew = await Granted(newThumbnail);
        Assert.False(olderThumbnail.IsCompleted);
        Assert.False(oldThumbnail.IsCompleted);
        thumbNew.Dispose();

        using var thumbOlder = await Granted(olderThumbnail);
        Assert.False(oldThumbnail.IsCompleted);
        thumbOlder.Dispose();

        using var thumbOld = await Granted(oldThumbnail);
        blocker2.Dispose();
        thumbOld.Dispose();
        Assert.Equal(0, queue.ActiveCount);
        Assert.Equal(0, queue.WaitingCount);
    }

    [Fact]
    public async Task QueueCancellationOnlyRemovesTheCanceledWaiter()
    {
        var queue = new ImageQueue(1);
        using var blocker = await queue.EnterAsync(false, CancellationToken.None);
        using var cancel = new CancellationTokenSource();
        var canceled = queue.EnterAsync(false, cancel.Token).AsTask();
        var kept = queue.EnterAsync(true, CancellationToken.None).AsTask();
        Assert.Equal(2, queue.WaitingCount);

        cancel.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => canceled);
        Assert.Equal(1, queue.WaitingCount);
        Assert.Equal(1, queue.ActiveCount);
        Assert.False(kept.IsCompleted);

        blocker.Dispose();
        using var lease = await Granted(kept);
        lease.Dispose();
        Assert.Equal(0, queue.ActiveCount);
        Assert.Equal(0, queue.WaitingCount);
    }

    [Fact]
    public async Task ImagesCapsConcurrentDownloadsAtSix()
    {
        const int total = 8;
        var sync = new object();
        var inFlight = 0;
        var peak = 0;
        var started = 0;
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var reached = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var api = new HawkApi(new Uri("http://localhost:27375"), new StubHandler(async (_, token) =>
        {
            lock (sync)
            {
                inFlight++;
                peak = Math.Max(peak, inFlight);
            }
            if (Interlocked.Increment(ref started) == ImageQueue.DefaultCapacity) reached.TrySetResult();
            try
            {
                await release.Task.WaitAsync(token);
                return ImageResponse();
            }
            finally
            {
                lock (sync) inFlight--;
            }
        }));
        var images = new Images(api);
        var loads = Enumerable.Range(0, total).Select(i => images.Load(ImageKey.Thumbnail($"image{i}"), CancellationToken.None)).ToArray();

        await reached.Task.WaitAsync(TimeSpan.FromSeconds(10));
        await Task.Delay(100);
        Assert.Equal(ImageQueue.DefaultCapacity, Volatile.Read(ref started));
        Assert.Equal(ImageQueue.DefaultCapacity, peak);

        release.SetResult();
        var results = await Task.WhenAll(loads).WaitAsync(TimeSpan.FromSeconds(10));
        Assert.All(results, image => Assert.True(image.IsFrozen));
        Assert.Equal(total, Volatile.Read(ref started));
        Assert.Equal(ImageQueue.DefaultCapacity, peak);
    }

    [Fact]
    public async Task LoadPrefersOriginalAndNewThumbnailOverQueuedOldThumbnails()
    {
        var requests = new ConcurrentQueue<string>();
        var blocked = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var api = new HawkApi(new Uri("http://localhost:27375"), new StubHandler(async (request, token) =>
        {
            var key = Key(request);
            requests.Enqueue(key);
            if (key == "t:block")
            {
                blocked.TrySetResult();
                await release.Task.WaitAsync(token);
            }
            return ImageResponse();
        }));
        var images = new Images(api, concurrency: 1);

        var blocking = images.Load(ImageKey.Thumbnail("block"), CancellationToken.None);
        await blocked.Task.WaitAsync(TimeSpan.FromSeconds(10));
        var oldThumbnail = images.Load(ImageKey.Thumbnail("old"), CancellationToken.None);
        var original = images.Load(Original("orig"), CancellationToken.None);
        var newThumbnail = images.Load(ImageKey.Thumbnail("new"), CancellationToken.None);
        release.SetResult();
        await Task.WhenAll(blocking, oldThumbnail, original, newThumbnail).WaitAsync(TimeSpan.FromSeconds(10));

        Assert.Equal(["t:block", "o:orig", "t:new", "t:old"], requests.ToArray());
    }

    [Fact]
    public async Task ThumbnailRetryBackoffDoesNotHoldTheDownloadSlot()
    {
        var requests = new ConcurrentQueue<string>();
        var counts = new ConcurrentDictionary<string, int>();
        var firstArrived = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseFirst = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var api = new HawkApi(new Uri("http://localhost:27375"), new StubHandler(async (request, token) =>
        {
            var key = Key(request);
            var attempt = counts.AddOrUpdate(key, 1, (_, value) => value + 1);
            requests.Enqueue($"{key}#{attempt}");
            if (key == "t:retry" && attempt == 1)
            {
                firstArrived.TrySetResult();
                await releaseFirst.Task.WaitAsync(token);
                return NotFoundResponse();
            }
            return ImageResponse();
        }));
        var images = new Images(api, concurrency: 1);

        var retried = images.Load(ImageKey.Thumbnail("retry"), CancellationToken.None);
        await firstArrived.Task.WaitAsync(TimeSpan.FromSeconds(10));
        var other = images.Load(ImageKey.Thumbnail("other"), CancellationToken.None);
        releaseFirst.SetResult();
        await Task.WhenAll(retried, other).WaitAsync(TimeSpan.FromSeconds(10));

        Assert.Equal(["t:retry#1", "t:other#1", "t:retry#2"], requests.ToArray());
    }

    [Fact]
    public async Task CancellationIsNotRetriedAndReleasesTheSlot()
    {
        var attempts = 0;
        var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var api = new HawkApi(new Uri("http://localhost:27375"), new StubHandler(async (request, token) =>
        {
            if (Key(request) == "t:cancel")
            {
                Interlocked.Increment(ref attempts);
                entered.TrySetResult();
                await release.Task.WaitAsync(token);
            }
            return ImageResponse();
        }));
        var images = new Images(api, concurrency: 1);
        using var cancel = new CancellationTokenSource();

        var canceled = images.Load(ImageKey.Thumbnail("cancel"), cancel.Token);
        await entered.Task.WaitAsync(TimeSpan.FromSeconds(10));
        var next = images.Load(Original("next"), CancellationToken.None);
        cancel.Cancel();
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => canceled);
        release.SetResult();
        var image = await next.WaitAsync(TimeSpan.FromSeconds(10));
        Assert.True(image.IsFrozen);
        await Task.Delay(200);
        Assert.Equal(1, Volatile.Read(ref attempts));
    }

    [Fact]
    public async Task LoadCachesThumbnailsAndOriginalsAndClearInvalidatesBoth()
    {
        var requests = new ConcurrentQueue<string>();
        using var api = new HawkApi(new Uri("http://localhost:27375"), new StubHandler((request, _) =>
        {
            requests.Enqueue(Key(request));
            return Task.FromResult(ImageResponse());
        }));
        var images = new Images(api, concurrency: 2);

        var thumbnail = await images.Load(ImageKey.Thumbnail("a"), CancellationToken.None);
        var original = await images.Load(Original("a"), CancellationToken.None);
        Assert.NotSame(thumbnail, original);
        await images.Load(ImageKey.Thumbnail("a"), CancellationToken.None);
        await images.Load(Original("a"), CancellationToken.None);
        Assert.Equal(["t:a", "o:a"], requests.ToArray());

        images.Clear();
        await images.Load(Original("a"), CancellationToken.None);
        await images.Load(ImageKey.Thumbnail("a"), CancellationToken.None);
        Assert.Equal(["t:a", "o:a", "o:a", "t:a"], requests.ToArray());
    }

    [Fact]
    public async Task BrokenThumbnailDoesNotRemainInRemoteCache()
    {
        var directory = Directory.CreateTempSubdirectory("hawk-win-damaged-thumb-");
        try
        {
            var cache = new RemoteCache("damaged", directory.FullName);
            var key = RemoteCache.ThumbKey("item");
            Assert.True(await cache.Put(key, new byte[SourceBytes.Length], default));
            var requests = new List<HttpMethod>();
            using var api = new HawkApi(new Uri("http://localhost"), new StubHandler((request, _) =>
            {
                requests.Add(request.Method);
                return Task.FromResult(ImageResponse());
            })) { Cache = cache };
            var images = new Images(api);
            var image = await images.Load(ImageKey.Thumbnail("item"), default);
            Assert.True(image.PixelWidth > 0);
            Assert.Equal([HttpMethod.Head, HttpMethod.Get], requests);
            Assert.Equal(SourceBytes, await cache.Read(key, default));
        }
        finally { directory.Delete(true); }
    }

    [Theory]
    [InlineData("image", null, true)]
    [InlineData("video", "pending", true)]
    [InlineData("video", "failed", false)]
    [InlineData("document", null, false)]
    [InlineData("audio", null, false)]
    public void ThumbnailEligibilityMatchesMediaState(string kind, string? status, bool expected)
    {
        var item = new Asset("id", "item", 0, 0, 0, 0, kind, status == null ? null : new(status));
        Assert.Equal(expected, item.CanThumbnail);
    }

    [Fact]
    public async Task CanceledLoadDoesNotReturnCachedPixels()
    {
        using var api = new HawkApi(new Uri("http://localhost"), new StubHandler((_, _) => Task.FromResult(ImageResponse())));
        var images = new Images(api);
        await images.Load(Original("a"), CancellationToken.None);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => images.Load(Original("a"), new CancellationToken(true)));
    }

    [Fact]
    public async Task LoadAppliesTheConfiguredCacheEntryLimit()
    {
        var requests = new ConcurrentQueue<string>();
        using var api = new HawkApi(new Uri("http://localhost:27375"), new StubHandler((request, _) =>
        {
            requests.Enqueue(Key(request));
            return Task.FromResult(ImageResponse());
        }));
        var images = new Images(api, concurrency: 2, cacheEntries: 2);

        await images.Load(Original("a"), CancellationToken.None);
        await images.Load(Original("b"), CancellationToken.None);
        await images.Load(Original("a"), CancellationToken.None);
        Assert.Equal(["o:a", "o:b"], requests.ToArray());

        await images.Load(Original("c"), CancellationToken.None);
        await images.Load(Original("b"), CancellationToken.None);
        Assert.Equal(["o:a", "o:b", "o:c", "o:b"], requests.ToArray());
    }

    [Fact]
    public async Task LoadRetriesThumbnail404ButNotOriginal404()
    {
        var thumbnailAttempts = 0;
        var originalAttempts = 0;
        using var api = new HawkApi(new Uri("http://localhost:27375"), new StubHandler((request, _) =>
        {
            if (Key(request).StartsWith("o:", StringComparison.Ordinal))
            {
                Interlocked.Increment(ref originalAttempts);
                return Task.FromResult(NotFoundResponse());
            }
            return Task.FromResult(Interlocked.Increment(ref thumbnailAttempts) < 2 ? NotFoundResponse() : ImageResponse());
        }));

        var images = new Images(api);
        Assert.True((await images.Load(ImageKey.Thumbnail("a"), CancellationToken.None)).IsFrozen);
        Assert.Equal(2, thumbnailAttempts);
        var error = await Assert.ThrowsAsync<HttpRequestException>(() => images.Load(Original("a"), CancellationToken.None));
        Assert.Equal(HttpStatusCode.NotFound, error.StatusCode);
        Assert.Equal(1, originalAttempts);
    }

    [Fact]
    public void CacheIsBoundedByDecodedBytesAndEvictsLeastRecentlyUsed()
    {
        var cache = new ImageCache(maxBytes: 192, maxEntries: 10, maxEntryBytes: 128);
        var a = Bitmap(4, 4);
        var b = Bitmap(4, 4);
        var c = Bitmap(4, 4);
        var d = Bitmap(4, 4);
        Assert.Equal(64, ImageCache.DecodedBytes(a));
        Assert.True(cache.Set(ImageKey.Thumbnail("a"), a, cache.Version));
        Assert.True(cache.Set(ImageKey.Thumbnail("b"), b, cache.Version));
        Assert.True(cache.TryGet(ImageKey.Thumbnail("a"), out var hit));
        Assert.Same(a, hit);
        Assert.True(cache.Set(ImageKey.Thumbnail("c"), c, cache.Version));
        Assert.Equal(3, cache.Count);
        Assert.Equal(192, cache.Bytes);

        Assert.True(cache.Set(ImageKey.Thumbnail("d"), d, cache.Version));
        Assert.Equal(192, cache.Bytes);
        Assert.Equal(3, cache.Count);
        Assert.False(cache.TryGet(ImageKey.Thumbnail("b"), out _));
        Assert.True(cache.TryGet(ImageKey.Thumbnail("a"), out _));
        Assert.True(cache.TryGet(ImageKey.Thumbnail("c"), out _));
        Assert.True(cache.TryGet(ImageKey.Thumbnail("d"), out _));
        Assert.False(cache.TryGet(Original("a"), out _));

        var oversized = Bitmap(8, 8);
        Assert.False(cache.Set(ImageKey.Thumbnail("big"), oversized, cache.Version));
        Assert.Equal(192, cache.Bytes);
        Assert.False(cache.TryGet(ImageKey.Thumbnail("big"), out _));
    }

    [Fact]
    public void CacheSeparatesOriginalsFromThumbnailsAndClearPreventsStaleWrites()
    {
        var cache = new ImageCache(maxBytes: 1024, maxEntries: 2, maxEntryBytes: 128);
        var thumbnail = Bitmap(2, 2);
        var original = Bitmap(4, 4);
        Assert.True(cache.Set(ImageKey.Thumbnail("a"), thumbnail, cache.Version));
        Assert.True(cache.Set(Original("a"), original, cache.Version));
        Assert.Equal(2, cache.Count);
        Assert.True(cache.TryGet(ImageKey.Thumbnail("a"), out var thumbHit));
        Assert.Same(thumbnail, thumbHit);
        Assert.True(cache.TryGet(Original("a"), out var originalHit));
        Assert.Same(original, originalHit);

        var version = cache.Version;
        cache.Clear();
        Assert.Equal(0, cache.Count);
        Assert.Equal(0, cache.Bytes);
        Assert.False(cache.TryGet(ImageKey.Thumbnail("a"), out _));
        Assert.False(cache.TryGet(Original("a"), out _));
        Assert.False(cache.Set(ImageKey.Thumbnail("a"), thumbnail, version));
        Assert.True(cache.Set(ImageKey.Thumbnail("a"), thumbnail, cache.Version));
        Assert.Equal(1, cache.Count);
    }

    private static async Task<IDisposable> Granted(Task<IDisposable> task) =>
        await task.WaitAsync(TimeSpan.FromSeconds(10));

    private static string Key(HttpRequestMessage request)
    {
        var original = request.RequestUri!.AbsolutePath.EndsWith("/item/file", StringComparison.Ordinal);
        var id = "";
        foreach (var part in request.RequestUri.Query.TrimStart('?').Split('&', StringSplitOptions.RemoveEmptyEntries))
        {
            var pair = part.Split('=', 2);
            if (pair[0] == "id") id = Uri.UnescapeDataString(pair[1]);
        }
        return $"{(original ? "o" : "t")}:{id}";
    }

    private static HttpResponseMessage ImageResponse() => new(HttpStatusCode.OK) { Content = new ByteArrayContent(SourceBytes) };

    private static HttpResponseMessage NotFoundResponse() => new(HttpStatusCode.NotFound) { Content = new ByteArrayContent([]) };

    private static BitmapSource Bitmap(int width, int height)
    {
        var pixels = new byte[width * height * 4];
        var image = BitmapSource.Create(width, height, 96, 96, PixelFormats.Pbgra32, null, pixels, width * 4);
        image.Freeze();
        return image;
    }

    private sealed class StubHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> respond) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            respond(request, cancellationToken);
    }
}
