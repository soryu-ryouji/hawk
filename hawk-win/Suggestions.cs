using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using Hawk.Win.Core;

namespace Hawk.Win;

internal record Suggestion(string Label, Action Choose);

// 弹层不抢输入焦点，避免打断输入法或提前提交检查器草稿。
internal sealed class Suggestions
{
    private readonly ListBox list = new() { MaxHeight = 250, MinWidth = 220, MaxWidth = 390, Focusable = false, DisplayMemberPath = nameof(Suggestion.Label) };
    private readonly Popup popup;

    public Suggestions(TextBox input, Func<string, IEnumerable<Suggestion>> matches)
    {
        list.SetResourceReference(Control.BackgroundProperty, "Panel");
        list.SetResourceReference(Control.ForegroundProperty, "Text");
        list.SetResourceReference(Control.BorderBrushProperty, "Line");
        popup = new() { PlacementTarget = input, Placement = PlacementMode.Bottom, Child = list, Focusable = false };
        void Update()
        {
            if (!input.IsKeyboardFocused) return;
            list.ItemsSource = matches(input.Text.Trim()).Take(12).ToArray();
            popup.IsOpen = list.HasItems;
        }
        input.TextChanged += (_, _) => Update();
        input.GotKeyboardFocus += (_, _) => Update();
        input.LostKeyboardFocus += (_, _) => popup.IsOpen = false;
        input.Unloaded += (_, _) => popup.IsOpen = false;
        list.PreviewMouseLeftButtonDown += (_, e) =>
        {
            if (e.OriginalSource is not FrameworkElement { DataContext: Suggestion option }) return;
            e.Handled = true;
            popup.IsOpen = false;
            option.Choose();
        };
    }

    public bool Handle(KeyEventArgs e)
    {
        if (!popup.IsOpen) return false;
        if (e.Key is Key.Down or Key.Up)
        {
            list.SelectedIndex = e.Key == Key.Down ? (list.SelectedIndex + 1) % list.Items.Count : list.SelectedIndex <= 0 ? list.Items.Count - 1 : list.SelectedIndex - 1;
            list.ScrollIntoView(list.SelectedItem);
        }
        else if (e.Key == Key.Enter && list.SelectedItem is Suggestion option)
        {
            popup.IsOpen = false;
            option.Choose();
        }
        else { if (e.Key == Key.Escape) popup.IsOpen = false; return false; }
        return e.Handled = true;
    }
}

public partial class LibraryView
{
    private readonly Suggestions searchHints;
    private IEnumerable<Suggestion> SearchSuggestions(string term)
    {
        if (term.Length == 0) yield break;
        if (!view.Trash)
            foreach (var (plugin, cmd) in plugins.Commands.Where(p => p.Command.Scope == "search"))
                yield return new($"{plugin.Name} · {cmd.Title}", () => RunCommand(plugin, cmd, [], term));
        foreach (var entry in entries)
        {
            if (entry.Target is not { Kind: not null } target || !entry.Hint.Contains(term, StringComparison.OrdinalIgnoreCase)) continue;
            string kind = target.Scope == Scope.Tag ? "标签" : target.Scope == Scope.Category ? "分类" : "文件夹";
            yield return new($"{kind} · {target.DisplayName}", () =>
            {
                if (!ConfirmDiscard()) return;
                GridView.Focus();
                Search.Clear();
                browser.Go(target);
                browser.Step(0);
                Reload(false);
            });
        }
    }

    private void CustomSize()
    {
        if (!ConfirmDiscard()) return;
        var prior = browser.Size;
        int?[] values = [prior?.Min, prior?.Max, prior?.MinWidth, prior?.MaxWidth, prior?.MinHeight, prior?.MaxHeight];
        var boxes = values.Select(n => new TextBox { Text = n?.ToString() ?? "", Width = 108, Height = 30 }).ToArray();
        var dialog = new DialogHost("自定义尺寸", "像素 · 留空表示不限", "应用", _ =>
        {
            browser.Size = values.All(n => n == null) ? null : new(values[0], values[1], values[2], values[3], values[4], values[5]);
            Reload(false);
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
