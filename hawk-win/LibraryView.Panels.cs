using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using Hawk.Win.Core;

namespace Hawk.Win;

public partial class LibraryView
{
    internal record NavRow(string Label, Geometry Icon, View? Target, int? Count = null, int Depth = 0,
        Scope? Section = null, bool Writable = false, string Marker = "", bool HasChildren = false, bool Expanded = false,
        Geometry? Toggle = null, bool Locked = false)
    {
        public bool IsSection => Section != null;
        private bool IsFolder => Target?.Scope == Scope.Folder;
        public Visibility AddVisible => Writable ? Visibility.Visible : Visibility.Collapsed;
        public Visibility ArrowVisible => IsFolder ? HasChildren && !Locked ? Visibility.Visible : Visibility.Hidden : Visibility.Collapsed;
        public string CreateLabel => "新建" + Label;
        public Thickness Indent => new(Math.Min(Depth, 6) * 12, 0, 0, 0);
        public string Hint => string.IsNullOrEmpty(Target?.Value) ? Label : Target.Value;
        public string ToggleHint => Expanded ? "收起子文件夹" : "展开子文件夹";
    }

    internal void BuildNavigation(Catalog catalog)
    {
        publicFolders.Clear();
        Geometry Icon(string name) => (Geometry)FindResource(name);
        var next = LibraryBrowser.SmartViews.Select(s =>
            new NavRow(s.Label, Icon(s.Icon), new View(s.Scope, s.Label), catalog.Counts[s.Scope])).ToList();
        void AddSection(Scope scope, string label) => next.Add(new(label,
            Icon("chevronRight"), null, Section: scope,
            Writable: scope == Scope.Folder ? session.CanImport : session.CanEdit));
        void AddFolder(Folder node, int depth)
        {
            var target = new View(Scope.Folder, node.Name, node.Path);
            var entry = catalog.Locks.Covering(target);
            var locked = entry != null && !session.Api.Unlocked(entry);
            if (entry == null) publicFolders.Add(node.Path);
            next.Add(new(node.Name, Icon("folder"), target, node.Count, depth,
                HasChildren: node.Children.Length > 0 && !locked, Locked: locked));
            if (locked) return;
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

        var knownFolders = next.Where(n => n.Target?.Scope == Scope.Folder).Select(n => n.Target!.Value).ToHashSet();
        // 锁遮住的目录暂时不在目录树中，保留本次打开库期间的展开状态。
        expandedFolders.RemoveWhere(path => !knownFolders.Contains(path) && (session.Api.HasUnlockTicket ||
            !catalog.Locks.Folders.Any(root => path.StartsWith(root + '/', StringComparison.Ordinal))));
        // 只有主动跳转才展开祖先。启动恢复、刷新和重锁都保留用户收起的分支。
        var revealed = false;
        if (navigationTarget == view && view.Scope == Scope.Folder && Filter.Text.Trim() == "" && knownFolders.Contains(view.Value))
        {
            if (collapsed.Remove(Scope.Folder))
            {
                settings.Collapsed = [.. collapsed];
                revealed = true;
            }
            for (var i = view.Value.IndexOf('/'); i >= 0; i = view.Value.IndexOf('/', i + 1))
                revealed |= expandedFolders.Add(view.Value[..i]);
        }
        navigationTarget = null;
        SaveExpandedFolders();

        if (revealed || !entries.SequenceEqual(next))
        {
            entries = next;
            folders = entries.Where(n => n.Target?.Scope == Scope.Folder).Select(n => n.Target!.Value).ToArray();
            DisplayNavigation();
        }
        else Navigation.SelectedItem = (Navigation.ItemsSource as IEnumerable<NavRow>)?.FirstOrDefault(n => n.Target == view);
    }

    private void SectionClick(object sender, MouseButtonEventArgs e)
    {
        if (((FrameworkElement)sender).DataContext is not NavRow { Section: { } scope }) return;
        e.Handled = true;
        // 筛选态强制展开匹配链，不响应折叠。
        if (Filter.Text.Trim() != "") return;
        if (!collapsed.Add(scope)) collapsed.Remove(scope);
        settings.Collapsed = [.. collapsed];
        DisplayNavigation();
    }

    private void ToggleFolder(object sender, RoutedEventArgs e)
    {
        if (((FrameworkElement)sender).DataContext is not NavRow row) return;
        e.Handled = true;
        ToggleFolders(row, Keyboard.Modifiers);
    }

    internal void ToggleFolders(NavRow row, ModifierKeys modifiers)
    {
        if (!row.HasChildren || row.Target is not { Scope: Scope.Folder } target || Filter.Text.Trim() != "") return;
        var ctrl = modifiers.HasFlag(ModifierKeys.Control);
        var alt = modifiers.HasFlag(ModifierKeys.Alt);
        void Toggle(string path)
        {
            if (row.Expanded) expandedFolders.Remove(path);
            else expandedFolders.Add(path);
        }
        Toggle(target.Value);
        if (ctrl || alt)
        {
            var parent = BatchChange.Parent(target.Value);
            foreach (var entry in entries)
            {
                if (!entry.HasChildren || entry.Target is not { Scope: Scope.Folder } folder || folder == target) continue;
                if (ctrl && alt || BatchChange.Parent(folder.Value) == (ctrl ? parent : target.Value)) Toggle(folder.Value);
            }
        }
        SaveExpandedFolders();
        DisplayNavigation();
    }

    private void SaveExpandedFolders()
    {
        var paths = expandedFolders.Where(publicFolders.Contains).Order(StringComparer.Ordinal).ToArray();
        if (paths.SequenceEqual(settings.ExpandedFolders.GetValueOrDefault(libraryKey) ?? [])) return;
        var saved = new Dictionary<string, string[]>(settings.ExpandedFolders);
        if (paths.Length == 0) saved.Remove(libraryKey);
        else saved[libraryKey] = paths;
        settings.ExpandedFolders = saved;
    }

    private void FilterNavigation(object sender, TextChangedEventArgs e)
    {
        FilterHint.Visibility = Filter.Text == "" ? Visibility.Visible : Visibility.Collapsed;
        DisplayNavigation();
    }

    private void DisplayNavigation()
    {
        var pattern = Filter.Text.Trim();
        Geometry Icon(string name) => (Geometry)FindResource(name);
        var rows = new List<NavRow>();

        if (pattern == "")
        {
            // 目录按先序排列，收起后直接跳过更深的行。
            var visibleDepth = 0;
            foreach (var entry in entries)
            {
                if (entry.Section is { } section)
                {
                    var expanded = !collapsed.Contains(section);
                    rows.Add(entry with { Icon = Icon(expanded ? "chevronDown" : "chevronRight"), Expanded = expanded });
                    continue;
                }
                if (entry.Target is not { } target)
                {
                    rows.Add(entry);
                    continue;
                }
                if (collapsed.Contains(target.Scope)) continue;
                if (target.Scope == Scope.Folder)
                {
                    if (entry.Depth > visibleDepth) continue;
                    var expanded = entry.HasChildren && expandedFolders.Contains(target.Value);
                    visibleDepth = entry.Depth + (expanded ? 1 : 0);
                    rows.Add(entry with
                    {
                        Expanded = expanded,
                        Toggle = entry.HasChildren ? Icon(expanded ? "chevronDown" : "chevronRight") : null,
                    });
                }
                else
                {
                    rows.Add(entry);
                }
            }
        }
        else
        {
            // 筛选命中沿用完整路径匹配；同步展示命中节点的祖先链，匹配后代的节点强制展开。
            var matchedFolders = entries.Select(n => n.Target).OfType<View>()
                .Where(target => target.Scope == Scope.Folder && target.Value.Contains(pattern, StringComparison.OrdinalIgnoreCase))
                .Select(target => target.Value).ToHashSet(StringComparer.OrdinalIgnoreCase);
            var ancestorFolders = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var path in matchedFolders)
                for (var i = path.IndexOf('/'); i >= 0; i = path.IndexOf('/', i + 1))
                    ancestorFolders.Add(path[..i]);
            foreach (var entry in entries)
            {
                if (entry.Section is { } section)
                {
                    rows.Add(entry with { Icon = Icon("chevronDown"), Expanded = true });
                    continue;
                }
                if (entry.Target is not { } target)
                {
                    rows.Add(entry);
                    continue;
                }
                if (target.Scope == Scope.Folder)
                {
                    if (!matchedFolders.Contains(target.Value) && !ancestorFolders.Contains(target.Value)) continue;
                    rows.Add(entry with { HasChildren = false, Expanded = true, Toggle = null });
                }
                else if (entry.Hint.Contains(pattern, StringComparison.OrdinalIgnoreCase))
                {
                    rows.Add(entry);
                }
            }
        }

        Navigation.ItemsSource = rows;
        Navigation.SelectedItem = rows.Find(n => n.Target == view);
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
        navigationTarget = view;
        Search.Clear();
        Reload(false);
    }

    private void Step(int delta)
    {
        if (!ConfirmDiscard()) return;
        browser.Step(delta);
        navigationTarget = view;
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
        ColorValue.Visibility = width > 510 ? Visibility.Visible : Visibility.Collapsed;
        SearchBox.Width = width > 660 ? 196 : width > 550 ? 140 : 110;
    }

    private void TogglePanels(object sender, RoutedEventArgs e) => settings.PanelsVisible = !panels;
    private void ToggleInspector(object sender, RoutedEventArgs e) => settings.Inspector = !settings.Inspector;

    private void PreferencesChanged(object? sender, System.ComponentModel.PropertyChangedEventArgs e)
    {
        if (e.PropertyName == nameof(Preferences.TileHeight)) GridView.SetHeight(settings.TileHeight);
        if (e.PropertyName == nameof(Preferences.FilterBarVisible)) UpdateFilterBar();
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
        var locked = catalog.Locks.Covering(target) is { } entry && !session.Api.Unlocked(entry);
        if (target.Scope == Scope.Folder && session.Local && !locked) Add("在资源管理器中打开", () => OpenFolder(target.Value));
        if (target.Kind != null && session.CanEdit && !locked)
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
