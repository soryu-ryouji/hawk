namespace Hawk.Win.Core;

internal record Section(Scope Scope, string Label, string Icon);
internal record ItemCount(int Total);
internal record Catalog(LibraryInfo Library, Folder Root, Taxon[] Categories, Taxon[] Tags,
    Hidden Hidden, Dictionary<Scope, int> Counts);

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
    public int? Star { get; set; }
    public string? Color { get; set; }
    public int? MinSide { get; set; }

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
        ClearFilters();
    }

    public void ClearFilters()
    {
        Star = null;
        Color = null;
        MinSide = null;
    }

    public void Cancel() => loading?.Cancel();

    // 切分区和改搜索条件只重查骨架。元数据变更、初次加载、手动刷新才读侧栏。
    public async Task<Skeleton?> Load(bool refresh)
    {
        Cancel();
        using var request = CancellationTokenSource.CreateLinkedTokenSource(session.Token);
        loading = request;
        var token = request.Token;
        var query = new Query(Current, Search, OrderBy, Ascending, Star, Color, MinSide);
        try
        {
            var catalog = refresh || Catalog == null ? await ReadCatalog(token) : Catalog;
            var data = await session.Api.Post<Skeleton>("item/skeleton", query.Body(catalog.Hidden), token);
            token.ThrowIfCancellationRequested();
            Catalog = catalog;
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
            var query = new Query(new View(entry.Scope, entry.Label), "", "name", true, null, null);
            var page = await api.Post<ItemCount>("item/list", query.Body(hidden, 1), token);
            return (entry.Scope, page.Total);
        }
        var info = api.Get<LibraryInfo>("library/info", token);
        var tree = api.Get<Folder>("folder/list", token);
        var categories = api.Get<Taxon[]>("category/list", token);
        var tags = api.Get<Taxon[]>("tag/list", token);
        var counts = Task.WhenAll(SmartViews.Select(Count));
        await Task.WhenAll(info, tree, categories, tags, counts);
        return new Catalog(await info, await tree, await categories, await tags, hidden,
            (await counts).ToDictionary(c => c.Scope, c => c.Count));
    }
}
