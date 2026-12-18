using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using Hawk.Win.Core;

namespace Hawk.Win;

public partial class LibraryView
{
    private readonly HashSet<string> folded = [];
    private record NavRow(string Label, Geometry Icon, View? Target, int? Count = null, int Depth = 0,
        Scope? Section = null, bool Writable = false, string Marker = "", string? FoldSymbol = null)
    {
        public bool IsSection => Section != null;
        public Visibility FoldVisible => FoldSymbol == null ? Visibility.Collapsed : Visibility.Visible;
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
            next.Add(new(node.Name, Icon("folder"), new View(Scope.Folder, node.Name, node.Path), node.Count, depth,
                FoldSymbol: node.Children.Length == 0 ? null : folded.Contains(node.Path) && Filter.Text == "" ? "▸" : "▾"));
            foreach (var child in node.Children) AddFolder(child, depth + 1);
        }
        AddSection(Scope.Folder, "文件夹");
        foreach (var folder in catalog.Root.Children) AddFolder(folder, 0);
        AddSection(Scope.Category, "分类");
        foreach (var entry in catalog.Categories) next.Add(new(entry.Name, Icon("category"), new View(Scope.Category, entry.Name, entry.Name), entry.Count));
        AddSection(Scope.Tag, "标签");
        foreach (var entry in catalog.Tags) next.Add(new(entry.Name, Icon("tag"), new View(Scope.Tag, entry.Name, entry.Name), entry.Count));
        for (int i = 0; i < next.Count; i++)
        {
            if (next[i].Target is not { Kind: not null } target) continue;
            var marker = catalog.Hidden.Covering(target) == null ? "" : "隐";
            if (catalog.Locks.Covering(target) is { } entry) marker += session.Api.Unlocked(entry) ? " 🔓" : " 🔒";
            next[i] = next[i] with { Marker = marker };
        }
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

    private void ToggleFolder(object sender, RoutedEventArgs e)
    {
        var path = ((NavRow)((Button)sender).DataContext).Target!.Value;
        if (!folded.Add(path)) folded.Remove(path);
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
        HashSet<string> ancestors = [];
        if (pattern.Length > 0)
            foreach (var folder in folders.Where(f => f.Contains(pattern, StringComparison.OrdinalIgnoreCase)))
                for (var p = BatchChange.Parent(folder); p != "" && ancestors.Add(p); p = BatchChange.Parent(p)) { }
        bool Matches(NavRow row)
        {
            if (row.Target == null) return true;
            if (pattern != "") return row.Hint.Contains(pattern, StringComparison.OrdinalIgnoreCase) ||
                row.Target.Scope == Scope.Folder && ancestors.Contains(row.Hint);
            if (collapsed.Contains(row.Target.Scope)) return false;
            if (row.Target.Scope == Scope.Folder)
                for (var p = BatchChange.Parent(row.Hint); p != ""; p = BatchChange.Parent(p)) if (folded.Contains(p)) return false;
            return true;
        }
        var match = entries.Where(Matches).ToList();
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
        if (browser.Catalog is not { } catalog || e.OriginalSource is not DependencyObject source ||
            ItemsControl.ContainerFromElement(Navigation, source) is not ListBoxItem { DataContext: NavRow { Target: { } target } }) return;
        e.Handled = true;
        var menu = new ContextMenu();
        void Add(string text, Action action) => menu.Items.Add(Command(text, action));
        if (target.Scope == Scope.Trash && session.CanEdit) Add("清空回收站…", () => ClearTrash(this, e));
        if (target.Scope == Scope.Folder && session.CanImport) Add("新建子文件夹…", () => CreateEntry(Scope.Folder, target.Value));
        if (target.Scope == Scope.Folder && session.Local) Add("在资源管理器中打开", () => OpenFolder(target.Value));
        if (target.Kind != null && session.CanEdit)
        {
            Add("重命名…", () => RenameEntry(target));
            Add(target.Scope == Scope.Folder ? "移入回收站…" : "删除分组…", () => DeleteEntry(target));
        }
        if (session.Local && (target.Kind != null || target.Scope == Scope.All))
        {
            if (target.Scope is Scope.Folder or Scope.All) Add("重新扫描", () => Maintenance(target, true));
            Add("刷新缓存", () => Maintenance(target, false));
        }
        if (target.Kind != null) LockCommands(target, catalog, Add);
        var names = target.Scope switch
        {
            Scope.Folder => catalog.Hidden.Folders,
            Scope.Tag => catalog.Hidden.Tags,
            Scope.Category => catalog.Hidden.Categories,
            _ => null
        };
        if (names == null || !session.CanEdit) { menu.IsOpen = menu.HasItems; return; }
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
        menu.Items.Add(toggle);
        menu.IsOpen = true;
    }

    private void OpenLibraryMenu(object sender, RoutedEventArgs e)
    {
        var import = new MenuItem { Header = "导入文件", InputGestureText = "Ctrl+I", IsEnabled = CanImport };
        import.Click += PickFiles;
        var refresh = new MenuItem { Header = "刷新", InputGestureText = "F5" };
        refresh.Click += Refresh;
        var change = new MenuItem { Header = "切换素材库", InputGestureText = "Ctrl+O" };
        change.Click += SwitchClick;
        var options = new List<MenuItem> { import, refresh, change };
        if (session.Local)
        {
            options.Add(Command("重命名素材库…", RenameLibrary));
            options.Add(Command("打开素材库文件夹", () => OpenFolder("")));
            options.Add(Command("重新扫描整库", () => Maintenance(new(Scope.All, "全部素材"), true)));
            options.Add(Command("刷新整库缓存", () => Maintenance(new(Scope.All, "全部素材"), false)));
        }
        foreach (var path in settings.History.Where(p => p != session.Root).Take(4))
        {
            var entry = Command("打开 · " + Path.GetFileName(path), () => { if (ConfirmDiscard()) OpenRequested?.Invoke(path); });
            entry.ToolTip = path;
            options.Add(entry);
        }
        foreach (var peer in settings.SavedPeers.Where(p => p.Id != session.Peer?.PeerId).Take(4))
            options.Add(Command("连接 · " + peer.Label, () => { if (ConfirmDiscard()) ConnectRequested?.Invoke(peer); }));
        ShowMenu(Switch, options);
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

    internal event Action<string>? OpenRequested;
    internal event Action<string>? MigrateRequested;
    private void ShowSettings(object sender, RoutedEventArgs e)
    {
        var panel = new SettingsDialog(settings, session, browser.Catalog, integration, plugins);
        var dialog = new DialogHost(panel);
        panel.SwitchRequested += () => SwitchClick(sender, e);
        panel.ConnectRequested += peer => { if (ConfirmDiscard()) ConnectRequested?.Invoke(peer); };
        panel.MigrateRequested += target => { if (ConfirmDiscard()) MigrateRequested?.Invoke(target); };
        panel.Changed += () => { if (!session.Token.IsCancellationRequested) refreshTimer.Start(); };
        panel.BackgroundNotice += (message, error) => { if (!session.Token.IsCancellationRequested) ShowMessage(message, error); };
        OpenDialog(dialog);
    }
}
