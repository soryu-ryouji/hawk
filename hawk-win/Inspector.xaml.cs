using System.Diagnostics;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using Hawk.Win.Core;

namespace Hawk.Win;

public partial class Inspector : UserControl
{
    private record Destination(string Path, string Label);
    private LibrarySession session = null!;
    private Asset[] items = [];
    private Detail? detail;
    private CancellationTokenSource? loading;
    private int? stars, originalStars;
    internal Catalog? Catalog { get; set; }
    internal event Action<View>? RemoveCommon;
    internal event Action<Asset>? RemoveLocation;
    internal event Action<Location>? Saved;
    internal event Action? MoveSelected;
    internal event Action<Asset>? EditRequested;
    private string folder = "";
    internal event Action? SaveRequested;
    internal event Action? TrashRequested;
    internal event Action? PreviewRequested;
    internal event Action<string>? FilterColor;

    public Inspector()
    {
        InitializeComponent();
        Notes.TextChanged += (_, _) => NoteHint.Visibility = Notes.Text.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        Website.TextChanged += (_, _) => UrlHint.Visibility = Website.Text.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        Tags.LostKeyboardFocus += (_, _) => ShowChips(Tags, TagChips);
        Categories.LostKeyboardFocus += (_, _) => ShowChips(Categories, CategoryChips);
        BatchMove.Click += (_, _) => MoveSelected?.Invoke();
        Rotate.Click += (_, _) => EditRequested?.Invoke(items[0]);
        Complete(Tags, () => Catalog?.Tags ?? []);
        Complete(Categories, () => Catalog?.Categories ?? []);
        foreach (var box in new[] { FileName, Notes, Website, Tags, Categories })
        {
            var before = "";
            box.GotKeyboardFocus += (_, _) => before = box.Text;
            box.PreviewKeyDown += (_, args) =>
            {
                if (args.Key != System.Windows.Input.Key.Escape) return;
                box.Text = before;
                Save.Focus();
                args.Handled = true;
            };
        }
        Tags.KeyDown += CommitNames;
        Categories.KeyDown += CommitNames;
        for (var i = 1; i <= 5; i++)
        {
            var button = new Button
            {
                Content = "★",
                FontSize = 16,
                ToolTip = $"{i} 星，再次点击清除",
                Background = Brushes.Transparent,
                BorderThickness = new Thickness(0),
                Padding = new Thickness(5, 0, 5, 0)
            };
            var value = i;
            button.Click += (_, _) => SetStars(value == stars ? 0 : value);
            Rating.Children.Add(button);
        }
    }

    private static void Complete(TextBox box, Func<Taxon[]> options)
    {
        var hints = new Suggestions(box, text =>
        {
            var parts = text.Split([',', '，'], StringSplitOptions.TrimEntries);
            var existing = parts.SkipLast(1).ToHashSet();
            return options().Where(t => !existing.Contains(t.Name) && t.Name.Contains(parts[^1], StringComparison.OrdinalIgnoreCase))
                .Select(t => new Suggestion(t.Name, () =>
                {
                    box.Text = string.Join(", ", existing.Append(t.Name));
                    box.CaretIndex = box.Text.Length;
                    SaveFocus(box);
                }));
        });
        box.PreviewKeyDown += (_, e) => hints.Handle(e);
        static void SaveFocus(TextBox field) => field.MoveFocus(new System.Windows.Input.TraversalRequest(System.Windows.Input.FocusNavigationDirection.Next));
    }

    private void CommitNames(object sender, System.Windows.Input.KeyEventArgs e)
    {
        if (e.Key != System.Windows.Input.Key.Enter) return;
        e.Handled = true;
        Save.Focus();
    }

    private void ShowChips(TextBox field, WrapPanel chips)
    {
        field.Visibility = Visibility.Collapsed;
        chips.Visibility = Visibility.Visible;
        chips.Children.Clear();
        var names = field.Text.Split([',', '，'], StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        foreach (var name in names.Distinct())
        {
            var chip = new Button { Style = (Style)FindResource("Chip"), Content = name + "  ×", Margin = new Thickness(0, 0, 4, 3), Padding = new Thickness(7, 2, 7, 2) };
            chip.Click += (_, _) =>
            {
                field.Text = string.Join(", ", names.Where(n => n != name));
                ShowChips(field, chips);
            };
            chips.Children.Add(chip);
        }
        var add = new Button { Content = "＋", ToolTip = "编辑，多个名称用逗号分隔", Padding = new Thickness(7, 1, 7, 1) };
        add.Click += (_, _) =>
        {
            chips.Visibility = Visibility.Collapsed;
            field.Visibility = Visibility.Visible;
            field.Focus();
            field.CaretIndex = field.Text.Length;
        };
        chips.Children.Add(add);
    }

    private void SetStars(int? value)
    {
        stars = value;
        for (int i = 0; i < 5; i++)
            ((Button)Rating.Children[i]).Foreground = i < value ? Brushes.Gold : Brushes.Gray;
    }

    internal async void Inspect(LibrarySession current, Asset[] selection, bool trash, IEnumerable<string> folders, string scope, int total, long size)
    {
        loading?.Cancel();
        session = current;
        items = selection;
        detail = null;
        Photo.Source = null;
        Palette.Children.Clear();
        Locations.Children.Clear();
        Common.Children.Clear();
        Overview.Visibility = selection.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        ScopeTitle.Text = scope;
        Totals.Text = $"{total:N0}\n{Asset.FormatSize(size)}";
        Prompt.Visibility = Visibility.Visible;
        ContentPanel.Visibility = Visibility.Collapsed;
        Prompt.Text = items.Length == 0 ? "" : "正在读取详情…";
        if (items.Length == 0) return;
        using var request = CancellationTokenSource.CreateLinkedTokenSource(session.Token);
        loading = request;
        try
        {
            Scroll.ScrollToHome();
            var single = items.Length == 1;
            var asset = items[0];
            var editable = current.CanEdit && !trash;
            Save.Visibility = editable ? Visibility.Visible : Visibility.Collapsed;
            Remove.Visibility = current.CanEdit ? Visibility.Visible : Visibility.Collapsed;
            Remove.Content = trash ? "还原" : "移入回收站";
            Fields.IsEnabled = editable;
            Rotate.Visibility = editable && single && asset.IsImage && Images.Editable(asset.Path) ? Visibility.Visible : Visibility.Collapsed;
            BatchMove.Visibility = editable && !single ? Visibility.Visible : Visibility.Collapsed;
            Fields.Visibility = single || editable ? Visibility.Visible : Visibility.Collapsed;
            Single.Visibility = Move.Visibility = PreviewButton.Visibility = single ? Visibility.Visible : Visibility.Collapsed;
            Reveal.Visibility = single && session.Local ? Visibility.Visible : Visibility.Collapsed;
            PathLabel.Visibility = single ? Visibility.Visible : Visibility.Collapsed;
            Title.Visibility = single ? Visibility.Collapsed : Visibility.Visible;
            Title.Text = single ? asset.FileName : $"已选择 {items.Length:N0} 项";
            PreviewButton.ToolTip = asset.IsVideo ? "播放视频 (空格)" : "查看原图 (空格)";
            RelativePath.Text = single ? asset.Path : "";
            TagLabel.Text = single ? "标签" : "追加标签";
            CategoryLabel.Text = single ? "分类" : "追加分类";
            if (single)
            {
                var data = await current.Api.DetailAsync(asset.Key, request.Token, trash);
                request.Token.ThrowIfCancellationRequested();
                detail = data;
                var modified = DateTimeOffset.FromUnixTimeMilliseconds(data.ModificationTime).LocalDateTime;
                Ext.Text = data.Ext.ToUpperInvariant();
                var labels = new List<string>();
                var facts = new List<string>();
                if (asset.IsVideo)
                {
                    labels.Add("类型");
                    facts.Add("视频");
                    labels.Add("时长");
                    facts.Add(data.Media?.DurationMs is > 0 ? Asset.FormatDuration(data.Media.DurationMs.Value) : "未知");
                    if (!string.IsNullOrWhiteSpace(data.Media?.VideoCodec))
                    {
                        labels.Add("视频编码");
                        facts.Add(data.Media.VideoCodec);
                    }
                    if (!string.IsNullOrWhiteSpace(data.Media?.AudioCodec))
                    {
                        labels.Add("音频编码");
                        facts.Add(data.Media.AudioCodec);
                    }
                }
                labels.AddRange(["尺寸", "文件大小", "格式", "修改时间", "ID"]);
                facts.AddRange([asset.Dimensions, Asset.FormatSize(asset.Size), Ext.Text, $"{modified:g}", $"{asset.Id[..Math.Min(12, asset.Id.Length)]}…"]);
                FactLabels.Text = string.Join('\n', labels);
                Facts.Text = string.Join('\n', facts);
                folder = MetadataEdit.From(data).Folder;
                var choices = folders.Prepend(folder).Prepend("").Distinct().Order()
                    .Select(p => new Destination(p, p.Length > 0 ? p : "根目录")).ToArray();
                Folders.ItemsSource = choices;
                Folders.SelectedItem = choices.First(d => d.Path == folder);
                FileName.Text = data.Name;
                Notes.Text = data.Annotation;
                Website.Text = data.Url;
                if (editable && data.Paths is { Length: > 1 })
                {
                    RelativePath.Text = "";
                    foreach (var path in data.Paths)
                    {
                        var location = new Button { Content = path + "  ×", ToolTip = "将此位置移入回收站：" + path, Margin = new Thickness(0, 3, 0, 0) };
                        location.Click += (_, _) => RemoveLocation?.Invoke(asset with { Path = path });
                        Locations.Children.Add(location);
                    }
                }
                foreach (var swatch in data.Palette.Take(12))
                {
                    var color = swatch.Color;
                    if (color.Length != 7 || color[0] != '#' || !color.Skip(1).All(Uri.IsHexDigit)) continue;
                    var button = new Button
                    {
                        Width = 19,
                        Height = 19,
                        MinHeight = 0,
                        MinWidth = 0,
                        Padding = new Thickness(0),
                        Margin = new Thickness(0, 0, 4, 3),
                        ToolTip = $"搜索 {color} · {swatch.Percentage}%",
                        Background = new SolidColorBrush((Color)ColorConverter.ConvertFromString(color))
                    };
                    button.Click += (_, _) => FilterColor?.Invoke(color);
                    Palette.Children.Add(button);
                }
            }
            else
            {
                FactLabels.Text = "占用空间";
                Facts.Text = Asset.FormatSize(items.Sum(i => i.Size));
                if (editable)
                {
                    var common = await session.Api.Post<CommonMetadata>("item/aggregate", new { ids = BatchChange.Unique(items) }, request.Token);
                    request.Token.ThrowIfCancellationRequested();
                    foreach (var target in common.CommonTags.Select(n => new View(Scope.Tag, n, n)).Concat(common.CommonCategories.Select(n => new View(Scope.Category, n, n))))
                    {
                        var button = new Button { Content = (target.Scope == Scope.Tag ? "标签 · " : "分类 · ") + target.Name + "  ×", Style = (Style)FindResource("Chip"), ToolTip = "从所有选中素材移除" };
                        button.Click += (_, _) => RemoveCommon?.Invoke(target);
                        Common.Children.Add(button);
                    }
                }
            }
            originalStars = items.All(i => i.Star == asset.Star) ? asset.Star : null;
            SetStars(detail?.Star ?? originalStars);
            Tags.Text = string.Join(", ", detail?.Tags ?? []);
            Categories.Text = string.Join(", ", detail?.Categories ?? []);
            ShowChips(Tags, TagChips);
            ShowChips(Categories, CategoryChips);
            Prompt.Visibility = Visibility.Collapsed;
            ContentPanel.Visibility = Visibility.Visible;
            if (single && asset.CanThumbnail)
            {
                var image = await current.Images.Load(ImageKey.Thumbnail(asset.Id), request.Token);
                if (!request.IsCancellationRequested) Photo.Source = image;
            }
        }
        catch (Exception ex)
        {
            if (!request.IsCancellationRequested) Prompt.Text = ex.Message;
        }
        finally { if (loading == request) loading = null; }
    }

    private MetadataEdit Draft => new(FileName.Text, Notes.Text, Website.Text, Tags.Text, Categories.Text, stars,
        (Folders.SelectedItem as Destination)?.Path ?? "");

    internal bool HasChanges => ContentPanel.Visibility == Visibility.Visible && Save.Visibility == Visibility.Visible &&
        (detail != null ? Draft != MetadataEdit.From(detail) : Tags.Text.Length > 0 || Categories.Text.Length > 0 || stars != originalStars);

    internal async Task<string> SaveChanges()
    {
        if (detail is { } data)
        {
            var next = await session.Api.Post<Detail>("item/update", Draft.Patch(data), session.Token);
            Saved?.Invoke(new(next.Id, next.Path));
            return "已保存更改";
        }
        var result = await session.Api.Post<BatchResult>("item/batch_update", (Draft with { Star = stars == originalStars ? null : stars }).Batch(items), session.Token);
        return result.Summary("批量编辑");
    }

    private void RevealClick(object sender, RoutedEventArgs e) => RevealItem();

    internal void RevealItem()
    {
        if (session.Root == null || items.Length != 1) return;
        var file = Path.GetFullPath(items[0].Path, session.Root);
        if (File.Exists(file))
            Process.Start(new ProcessStartInfo("explorer.exe", $"/select,\"{file}\""));
    }

    private void SaveClick(object sender, RoutedEventArgs e) => SaveRequested?.Invoke();
    private void TrashClick(object sender, RoutedEventArgs e) => TrashRequested?.Invoke();
    private void OpenPreview(object sender, RoutedEventArgs e) => PreviewRequested?.Invoke();
}
