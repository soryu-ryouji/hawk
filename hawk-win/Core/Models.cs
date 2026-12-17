namespace Hawk.Win.Core;

// 仅投影 hawk-daemon/openapi.json 中客户端使用的字段。
internal record Startup(string Status, string? Phase, int? Processed, int? Total, string? Message);
internal record PeerInfo(string PeerId, string Name, string LibraryName, int Protocol);
internal record AppInfo(string Role, string Channel);
internal record LibraryInfo(string Name, string Path, ScanInfo? Scan = null);
internal record CleanupResult(int Checked, int Removed);
internal record ScanInfo(bool Periodic, int Interval);
internal record LanSettings(bool Enabled, int Port, bool PeerEnabled, int PeerPort, bool PeerActive, int? PeerActivePort, string? PeerError);
internal record Folder(string Path, string Name, int Count, Folder[] Children, long ModificationTime = 0);
internal record Taxon(string Name, int Count);
internal record Hidden(string[] Folders, string[] Categories, string[] Tags);
internal record Swatch(string Color, double Percentage);
internal record Skeleton(Asset[] Items, long TotalSize);
internal readonly record struct Location(string Id, string Path);
internal record Asset(string Id, string Path, int Width, int Height, int Star, long Size)
{
    public Location Key => new(Id, Path);
    public string FileName => System.IO.Path.GetFileName(Path);
    public string Dimensions => Width > 0 && Height > 0 ? $"{Width} × {Height}" : FormatSize(Size);
    public string Stars => Star > 0 ? $"★{Star}" : "";

    public static string FormatSize(long bytes) => bytes switch
    {
        < 1024 => $"{bytes} B",
        < 1048576 => $"{bytes / 1024d:N1} KB",
        < 1073741824 => $"{bytes / 1048576d:N1} MB",
        _ => $"{bytes / 1073741824d:N2} GB"
    };
}

internal record Detail(string Id, string Path, string Name, string Ext, string[] Tags, string[] Categories,
    string? Annotation, string? Url, int Star, Swatch[] Palette, long ModificationTime);
internal record ImportResult(Detail Item, bool Skipped);
internal record BatchResult(int Updated, string[] MissingIds, string[] Conflicts);

internal enum Scope { All, Root, Uncategorized, Untagged, Trash, Folder, Category, Tag }
internal record View(Scope Scope, string Name, string Value = "")
{
    public bool Trash => Scope == Scope.Trash;
    public string FolderPath => Scope == Scope.Folder ? Value : "";
}

internal record Query(View View, string Search, string OrderBy, bool Ascending, int? Star, string? Color, int? MinSide = null)
{
    public object Body(Hidden hidden, int? limit = null)
    {
        var words = Search.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        var scope = View.Scope;
        var hide = words.Length == 0 && scope is Scope.All or Scope.Root or Scope.Uncategorized or Scope.Untagged;
        return new
        {
            limit,
            min_side_gte = MinSide,
            keywords = words.Length == 0 ? null : words,
            order_by = OrderBy,
            order = Ascending ? "asc" : "desc",
            Star,
            Color,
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
