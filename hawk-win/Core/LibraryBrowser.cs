namespace Hawk.Win.Core;

internal record Section(Scope Scope, string Label, string Icon);
internal record ItemCount(int Total);
internal record Catalog(LibraryInfo Library, Folder Root, Taxon[] Categories, Taxon[] Tags,
    Hidden Hidden, Dictionary<Scope, int> Counts, Hidden Locks, Dictionary<string, SortOrder> Sorts);

// 每个素材库一个浏览状态。翻历史只切换视图，筛选和排序不产生历史记录。
internal sealed class LibraryBrowser(LibrarySession session)
{
    public static readonly Section[] SmartViews =
    [
        new(Scope.All, "全部素材", "all"), new(Scope.Root, "根目录素材", "home"),
        new(Scope.Uncategorized, "未分类素材", "inbox"), new(Scope.Untagged, "未标签素材", "tagOff"),
        new(Scope.Trash, "回收站", "trash")
    ];

    private readonly List<View> history = [new(Scope.All, "全部素材")];
    private int index;
    private CancellationTokenSource? loading;
    public bool Loading => loading != null;
    public Catalog? Catalog { get; private set; }
    public View Current => history[index];
    public bool CanBack => index > 0;
    public bool CanForward => index < history.Count - 1;
    public string Search { get; set; } = "";
    public string OrderBy { get; set; } = "modification_time";
    public bool Ascending { get; set; }
    public ItemFilters Filters { get; set; } = new();
    public bool FiltersPinned { get; set; }
    public string[]? Ranked { get; set; }
    public Dimension? Locked { get; private set; }
    public SortOrder DefaultSort { get; set; } = new("modification_time", "desc");

    public static SortOrder ResolveSort(View view, Dictionary<string, SortOrder> sorts, SortOrder fallback)
    {
        if (view.SortKey == null) return fallback;
        while (true)
        {
            if (sorts.TryGetValue(view.SortKey!, out var value)) return value;
            if (view.Scope != Scope.Folder || view.Value == "") return fallback;
            view = view with { Value = BatchChange.Parent(view.Value) };
        }
    }

    public void Rename(View target, string? replacement)
    {
        for (int i = 0; i < history.Count; i++)
        {
            var old = history[i];
            if (old != target && !(old.Scope == Scope.Folder && target.Scope == Scope.Folder &&
                old.Value.StartsWith(target.Value + '/', StringComparison.Ordinal))) continue;
            var path = replacement + old.Value[target.Value.Length..];
            history[i] = replacement == null ? new(Scope.All, "全部素材") :
                new(old.Scope, old.Scope == Scope.Folder ? Path.GetFileName(path) : path, path);
        }
    }

    public void Go(View target)
    {
        if (target == Current) return;
        history.RemoveRange(index + 1, history.Count - index - 1);
        history.Add(target);
        Step(1);
    }

    public void Step(int delta)
    {
        index = Math.Clamp(index + delta, 0, history.Count - 1);
        Search = "";
        Ranked = null;
        if (!FiltersPinned) Filters = new();
    }

    public void Cancel() => loading?.Cancel();

    public void HideLockedPaths()
    {
        if (Catalog == null) return;
        for (var i = 0; i < history.Count; i++)
            history[i] = Catalog.Locks.VisibleFolder(history[i]);
    }

    // 切分区和改搜索条件只重查骨架。元数据变更、初次加载、手动刷新才读侧栏。
    public async Task<Skeleton?> Load(bool refresh)
    {
        Cancel();
        using var request = CancellationTokenSource.CreateLinkedTokenSource(session.Token);
        loading = request;
        var token = request.Token;
        var view = Current;
        try
        {
            var catalog = refresh || Catalog == null ? await ReadCatalog(token) : Catalog;
            token.ThrowIfCancellationRequested();
            var order = ResolveSort(view, catalog.Sorts, DefaultSort);
            OrderBy = order.OrderBy;
            Ascending = order.Order == "asc";
            var query = new Query(view, Search, OrderBy, Ascending, Filters, Ranked);
            Skeleton data;
            Dimension? locked = null;
            try
            {
                var counts = Filters.Star.HasValue || Filters.Ext != null;
                data = Ranked is { Length: 0 } ? new([], 0) : await session.Api.Post<Skeleton>("item/skeleton",
                    query.Body(catalog.Hidden, includeFilterCounts: counts), token);
            }
            catch (HawkApi.LockedException) when (view.Kind != null)
            {
                catalog = catalog with { Locks = await session.Api.Get<Hidden>("lock/list", token) };
                locked = catalog.Locks.Covering(view);
                if (locked == null) throw;
                session.Api.Relock(locked);
                data = new([], 0);
            }
            token.ThrowIfCancellationRequested();
            Locked = locked;
            Catalog = catalog;
            if (locked != null) HideLockedPaths();
            return data;
        }
        catch (Exception) when (token.IsCancellationRequested) { return null; }
        finally { if (loading == request) loading = null; }
    }

    private async Task<Catalog> ReadCatalog(CancellationToken token)
    {
        var api = session.Api;
        var hidden = await api.Get<Hidden>("global_filter/list", token);
        async Task<(Scope Scope, int Count)> Count(Section entry)
        {
            var query = new Query(new View(entry.Scope, entry.Label), "", "name", true, new());
            var page = await api.Post<ItemCount>("item/list", query.Body(hidden, 1), token);
            return (entry.Scope, page.Total);
        }
        var info = api.Get<LibraryInfo>("library/info", token);
        var tree = api.Get<Folder>("folder/list", token);
        var categories = api.Get<Taxon[]>("category/list", token);
        var tags = api.Get<Taxon[]>("tag/list", token);
        var counts = Task.WhenAll(SmartViews.Select(Count));
        var locks = api.Get<Hidden>("lock/list", token);
        var sorts = api.Get<Dictionary<string, SortOrder>>("view/preferences", token);
        await Task.WhenAll(info, tree, categories, tags, counts, locks, sorts);
        return new Catalog(await info, await tree, await categories, await tags, hidden,
            (await counts).ToDictionary(c => c.Scope, c => c.Count), await locks, await sorts);
    }
}
