namespace Hawk.Win.Core;

// 文件夹作用于位置；标签、分类、评分作用于内容，不能用同一种去重规则。
internal record BatchChange(string[] Ids, string[]? Paths = null, string? FolderPath = null,
    string[]? AddTags = null, string[]? AddCategories = null, string[]? RemoveTags = null,
    string[]? RemoveCategories = null, int? Star = null)
{
    public static string[] Unique(IEnumerable<Asset> items) => items.Select(i => i.Id).Distinct().ToArray();

    public static BatchChange For(Asset[] selection, View target, bool remove = false)
    {
        if (target.Scope is Scope.Folder or Scope.Root && !remove)
        {
            var moving = selection.Where(i => Parent(i.Path) != target.FolderPath).ToArray();
            return new(moving.Select(i => i.Id).ToArray(), moving.Select(i => i.Path).ToArray(), target.FolderPath);
        }
        var ids = Unique(selection);
        return (target.Scope, remove) switch
        {
            (Scope.Category, false) => new(ids, AddCategories: [target.Value]),
            (Scope.Category, true) => new(ids, RemoveCategories: [target.Value]),
            (Scope.Tag, false) => new(ids, AddTags: [target.Value]),
            (Scope.Tag, true) => new(ids, RemoveTags: [target.Value]),
            _ => throw new ArgumentException("请选择文件夹、分类或标签。")
        };
    }

    public static string Parent(string path)
    {
        var separator = path.LastIndexOf('/');
        return separator < 0 ? "" : path[..separator];
    }

    public async Task<string> Apply(LibrarySession session, string label)
    {
        if (Ids.Length == 0) return "所选素材已在目标文件夹中";
        var result = await session.Api.Post<BatchResult>("item/batch_update", this, session.Token);
        return result.Summary(label);
    }
}

internal record CommonMetadata(string[] CommonTags, string[] CommonCategories);
internal record CacheResult(int Dispatched, int Removed);
internal record DuplicatePage(DuplicateGroup[] Groups, int Total);
internal record DuplicateGroup(string Id, DuplicateEntry[] Entries);
internal record DuplicateEntry(Detail Item);
internal record SortOrder(string OrderBy, string Order);
internal record Dimension(string DimensionName, string Name);
internal record Ticket(string UnlockToken);
internal record Dimensions(int? Min = null, int? Max = null, int? MinWidth = null, int? MaxWidth = null,
    int? MinHeight = null, int? MaxHeight = null);
