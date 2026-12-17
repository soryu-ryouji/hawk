using System.Windows.Media;
using System.Windows.Media.Imaging;
using SkiaSharp;

namespace Hawk.Win.Core;

internal sealed class Images(HawkApi api)
{
    private readonly SemaphoreSlim slots = new(6);
    private readonly Dictionary<string, BitmapSource> thumbnails = [];
    private readonly Queue<string> order = new();

    // 缓存及队列只在 UI 线程访问，网络请求和解码不占用 UI 线程。
    public async Task<BitmapSource> Load(string id, bool original, CancellationToken token)
    {
        if (!original && thumbnails.TryGetValue(id, out var cached)) return cached;
        await slots.WaitAsync(token);
        try
        {
            if (!original && thumbnails.TryGetValue(id, out cached)) return cached;
            var bytes = await api.ImageBytes(id, original, token);
            var image = await Task.Run(() => Decode(bytes), token);
            token.ThrowIfCancellationRequested();
            if (!original && thumbnails.TryAdd(id, image))
            {
                order.Enqueue(id);
                if (order.Count > 96) thumbnails.Remove(order.Dequeue());
            }
            return image;
        }
        finally { slots.Release(); }
    }

    private static BitmapSource Decode(byte[] bytes)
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
