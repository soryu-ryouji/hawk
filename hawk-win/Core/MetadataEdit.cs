namespace Hawk.Win.Core;

// 单选只写变更字段。批量修改使用追加语义，避免覆盖已有的标签和分类。
internal record MetadataEdit(string Name, string Annotation, string Url, string Tags, string Categories, int? Star, string Folder)
{
    public static MetadataEdit From(Detail data) => new(data.Name, data.Annotation ?? "", data.Url ?? "",
        string.Join(", ", data.Tags), string.Join(", ", data.Categories), data.Star,
        data.Path.Contains('/') ? data.Path[..data.Path.LastIndexOf('/')] : "");

    private static string[] Names(string value) => value.Split([',', '，'], StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries)
        .Distinct().ToArray();

    public object Patch(Detail data)
    {
        if (string.IsNullOrWhiteSpace(Name)) throw new ArgumentException("名称不能为空。");
        var original = From(data);
        return new
        {
            data.Id,
            data.Path,
            name = Name != original.Name ? Name.Trim() : null,
            annotation = Annotation != original.Annotation ? Annotation : null,
            url = Url != original.Url ? Url : null,
            tags = Tags != original.Tags ? Names(Tags) : null,
            categories = Categories != original.Categories ? Names(Categories) : null,
            star = Star != original.Star ? Star : null,
            folder_path = Folder != original.Folder ? Folder : null
        };
    }

    public object Batch(Asset[] items)
    {
        var tags = Names(Tags);
        var categories = Names(Categories);
        return new
        {
            ids = items.Select(i => i.Id).Distinct(),
            add_tags = tags.Length > 0 ? tags : null,
            add_categories = categories.Length > 0 ? categories : null,
            Star
        };
    }
}
