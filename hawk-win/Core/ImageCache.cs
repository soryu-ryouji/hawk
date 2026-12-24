using System.Windows.Media.Imaging;

namespace Hawk.Win.Core;

// 按解码后像素字节数限制的 LRU 缓存。缩略图和原图共用预算，超出单张上限的原图不进入缓存。
internal sealed class ImageCache
{
    public const long DefaultMaxBytes = 128L * 1024 * 1024;
    public const int DefaultMaxEntries = 96;
    public const long DefaultMaxEntryBytes = 64L * 1024 * 1024;

    private readonly object sync = new();
    private readonly Dictionary<Key, Entry> entries = [];
    private readonly LinkedList<Key> lru = new();
    private readonly long maxBytes;
    private readonly int maxEntries;
    private readonly long maxEntryBytes;
    private long bytes;
    private long version;

    public ImageCache(long maxBytes = DefaultMaxBytes, int maxEntries = DefaultMaxEntries, long maxEntryBytes = DefaultMaxEntryBytes)
    {
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxBytes);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxEntries);
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(maxEntryBytes);
        this.maxBytes = maxBytes;
        this.maxEntries = maxEntries;
        this.maxEntryBytes = Math.Min(maxEntryBytes, maxBytes);
    }

    public long MaxBytes => maxBytes;
    public int MaxEntries => maxEntries;
    public long MaxEntryBytes => maxEntryBytes;
    public long Bytes { get { lock (sync) return bytes; } }
    public int Count { get { lock (sync) return entries.Count; } }
    public long Version { get { lock (sync) return version; } }

    internal static long DecodedBytes(BitmapSource image) => (long)image.PixelWidth * image.PixelHeight * 4;

    public bool TryGet(string id, bool original, out BitmapSource image)
    {
        var key = new Key(id, original);
        lock (sync)
        {
            if (!entries.TryGetValue(key, out var entry))
            {
                image = null!;
                return false;
            }
            if (entry.Node is { List: not null } node)
            {
                lru.Remove(node);
                lru.AddFirst(node);
            }
            image = entry.Image;
            return true;
        }
    }

    public bool Set(string id, bool original, BitmapSource image, long expectedVersion)
    {
        var size = DecodedBytes(image);
        if (size > maxEntryBytes) return false;
        var key = new Key(id, original);
        var node = new LinkedListNode<Key>(key);
        lock (sync)
        {
            if (expectedVersion != version) return false;
            if (entries.Remove(key, out var previous))
            {
                bytes -= previous.Bytes;
                if (previous.Node is { List: not null } old) lru.Remove(old);
            }
            while (entries.Count > 0 && (entries.Count >= maxEntries || bytes + size > maxBytes))
            {
                var oldest = lru.Last!;
                var entry = entries[oldest.Value];
                lru.RemoveLast();
                entries.Remove(oldest.Value);
                bytes -= entry.Bytes;
            }
            if (entries.Count >= maxEntries || bytes + size > maxBytes) return false;
            lru.AddFirst(node);
            entries[key] = new Entry(image, size, node);
            bytes += size;
            return true;
        }
    }

    public void Clear()
    {
        lock (sync)
        {
            entries.Clear();
            lru.Clear();
            bytes = 0;
            version++;
        }
    }

    private sealed class Entry(BitmapSource image, long bytes, LinkedListNode<Key> node)
    {
        public BitmapSource Image { get; } = image;
        public long Bytes { get; } = bytes;
        public LinkedListNode<Key> Node { get; } = node;
    }

    private readonly record struct Key(string Id, bool Original);
}
