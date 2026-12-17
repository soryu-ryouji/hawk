using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using Hawk.Win.Core;

namespace Hawk.Win;

public partial class LibraryView
{
    private record NavRow(string Label, Geometry Icon, View? Target, int? Count = null, int Depth = 0,
        Scope? Section = null, bool Writable = false)
    {
        public bool IsSection => Section != null;
        public Visibility AddVisible => Writable ? Visibility.Visible : Visibility.Collapsed;
        public string CreateLabel => "新建" + Label;
        public Thickness Indent => new(Math.Min(Depth, 6) * 12, 0, 0, 0);
        public string Hint => string.IsNullOrEmpty(Target?.Value) ? Label : Target.Value;
    }

    private void BuildNavigation(Catalog catalog)
    {
        Geometry Icon(string name) => (Geometry)FindResource(name);
        var next = LibraryBrowser.SmartViews.Select(s =>
            new NavRow(s.Label, Icon(s.Icon), new View(s.Scope, s.Label), catalog.Counts[s.Scope])).ToList();
        void AddSection(Scope scope, string label) => next.Add(new(label,
            Icon(collapsed.Contains(scope) && Filter.Text == "" ? "chevronRight" : "chevronDown"), null, Section: scope,
            Writable: scope == Scope.Folder ? session.CanImport : session.CanEdit));
        void AddFolder(Folder node, int depth)
        {
            next.Add(new(node.Name, Icon("folder"), new View(Scope.Folder, node.Name, node.Path), node.Count, depth));
            foreach (var child in node.Children) AddFolder(child, depth + 1);
        }
        AddSection(Scope.Folder, "文件夹");
        foreach (var folder in catalog.Root.Children) AddFolder(folder, 0);
        AddSection(Scope.Category, "分类");
        foreach (var entry in catalog.Categories) next.Add(new(entry.Name, Icon("category"), new View(Scope.Category, entry.Name, entry.Name), entry.Count));
        AddSection(Scope.Tag, "标签");
        foreach (var entry in catalog.Tags) next.Add(new(entry.Name, Icon("tag"), new View(Scope.Tag, entry.Name, entry.Name), entry.Count));
        if (!entries.SequenceEqual(next))
        {
            entries = next;
            folders = entries.Where(n => n.Target?.Scope == Scope.Folder).Select(n => n.Target!.Value).ToArray();
            DisplayNavigation();
        }
        else Navigation.SelectedItem = entries.Find(n => n.Target == view);
    }

    private void SectionClick(object sender, MouseButtonEventArgs e)
    {
        if (((FrameworkElement)sender).DataContext is not NavRow { Section: { } scope }) return;
        e.Handled = true;
        if (!collapsed.Add(scope)) collapsed.Remove(scope);
        settings.Collapsed = [.. collapsed];
        BuildNavigation(browser.Catalog!);
    }

    private void FilterNavigation(object sender, TextChangedEventArgs e)
    {
        FilterHint.Visibility = Filter.Text == "" ? Visibility.Visible : Visibility.Collapsed;
        DisplayNavigation();
    }

    private void DisplayNavigation()
    {
        var pattern = Filter.Text.Trim();
        var match = entries.Where(n => n.Target == null ||
            (pattern == "" ? !collapsed.Contains(n.Target.Scope) : n.Hint.Contains(pattern, StringComparison.OrdinalIgnoreCase))).ToList();
        Navigation.ItemsSource = match;
        Navigation.SelectedItem = match.Find(n => n.Target == view);
    }

    private void Navigate(object sender, SelectionChangedEventArgs e)
    {
        if (Navigation.SelectedItem is not NavRow { Target: { } target } || target == view) return;
        if (!ConfirmDiscard())
        {
            Navigation.SelectedItem = entries.Find(n => n.Target == view);
            return;
        }
        browser.Go(target);
        Search.Clear();
        Reload(false);
    }

    private void Step(int delta)
    {
        if (!ConfirmDiscard()) return;
        browser.Step(delta);
        Search.Clear();
        Reload(false);
    }

    private void GoBack(object sender, RoutedEventArgs e) => Step(-1);
    private void GoForward(object sender, RoutedEventArgs e) => Step(1);

    private void LayoutChanged(object sender, SizeChangedEventArgs e) => ArrangePanels();
    private void ArrangePanels()
    {
        var space = Math.Max(420, LayoutRoot.ActualWidth - 500);
        var right = panels && settings.Inspector;
        var leftWidth = panels ? Math.Clamp(settings.SidebarWidth, 180, Math.Min(480, space - (right ? 240 : 0))) : 0;
        LeftColumn.Width = new GridLength(leftWidth);
        RightColumn.Width = new GridLength(right ? Math.Clamp(settings.InspectorWidth, 240, Math.Min(560, space - leftWidth)) : 0);
        RightPanel.Visibility = RightGrip.Visibility = right ? Visibility.Visible : Visibility.Collapsed;
        LeftGrip.Visibility = RightToggle.Visibility = panels ? Visibility.Visible : Visibility.Collapsed;
        ShowPanels.Visibility = panels ? Visibility.Collapsed : Visibility.Visible;
        Remote.Visibility = !panels && !session.Local ? Visibility.Visible : Visibility.Collapsed;
        Bar.Margin = new Thickness(10, 0, right ? 10 : 130, 0);
    }

    private void ResizePanel(object sender, DragDeltaEventArgs e)
    {
        if (sender == LeftGrip)
            settings.SidebarWidth = Math.Clamp(LeftColumn.ActualWidth + e.HorizontalChange, 180, Math.Clamp(LeftColumn.ActualWidth + GridView.ActualWidth - 500, 180, 480));
        else settings.InspectorWidth = Math.Clamp(RightColumn.ActualWidth - e.HorizontalChange, 240, Math.Clamp(RightColumn.ActualWidth + GridView.ActualWidth - 500, 240, 560));
    }

    private void RestoreWidth(object sender, MouseButtonEventArgs e)
    {
        if (sender == LeftGrip) settings.SidebarWidth = 220;
        else settings.InspectorWidth = 280;
    }

    private void BarSizeChanged(object sender, SizeChangedEventArgs e)
    {
        var width = e.NewSize.Width;
        ZoomGroup.Visibility = width > 790 ? Visibility.Visible : Visibility.Collapsed;
        Summary.Visibility = width > 660 ? Visibility.Visible : Visibility.Collapsed;
        SearchBox.Width = width > 660 ? 196 : width > 550 ? 140 : 110;
    }

    private void TogglePanels(object sender, RoutedEventArgs e) => settings.PanelsVisible = !panels;
    private void ToggleInspector(object sender, RoutedEventArgs e) => settings.Inspector = !settings.Inspector;

    private void PreferencesChanged(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(Preferences.TileHeight)) GridView.SetHeight(settings.TileHeight);
        if (e.PropertyName is nameof(Preferences.PanelsVisible) or nameof(Preferences.Inspector)
            or nameof(Preferences.SidebarWidth) or nameof(Preferences.InspectorWidth)) ArrangePanels();
    }

    private void EntryOptions(object sender, MouseButtonEventArgs e)
    {
        if (!session.CanEdit || browser.Catalog is not { } catalog ||
            ((FrameworkElement)sender).DataContext is not NavRow { Target: { } target }) return;
        var names = target.Scope switch
        {
            Scope.Folder => catalog.Hidden.Folders,
            Scope.Tag => catalog.Hidden.Tags,
            Scope.Category => catalog.Hidden.Categories,
            _ => null
        };
        if (names == null) return;
        var hidden = names.Contains(target.Value);
        var toggle = new MenuItem { Header = hidden ? "恢复在全局列表显示" : "不在全局列表显示" };
        toggle.Click += (_, _) =>
        {
            if (!ConfirmDiscard()) return;
            Write(async () =>
            {
                await session.Api.SetHidden(target.Scope.ToString().ToLowerInvariant(), target.Value, !hidden, session.Token);
                return hidden ? "已恢复显示" : "已从全局列表隐藏";
            });
        };
        new ContextMenu { Items = { toggle }, IsOpen = true };
        e.Handled = true;
    }

    private void OpenLibraryMenu(object sender, RoutedEventArgs e)
    {
        var import = new MenuItem { Header = "导入文件", InputGestureText = "Ctrl+I", IsEnabled = CanImport };
        import.Click += PickFiles;
        var refresh = new MenuItem { Header = "刷新", InputGestureText = "F5" };
        refresh.Click += Refresh;
        var change = new MenuItem { Header = "切换素材库", InputGestureText = "Ctrl+O" };
        change.Click += SwitchClick;
        ShowMenu(Switch, [import, refresh, change]);
    }

    private void OpenDialog(DialogHost dialog)
    {
        if (modal != null || previewing) return;
        modal = dialog;
        LayoutRoot.IsHitTestVisible = false;
        Layers.Children.Add(dialog);
        dialog.Dismissed += () =>
        {
            Layers.Children.Remove(dialog);
            LayoutRoot.IsHitTestVisible = true;
            modal = null;
            settings.Flush();
            GridView.Focus();
        };
    }

    private void ShowSettings(object sender, RoutedEventArgs e)
    {
        var panel = new SettingsDialog(settings, session, browser.Catalog, integration);
        var dialog = new DialogHost(panel);
        panel.SwitchRequested += () => SwitchClick(sender, e);
        panel.Changed += () => { if (!session.Token.IsCancellationRequested) refreshTimer.Start(); };
        panel.BackgroundNotice += (message, error) => { if (!session.Token.IsCancellationRequested) ShowMessage(message, error); };
        OpenDialog(dialog);
    }
}
