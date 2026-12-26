using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Media;
using Hawk.Win.Core;

namespace Hawk.Win;

public partial class LibraryView
{
    // 没有按评分或格式过滤时，当前骨架已含完整候选，打开菜单才统计。
    private FilterCounts? filterCounts;
    private FilterCounts Counts => filterCounts ??= FilterCounts.From(GridView.Items);

    private void ToggleFilters(object sender, RoutedEventArgs e) => settings.FilterBarVisible = !settings.FilterBarVisible;

    private void UpdateFilterBar()
    {
        if (!settings.FilterBarVisible && toolbarMenu?.PlacementTarget is Button owner && Filters.IsAncestorOf(owner))
            toolbarMenu.IsOpen = false;
        Filters.Visibility = settings.FilterBarVisible ? Visibility.Visible : Visibility.Collapsed;
        FilterToggle.SetResourceReference(ForegroundProperty, settings.FilterBarVisible ? "Accent" : "Muted");
        FilterToggle.ToolTip = settings.FilterBarVisible ? "收起筛选 (Ctrl+Shift+F)" : "展开筛选 (Ctrl+Shift+F)";
    }

    internal void RenderFilters(ItemFilters filters)
    {
        var count = filters.Count;
        FilterBadge.Visibility = count > 0 ? Visibility.Visible : Visibility.Collapsed;
        PinFiltersButton.Visibility = ResetFilterButton.Visibility = count > 0 || browser.FiltersPinned ? Visibility.Visible : Visibility.Collapsed;
        PinFiltersButton.SetResourceReference(ForegroundProperty, browser.FiltersPinned ? "Accent" : "Muted");
        PinFiltersButton.ToolTip = browser.FiltersPinned ? "取消固定筛选" : "切换位置时保留筛选";
        FilterCount.Text = count.ToString();
        AutomationProperties.SetName(FilterToggle, count == 0 ? "筛选" : $"筛选，已启用 {count} 项");
        RatingFilter.Content = filters.Star switch { null => "评分  ▾", 0 => "未评分  ▾", var n => $"{n} 星  ▾" };
        FormatFilter.Content = (filters.Ext?.ToUpperInvariant() ?? "格式") + "  ▾";
        SizeFilter.Content = filters.Size switch
        {
            null => "尺寸  ▾",
            Dimensions(int side, null, null, null, null, null) => $"短边 ≥ {side}  ▾",
            _ => "自定义尺寸  ▾",
        };
        RatingFilter.SetResourceReference(ForegroundProperty, filters.Star.HasValue ? "Accent" : "Muted");
        FormatFilter.SetResourceReference(ForegroundProperty, filters.Ext != null ? "Accent" : "Muted");
        SizeFilter.SetResourceReference(ForegroundProperty, filters.Size != null ? "Accent" : "Muted");
        ClearRatingButton.Visibility = filters.Star.HasValue ? Visibility.Visible : Visibility.Collapsed;
        ClearFormatButton.Visibility = filters.Ext != null ? Visibility.Visible : Visibility.Collapsed;
        ClearSizeButton.Visibility = filters.Size != null ? Visibility.Visible : Visibility.Collapsed;
        ColorFilter.Visibility = filters.Color != null ? Visibility.Visible : Visibility.Collapsed;
        ColorFilter.ToolTip = $"清除颜色筛选 {filters.Color}";
        ColorValue.Text = filters.Color;
        ColorDot.Fill = filters.Color is string color ? new SolidColorBrush((Color)ColorConverter.ConvertFromString(color)) : null;
    }

    private void ApplyFilters(ItemFilters next, bool? pinned = null)
    {
        var changed = browser.Filters != next;
        if (changed && !ConfirmDiscard()) return;
        if (pinned.HasValue) browser.FiltersPinned = pinned.Value;
        if (!changed)
        {
            if (pinned.HasValue) RenderFilters(next);
            return;
        }
        browser.Filters = next;
        Reload(false);
    }

    private void PinFilters(object sender, RoutedEventArgs e) => ApplyFilters(browser.Filters, !browser.FiltersPinned);
    private void ResetFilters(object sender, RoutedEventArgs e) => ApplyFilters(new(), false);
    private void ClearRating(object sender, RoutedEventArgs e) => ApplyFilters(browser.Filters with { Star = null });
    private void ClearFormat(object sender, RoutedEventArgs e) => ApplyFilters(browser.Filters with { Ext = null });
    private void ClearSize(object sender, RoutedEventArgs e) => ApplyFilters(browser.Filters with { Size = null });
    private void ClearColor(object sender, RoutedEventArgs e) => ApplyFilters(browser.Filters with { Color = null });

    private void SelectRating(object sender, RoutedEventArgs e)
    {
        var options = new List<MenuItem>();
        foreach (int? value in new int?[] { null, 5, 4, 3, 2, 1, 0 })
        {
            var entry = new MenuItem { Header = value == null ? "全部评分" : value == 0 ? "未评分" : $"{value} 星", IsChecked = browser.Filters.Star == value };
            if (value is int star) entry.InputGestureText = Counts.Stars[star].ToString("N0");
            entry.Click += (_, _) => ApplyFilters(browser.Filters with { Star = value });
            options.Add(entry);
        }
        ShowMenu(RatingFilter, options);
    }

    private void SelectFormat(object sender, RoutedEventArgs e)
    {
        var all = new MenuItem { Header = "全部格式", IsChecked = browser.Filters.Ext == null };
        all.Click += ClearFormat;
        var options = new List<MenuItem> { all };
        foreach (var (ext, count) in Counts.Extensions.OrderByDescending(pair => pair.Value).ThenBy(pair => pair.Key))
        {
            var entry = new MenuItem { Header = ext.ToUpperInvariant(), InputGestureText = count.ToString("N0"), IsChecked = ext == browser.Filters.Ext };
            entry.Click += (_, _) => ApplyFilters(browser.Filters with { Ext = ext });
            options.Add(entry);
        }
        ShowMenu(FormatFilter, options);
    }

    private void SelectSize(object sender, RoutedEventArgs e)
    {
        ShowMenu(SizeFilter, new int?[] { null, 480, 720, 1080, 1440, 2160, 4320 }.Select(side =>
        {
            Dimensions? size = side == null ? null : new(side);
            var entry = new MenuItem { Header = side == null ? "所有尺寸" : $"短边 ≥ {side} px", IsChecked = browser.Filters.Size == size };
            entry.Click += (_, _) => ApplyFilters(browser.Filters with { Size = size });
            return entry;
        }).Append(Command("自定义短边、宽高范围…", CustomSize)));
    }

    private void CustomSize()
    {
        var prior = browser.Filters.Size;
        int?[] values = [prior?.Min, prior?.Max, prior?.MinWidth, prior?.MaxWidth, prior?.MinHeight, prior?.MaxHeight];
        var boxes = values.Select(n => new TextBox { Text = n?.ToString() ?? "", Width = 108, Height = 30 }).ToArray();
        var dialog = new DialogHost("自定义尺寸", "像素 · 留空表示不限", "应用", _ =>
        {
            Dimensions? size = values.All(n => n == null) ? null : new(values[0], values[1], values[2], values[3], values[4], values[5]);
            ApplyFilters(browser.Filters with { Size = size });
        });
        foreach (var (i, name) in new[] { "短边", "宽度", "高度" }.Index())
        {
            var row = new StackPanel { Orientation = Orientation.Horizontal, Margin = new Thickness(0, 6, 0, 0) };
            row.Children.Add(new TextBlock { Text = name, Width = 65, VerticalAlignment = VerticalAlignment.Center });
            row.Children.Add(boxes[i * 2]);
            row.Children.Add(new TextBlock { Text = "  至  ", VerticalAlignment = VerticalAlignment.Center });
            row.Children.Add(boxes[i * 2 + 1]);
            dialog.Extra.Children.Add(row);
        }
        foreach (var box in boxes) box.TextChanged += (_, _) =>
        {
            for (int i = 0; i < boxes.Length; i++) values[i] = string.IsNullOrWhiteSpace(boxes[i].Text) ? null : int.TryParse(boxes[i].Text, out int n) ? n : -1;
            dialog.AcceptButton.IsEnabled = values.All(n => n is null or > 0) && new[] { 0, 2, 4 }.All(i => !(values[i] > values[i + 1]));
        };
        dialog.FocusOn(boxes[0]);
        OpenDialog(dialog);
    }
}
