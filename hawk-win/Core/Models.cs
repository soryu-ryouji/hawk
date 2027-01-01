namespace Hawk.Win.Core;

// 仅投影 hawk-daemon/openapi.json 中客户端使用的字段。
internal record Startup(string Status, string? Phase, int? Processed, int? Total, string? Message);
internal record PeerInfo(string PeerId, string Name, string LibraryName, int Protocol, string? TargetLibraryId = null);
internal record AppInfo(string Role, string Channel);
internal record LibraryInfo(string Name, string Path, ScanInfo? Scan = null);
internal record CleanupResult(int Checked, int Removed);
internal record ScanInfo(bool Periodic, int Interval);
internal record LanSettings(bool Enabled, int Port, bool PeerEnabled, int PeerPort, bool PeerActive, int? PeerActivePort, string? PeerError,
    bool Active, int? ActivePort, string? Error, DeviceKey[] Keys, string TargetLibraryId, string PeerId, string Name, string LibraryName);
internal record Folder(string Path, string Name, int Count, Folder[] Children, long ModificationTime = 0);
internal record Taxon(string Name, int Count);
internal record Hidden(string[] Folders, string[] Categories, string[] Tags)
{
    // 嵌套锁只允许把最外层入口带到锁定后的导航和本机偏好中。
    public View VisibleFolder(View view)
    {
        if (view.Scope != Scope.Folder) return view;
        foreach (var path in Folders)
            if (view.Value.StartsWith(path + '/', StringComparison.Ordinal))
                view = new(Scope.Folder, Path.GetFileName(path), path);
        return view;
    }

    public Dimension? Covering(View view)
    {
        var name = view.Value;
        if (view.Scope == Scope.Folder)
            while (name != "" && !Folders.Contains(name)) name = BatchChange.Parent(name);
        else if (view.Scope == Scope.Category && !Categories.Contains(name) || view.Scope == Scope.Tag && !Tags.Contains(name)) return null;
        return view.Kind != null && name != "" ? new(view.Kind, name) : null;
    }
}
internal record Swatch(string Color, double Percentage);
internal record Skeleton(Asset[] Items, long TotalSize, FilterCounts? FilterCounts = null);

internal record FilterCounts(int[] Stars, Dictionary<string, int> Extensions)
{
    public static FilterCounts From(Asset[] items)
    {
        var counts = new FilterCounts(new int[6], []);
        foreach (var item in items)
        {
            if (item.Star is >= 0 and <= 5) counts.Stars[item.Star]++;
            var name = item.FileName;
            var dot = name.LastIndexOf('.');
            if (dot <= 0 || dot == name.Length - 1) continue;
            var ext = name[(dot + 1)..].ToLowerInvariant();
            counts.Extensions[ext] = counts.Extensions.GetValueOrDefault(ext) + 1;
        }
        return counts;
    }
}
internal readonly record struct Location(string Id, string Path);
// 缩略图按内容共享；读取原图的访问权限取决于所选位置。
internal readonly record struct ImageKey(string Id, string? OriginalPath)
{
    public bool IsOriginal => OriginalPath != null;
    public static ImageKey Thumbnail(string id) => new(id, null);
    public static ImageKey Original(Location item) => new(item.Id, item.Path);
}
internal record MediaInfo(string Status, long? DurationMs = null, string? MimeType = null,
    string? VideoCodec = null, string? AudioCodec = null, bool? HasAudio = null);

internal record Asset(string Id, string Path, int Width, int Height, int Star, long Size,
    string ResourceKind = "image", MediaInfo? Media = null)
{
    public Location Key => new(Id, Path);
    public string FileName => System.IO.Path.GetFileName(Path);
    public bool IsImage => ResourceKind == "image";
    public bool IsVideo => ResourceKind == "video";
    public bool CanThumbnail => IsImage || (IsVideo && Media?.Status != "failed");
    public string Dimensions => Width > 0 && Height > 0 ? $"{Width} × {Height}" : FormatSize(Size);
    public string Caption
    {
        get
        {
            if (!IsVideo) return Dimensions;
            return Media?.DurationMs is > 0 ? $"视频 · {FormatDuration(Media.DurationMs.Value)}" : "视频";
        }
    }
    public string Stars => Star > 0 ? $"★{Star}" : "";

    public static string FormatDuration(long milliseconds)
    {
        var duration = TimeSpan.FromMilliseconds(Math.Max(0, milliseconds));
        return duration.TotalHours >= 1
            ? $"{(int)duration.TotalHours}:{duration.Minutes:00}:{duration.Seconds:00}"
            : $"{duration.Minutes:00}:{duration.Seconds:00}";
    }

    public static string FormatSize(long bytes) => bytes switch
    {
        < 1024 => $"{bytes} B",
        < 1048576 => $"{bytes / 1024d:N1} KB",
        < 1073741824 => $"{bytes / 1048576d:N1} MB",
        _ => $"{bytes / 1073741824d:N2} GB"
    };
}

internal record Detail(string Id, string Path, string Name, string Ext, string[] Tags, string[] Categories,
    string? Annotation, string? Url, int Star, Swatch[] Palette, long ModificationTime, string[]? Paths = null,
    int Width = 0, int Height = 0, long Size = 0, string ResourceKind = "image", MediaInfo? Media = null);
internal record ImportResult(Detail Item, bool Skipped);
internal record BatchResult(int Updated, string[] MissingIds, string[] Conflicts)
{
    public string Summary(string action) => $"{action} · 已更新 {Updated} 项" +
        (MissingIds.Length > 0 ? $"，未处理 {MissingIds.Length} 项" : "") +
        (Conflicts.Length > 0 ? $"，同名冲突跳过 {Conflicts.Length} 项：{string.Join("、", Conflicts.Take(3))}" : "");
}

internal enum Scope { All, Root, Uncategorized, Untagged, Trash, Folder, Category, Tag }
internal record View(Scope Scope, string Name, string Value = "")
{
    public string? Kind => Scope is Scope.Folder or Scope.Category or Scope.Tag ? Scope.ToString().ToLowerInvariant() : null;
    public string? SortKey => Kind == null ? null : $"{Kind}:{Value}";
    public bool Trash => Scope == Scope.Trash;
    public string DisplayName => Scope == Scope.Folder ? Value : Name;
    public string FolderPath => Scope == Scope.Folder ? Value : "";
}

internal record ItemFilters(int? Star = null, Dimensions? Size = null, string? Color = null, string? Ext = null)
{
    public int Count => (Star.HasValue ? 1 : 0) + (Size != null ? 1 : 0) + (Color != null ? 1 : 0) + (Ext != null ? 1 : 0);
}

internal record Query(View View, string Search, string OrderBy, bool Ascending, ItemFilters Filters, string[]? Ids = null)
{
    public object Body(Hidden hidden, int? limit = null, bool? includeFilterCounts = null)
    {
        var words = Search.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        var scope = View.Scope;
        var hide = Ids == null && words.Length == 0 && scope is Scope.All or Scope.Root or Scope.Uncategorized or Scope.Untagged;
        return new
        {
            limit,
            include_filter_counts = includeFilterCounts,
            ids = Ids,
            min_side_gte = Filters.Size?.Min,
            min_side_lte = Filters.Size?.Max,
            min_width = Filters.Size?.MinWidth,
            max_width = Filters.Size?.MaxWidth,
            min_height = Filters.Size?.MinHeight,
            max_height = Filters.Size?.MaxHeight,
            keywords = words.Length == 0 ? null : words,
            order_by = Ids == null ? OrderBy : "ids",
            order = Ascending ? "asc" : "desc",
            Filters.Star,
            Filters.Color,
            Filters.Ext,
            in_trash = View.Trash,
            folders = scope is Scope.Root or Scope.Folder ? new[] { View.FolderPath } : null,
            folders_exact = scope == Scope.Root,
            without_categories = scope == Scope.Uncategorized,
            without_tags = scope == Scope.Untagged,
            categories = scope == Scope.Category ? new[] { View.Value } : null,
            tags = scope == Scope.Tag ? new[] { View.Value } : null,
            exclude_folders = hide ? hidden.Folders : null,
            exclude_categories = hide ? hidden.Categories : null,
            exclude_tags = hide ? hidden.Tags : null
        };
    }
}
