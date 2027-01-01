using System.Net;
using System.Windows.Media;
using System.Windows.Media.Imaging;
using SkiaSharp;

namespace Hawk.Win.Core;

internal sealed class Images(
    HawkApi api,
    int concurrency = ImageQueue.DefaultCapacity,
    long cacheBytes = ImageCache.DefaultMaxBytes,
    int cacheEntries = ImageCache.DefaultMaxEntries,
    long cacheEntryBytes = ImageCache.DefaultMaxEntryBytes)
{
    private readonly ImageQueue queue = new(concurrency);
    private readonly ImageCache cache = new(cacheBytes, cacheEntries, cacheEntryBytes);

    // 队列和缓存内部自行同步；网络请求和解码不占用 UI 线程。
    public async Task<BitmapSource> Load(ImageKey key, CancellationToken token)
    {
        token.ThrowIfCancellationRequested();
        var cacheVersion = cache.Version;
        if (cache.TryGet(key, out var cached)) return cached;

        var retriedCache = false;
        var missing = 0;
        while (true)
        {
            (byte[] Data, bool Cached) response;
            try
            {
                using var lease = await queue.EnterAsync(key.IsOriginal, token).ConfigureAwait(false);
                token.ThrowIfCancellationRequested();
                if (cache.TryGet(key, out cached)) return cached;
                response = await api.ImageBytes(key, token).ConfigureAwait(false);
            }
            catch (HttpRequestException e) when (!key.IsOriginal && e.StatusCode == HttpStatusCode.NotFound)
            {
                if (missing >= HawkApi.ThumbnailRetries) throw HawkApi.ThumbnailMissing();
                // 等待 daemon 生成缩略图时不占用下载槽。
                await Task.Delay(HawkApi.ThumbnailRetryDelay(missing++), token).ConfigureAwait(false);
                continue;
            }
            BitmapSource image;
            try { image = await Task.Run(() => Decode(response.Data), token).ConfigureAwait(false); }
            catch (Exception e) when (!key.IsOriginal && e is not (OperationCanceledException or OutOfMemoryException))
            {
                // HEAD 长度相同不能证明 WebP 完整。仅磁盘命中解码失败时立即重取一次。
                api.Cache?.RemoveThumbnail(key.Id);
                if (!response.Cached || retriedCache) throw;
                retriedCache = true;
                continue;
            }
            token.ThrowIfCancellationRequested();
            cache.Set(key, image, cacheVersion);
            return image;
        }
    }

    public void Clear() => cache.Clear();

    public static bool Editable(string path) => Path.GetExtension(path).ToLowerInvariant() is ".jpg" or ".jpeg" or ".png" or ".webp";

    public static byte[] Rotate(byte[] bytes, string path, int angle)
    {
        if (!Editable(path) || angle is not (90 or 180 or 270)) throw new ArgumentException("不支持的格式或角度。");
        var rotated = new TransformedBitmap(Decode(bytes), new RotateTransform(angle));
        if (Path.GetExtension(path).Equals(".webp", StringComparison.OrdinalIgnoreCase))
        {
            using var bitmap = new SKBitmap(rotated.PixelWidth, rotated.PixelHeight, SKColorType.Bgra8888, SKAlphaType.Premul);
            rotated.CopyPixels(System.Windows.Int32Rect.Empty, bitmap.GetPixels(), bitmap.ByteCount, bitmap.RowBytes);
            using var encoded = bitmap.Encode(SKEncodedImageFormat.Webp, 92);
            return encoded?.ToArray() ?? throw new IOException("WebP 编码失败");
        }
        BitmapEncoder encoder;
        BitmapMetadata? metadata = null;
        if (Path.GetExtension(path).Equals(".png", StringComparison.OrdinalIgnoreCase)) encoder = new PngBitmapEncoder();
        else
        {
            encoder = new JpegBitmapEncoder { QualityLevel = 92 };
            using var input = new MemoryStream(bytes);
            var frame = BitmapFrame.Create(input, BitmapCreateOptions.None, BitmapCacheOption.OnLoad);
            metadata = (frame.Metadata as BitmapMetadata)?.Clone();
            metadata?.SetQuery("/app1/ifd/{ushort=274}", (ushort)1);
        }
        encoder.Frames.Add(BitmapFrame.Create(rotated, null, metadata, null));
        using var output = new MemoryStream();
        encoder.Save(output);
        return output.ToArray();
    }

    internal static BitmapSource Decode(byte[] bytes)
    {
        using var input = new MemoryStream(bytes);
        using var codec = SKCodec.Create(input);
        BitmapSource source;
        if (codec != null)
        {
            var info = new SKImageInfo(codec.Info.Width, codec.Info.Height, SKColorType.Bgra8888, SKAlphaType.Premul);
            if ((long)info.Width * info.Height > 100_000_000) throw new InvalidDataException("原图过大，请用系统应用查看。");
            using var bitmap = SKBitmap.Decode(codec, info) ?? throw new InvalidDataException("无法解码图片。");
            source = BitmapSource.Create(info.Width, info.Height, 96, 96, PixelFormats.Pbgra32, null,
                bitmap.GetPixels(), bitmap.ByteCount, bitmap.RowBytes);
            var orientation = (int)codec.EncodedOrigin;
            if (orientation is >= 2 and <= 8)
            {
                var transforms = new TransformGroup();
                if (orientation is 2 or 4 or 5 or 7) transforms.Children.Add(new ScaleTransform(-1, 1));
                transforms.Children.Add(new RotateTransform(orientation switch { 3 or 4 => 180, 5 or 8 => 270, 6 or 7 => 90, _ => 0 }));
                source = new TransformedBitmap(source, transforms);
            }
        }
        else
        {
            // TIFF 等格式交给 Windows 已安装的 WIC 解码器。
            using var stream = new MemoryStream(bytes);
            source = BitmapFrame.Create(stream, BitmapCreateOptions.None, BitmapCacheOption.OnLoad);
        }
        source.Freeze();
        return source;
    }
}
