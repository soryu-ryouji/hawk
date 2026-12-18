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

    public void Clear() { thumbnails.Clear(); order.Clear(); }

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
