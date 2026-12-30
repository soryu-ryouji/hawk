using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Hawk.Win.Core;

// 仅保存不带解锁票据取得的内容。文件名不采用服务端路径；读取原件前仍由服务器判定访问权。
internal sealed class RemoteCache
{
    internal record Options(bool Enabled = true, int LimitGB = 20, string? Parent = null,
        bool Metadata = true, bool Thumbnails = true, bool Images = true, bool Videos = true, bool Uploads = true);
    private readonly string configuration;
    private readonly string scope;
    private readonly string home;
    private readonly Lock gate = new();
    private long lastTrim;
    private long estimatedBytes;
    private int revision;
    private string metadataEpoch = "";
    public string MetadataKey(string query) => "m-" + Hash(metadataEpoch + "\n" + query);
    private int generation;
    public int Revision => Volatile.Read(ref revision);
    public Options Settings { get; private set; } = new();
    public string Root => Path.Combine(Settings.Parent ?? home, "hawk-remote", scope);
    public bool Enabled => Settings.Enabled;
    public long Limit => Settings.LimitGB * (1L << 30);
    public static string Hash(string value) => Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(value)));
    public static string FileKey(string id) => "o-" + Hash(id);
    public static string ThumbKey(string id) => "t-" + Hash(id);
    public RemoteCache(string identity, string? directory = null)
    {
        scope = Hash(identity);
        home = directory ?? Preferences.DirectoryPath;
        configuration = Path.Combine(home, $"remote-{scope}.json");
        try
        {
            if (File.Exists(configuration) && JsonSerializer.Deserialize<Options>(File.ReadAllText(configuration)) is { LimitGB: >= 1 and <= 4096 } settings)
                Settings = settings;
            var marker = Path.Combine(Root, "epoch");
            if (File.Exists(marker)) metadataEpoch = File.ReadAllText(marker);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { }
    }

    public void Configure(Options options)
    {
        if (options.LimitGB is < 1 or > 4096) throw new ArgumentException("容量范围为 1–4096 GB。");
        lock (gate)
        {
            Directory.CreateDirectory(home);
            var root = Path.Combine(options.Parent ?? home, "hawk-remote", scope);
            Directory.CreateDirectory(root);
            var temp = configuration + ".tmp";
            File.WriteAllText(temp, JsonSerializer.Serialize(options));
            File.Move(temp, configuration, true);
            Settings = options;
            generation++;
            Invalidate();
            Trim(false);
        }
    }

    private static bool CacheFailure(Exception e) => e is IOException or UnauthorizedAccessException;
    public string? Find(string key)
    {
        if (!Enabled) return null;
        var path = Path.Combine(Root, key + ".cache");
        try
        {
            if (!File.Exists(path) || File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint)) return null;
            if (key.StartsWith("m-") && DateTime.UtcNow - File.GetLastWriteTimeUtc(path) > TimeSpan.FromMinutes(5)) return null;
            File.SetLastAccessTimeUtc(path, DateTime.UtcNow);
            return path;
        }
        catch (Exception e) when (CacheFailure(e)) { return null; }
    }

    public async Task<byte[]?> Read(string key, CancellationToken token)
    {
        try { return Find(key) is { } path ? await File.ReadAllBytesAsync(path, token).ConfigureAwait(false) : null; }
        catch (Exception e) when (CacheFailure(e)) { return null; }
    }

    public Task<bool> Put(string key, byte[] bytes, CancellationToken token, int? version = null) =>
        Put(key, new MemoryStream(bytes, false), token, version);

    public async Task<bool> Put(string key, Stream stream, CancellationToken token, int? version = null)
    {
        var epoch = Volatile.Read(ref generation);
        if (!Enabled || stream.CanSeek && stream.Length > Limit) return false;
        var root = Root;
        var temp = Path.Combine(root, Guid.NewGuid().ToString("N") + ".partial");
        try
        {
            Directory.CreateDirectory(root);
            await using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 81920, true))
            {
                await stream.CopyToAsync(output, token).ConfigureAwait(false);
                if (output.Length == 0 || output.Length > Limit) return false;
            }
            lock (gate)
            {
                if (epoch != generation || version.HasValue && version != revision) return false;
                var target = Path.Combine(root, key + ".cache");
                File.Move(temp, target, true);
                estimatedBytes += new FileInfo(target).Length;
                if (lastTrim == 0 || estimatedBytes > Limit || Environment.TickCount64 - lastTrim > 15000)
                    Trim(false);
                return File.Exists(target);
            }
        }
        catch (Exception e) when (CacheFailure(e)) { return false; }
        finally { try { File.Delete(temp); } catch (Exception e) when (CacheFailure(e)) { } }
    }

    public void RemoveThumbnail(string id)
    {
        try { File.Delete(Path.Combine(Root, ThumbKey(id) + ".cache")); }
        catch (Exception e) when (CacheFailure(e)) { }
    }

    public bool Pinned(string id) => File.Exists(Path.Combine(Root, FileKey(id) + ".pin"));
    public void Pin(string id, bool pin)
    {
        lock (gate)
        {
            var path = Path.Combine(Root, FileKey(id) + ".pin");
            if (!pin) File.Delete(path);
            else if (Find(FileKey(id)) != null) File.WriteAllText(path, "");
            else throw new IOException("无法保留文件，请检查缓存容量和可用空间。");
        }
    }

    private FileInfo[] Files() => Directory.Exists(Root) ? new DirectoryInfo(Root).GetFiles("*.cache") : [];
    public long Usage() { lock (gate) return Files().Sum(f => f.Length); }
    public void Invalidate()
    {
        lock (gate)
        {
            Interlocked.Increment(ref revision);
            metadataEpoch = Guid.NewGuid().ToString("N");
            try { if (Directory.Exists(Root)) File.WriteAllText(Path.Combine(Root, "epoch"), metadataEpoch); }
            catch (Exception e) when (CacheFailure(e)) { }
        }
    }
    public void Trim(bool clear)
    {
        lock (gate)
        {
            if (clear) { generation++; Invalidate(); }
            lastTrim = Environment.TickCount64;
            var files = Files();
            long total = files.Sum(f => f.Length);
            foreach (var file in files.OrderBy(f => f.LastAccessTimeUtc))
            {
                if (!clear && total <= Limit) break;
                if (File.Exists(Path.ChangeExtension(file.FullName, ".pin"))) continue;
                try { var size = file.Length; file.Delete(); total -= size; }
                catch (Exception e) when (CacheFailure(e)) { }
            }
            estimatedBytes = total;
        }
    }
}
