namespace Hawk.Win.Core;

// 保留选择使用 (id, path)，排序后重新映射索引；游标和 Shift 起点相互独立。
internal sealed class Selection
{
    private readonly HashSet<int> indices = [];
    public int Anchor { get; private set; } = -1;
    public int Cursor { get; private set; } = -1;
    public Asset[] Items { get; private set; } = [];
    public IReadOnlySet<int> Indices => indices;
    public Asset[] Selected => indices.Order().Select(i => Items[i]).ToArray();

    public void Reset(Asset[] items, bool preserve)
    {
        var keep = preserve ? Selected.Select(i => i.Key).ToHashSet() : [];
        Items = items;
        indices.Clear();
        if (keep.Count != 0)
            for (var i = 0; i < items.Length; i++)
                if (keep.Contains(items[i].Key)) indices.Add(i);
        Cursor = Anchor = indices.FirstOrDefault(-1);
    }

    public void Replace(IEnumerable<int> selected)
    {
        indices.Clear();
        indices.UnionWith(selected);
        Anchor = indices.FirstOrDefault(-1);
        Cursor = indices.LastOrDefault(-1);
    }

    public void Select(int index, bool toggle = false, bool extend = false)
    {
        if (!toggle) indices.Clear();
        if (index >= 0 && extend && Anchor >= 0)
        {
            for (var i = Math.Min(Anchor, index); i <= Math.Max(Anchor, index); i++) indices.Add(i);
        }
        else
        {
            Anchor = index;
            if (index >= 0 && !indices.Add(index)) indices.Remove(index);
        }
        Cursor = index;
    }
}
