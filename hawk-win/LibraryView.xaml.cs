using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Threading;
using Hawk.Win.Core;

namespace Hawk.Win;

public partial class LibraryView : UserControl
{
    private readonly LibrarySession session;
    private readonly Preferences settings;
    private readonly BrowserIntegration integration;
    private readonly PluginService plugins;
    private readonly DispatcherTimer refreshTimer = new() { Interval = TimeSpan.FromMilliseconds(650) };
    private readonly DispatcherTimer noticeTimer = new() { Interval = TimeSpan.FromSeconds(5) };
    private readonly LibraryBrowser browser;
    private bool writing;
    private bool previewing;
    private long totalSize;
    private View view => browser.Current;
    private bool panels => settings.PanelsVisible;
    private DialogHost? modal;
    private bool filtersOpen, restoredView;
    private readonly HashSet<Scope> collapsed;
    private readonly HashSet<string> collapsedFolders;
    private List<NavRow> entries = [];
    private string[] folders = [];
    internal event Action? SwitchLibrary;
    internal event Action<SavedPeer>? ConnectRequested;

    internal LibraryView(LibrarySession current, Preferences preferences, BrowserIntegration integration)
    {
        session = current;
        this.integration = integration;
        plugins = new(current, preferences, Preferences.DirectoryPath);
        browser = new(current) { DefaultSort = new(preferences.OrderBy, preferences.Ascending ? "asc" : "desc") };
        collapsed = [.. preferences.Collapsed];
        collapsedFolders = [.. preferences.CollapsedFolders];
        settings = preferences;
        InitializeComponent();
        GridView.Session = session;
        PeerBadge.Visibility = current.Local ? Visibility.Collapsed : Visibility.Visible;
        GridView.BeforeSelection = ConfirmDiscard;
        GridView.SelectionChanged += InspectSelection;
        GridView.Preview += Preview;
        GridView.DragAssets += StartDrag;
        Editor.RemoveCommon += target => Organize(GridView.Selection, target, true);
        Editor.RemoveLocation += item => Trash([item]);
        Editor.Saved += key => follow = key;
        Editor.MoveSelected += () => PickTarget(GridView.Selection, Scope.Folder);
        Editor.EditRequested += EditImage;
        searchHints = new Suggestions(Search, SearchSuggestions);
        Editor.SaveRequested += Save;
        Editor.TrashRequested += Trash;
        Editor.PreviewRequested += GridView.OpenPreview;
        Editor.FilterColor += value =>
        {
            if (!ConfirmDiscard()) return;
            browser.Color = value == browser.Color ? null : value;
            Reload(false);
        };
        Zoom.SetBinding(Slider.ValueProperty, new System.Windows.Data.Binding(nameof(Preferences.TileHeight)) { Source = settings, Mode = System.Windows.Data.BindingMode.TwoWay });
        GridView.SetHeight(settings.TileHeight);
        settings.PropertyChanged += PreferencesChanged;
        ArrangePanels();
        refreshTimer.Tick += (_, _) =>
        {
            if (writing || previewing || modal != null || browser.Loading || Editor.HasChanges || dragging != null || GridView.Selecting) return;
            refreshTimer.Stop();
            Reload(true);
        };
        noticeTimer.Tick += (_, _) => { Notice.Visibility = Visibility.Collapsed; noticeTimer.Stop(); };
        session.Token.Register(() => { plugins.Dispose(); refreshTimer.Stop(); noticeTimer.Stop(); settings.PropertyChanged -= PreferencesChanged; });
    }

    private void InitializeLibrary(object sender, RoutedEventArgs e)
    {
        Loaded -= InitializeLibrary;
        Reload(false);
        if (settings.EnabledPlugins.Length > 0) _ = plugins.Start();
        if (settings.UpdateChannel != "off" && Updates.Published) CheckForUpdate();
        Watch();
    }

    private async void Watch()
    {
        var token = session.Token;
        try
        {
            while (!token.IsCancellationRequested)
            {
                try
                {
                    await session.Api.Events(() =>
                    {
                        token.ThrowIfCancellationRequested();
                        integration.SetTarget(session, browser.Catalog?.Library.Name);
                        if (Network.Text != "") refreshTimer.Start();
                        Network.Text = "";
                        Network.Visibility = Visibility.Collapsed;
                    }, type =>
                    {
                        if (type == "locks.changed")
                        {
                            session.Api.Relock();
                            ResetVisibility();
                        }
                        else refreshTimer.Start();
                    }, token);
                }
                catch (Exception e) when (e is IOException or HttpRequestException or OperationCanceledException) { }
                token.ThrowIfCancellationRequested();
                integration.SetTarget(null);
                Network.Visibility = Visibility.Visible;
                if (session.Exited)
                {
                    Network.Text = "本地服务已退出，请点击左上角重新打开素材库。";
                    return;
                }
                Network.Text = "连接中断，正在重连…";
                await Task.Delay(3000, token);
            }
        }
        catch (Exception) when (token.IsCancellationRequested) { }
    }

    private void ShowMessage(string message, bool error = false)
    {
        noticeTimer.Stop();
        Notice.Visibility = Visibility.Visible;
        Notice.Text = message;
        Notice.Foreground = error ? System.Windows.Media.Brushes.LightSalmon : (System.Windows.Media.Brush)FindResource("Accent");
        if (!error) noticeTimer.Start();
    }

    private async void Reload(bool preserve, bool forceInspect = false)
    {
        if (session.Token.IsCancellationRequested) return;
        Busy.Visibility = Visibility.Visible;
        Heading.Text = view.Scope == Scope.Folder ? "全部素材  ›  " + view.Value.Replace("/", "  ›  ") : view.Name;
        Back.IsEnabled = browser.CanBack;
        Forward.IsEnabled = browser.CanForward;
        UpdateFilters();
        EmptyTrash.Visibility = view.Trash && session.CanEdit ? Visibility.Visible : Visibility.Collapsed;
        UnlockButton.Visibility = Visibility.Collapsed;
        if (!preserve)
        {
            totalSize = 0;
            GridView.Show([], false);
            EmptyLabel.Visibility = Visibility.Collapsed;
        }
        try
        {
            var data = await browser.Load(preserve);
            if (data == null) return;
            var catalog = browser.Catalog!;
            integration.UpdateLabel(session, catalog.Library.Name);
            LibraryName.Text = catalog.Library.Name;
            LibraryName.ToolTip = session.Local ? session.Root : "局域网素材库";
            Window.GetWindow(this).Title = $"hawk-win | {catalog.Library.Name}";
            BuildNavigation(catalog);
            Editor.Catalog = catalog;
            var libraryKey = session.Root ?? "peer:" + session.Peer?.PeerId;
            if (!restoredView)
            {
                restoredView = true;
                if (settings.LastViews.TryGetValue(libraryKey, out var last) && last != view)
                {
                    // 目录树只保留锁入口，恢复视图时也不能展示其下的路径。
                    if (last.Scope == Scope.Folder && catalog.Locks.Covering(last) is { } entry && !session.Api.Unlocked(entry))
                        last = new(Scope.Folder, Path.GetFileName(entry.Name), entry.Name);
                    if (entries.Any(n => n.Target == last))
                    {
                        browser.Go(last);
                        Reload(false);
                        return;
                    }
                }
            }
            settings.RememberView(libraryKey, view);
            totalSize = data.TotalSize;
            var same = preserve && data.Items.SequenceEqual(GridView.Items);
            if (preserve && !forceInspect && Editor.HasChanges)
            {
                refreshTimer.Start();
                return;
            }
            GridView.Show(data.Items, preserve);
            if (follow is { } key)
            {
                follow = null;
                var index = Array.FindIndex(data.Items, i => i.Key == key);
                if (index >= 0 && !same) GridView.Select(index);
            }
            if (same && (forceInspect || !Editor.HasChanges && !Editor.IsKeyboardFocusWithin)) InspectSelection();
            UnlockButton.Visibility = browser.Locked == null ? Visibility.Collapsed : Visibility.Visible;
            EmptyLabel.Visibility = data.Items.Length == 0 && browser.Locked == null ? Visibility.Visible : Visibility.Collapsed;
            EmptyLabel.Text = browser.Search != "" || HasFilters ? "没有匹配的素材" :
                view.Trash ? "回收站为空" : "暂无素材";
        }
        catch (Exception e) { if (!session.Token.IsCancellationRequested) ShowMessage(e.Message, true); }
        finally { if (!browser.Loading) Busy.Visibility = Visibility.Collapsed; }
    }

    private void InspectSelection()
    {
        var chosen = GridView.Selection;
        Summary.Text = chosen.Length > 0 ? $"已选 {chosen.Length:N0} 项" : "";
        InspectorHead.Text = chosen.Length switch { 0 => "视图概览", 1 => "素材信息", _ => "批量操作" };
        Editor.Inspect(session, chosen, view.Trash, folders, view.Name, GridView.Items.Length, totalSize);
    }

    private void SearchEdited(object sender, TextChangedEventArgs e)
    {
        if (SearchHint == null) return;
        SearchHint.Visibility = Search.Text.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        ClearButton.Visibility = Search.Text.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private void SearchKey(object sender, KeyEventArgs e)
    {
        if (searchHints.Handle(e)) return;
        if (e.Key == Key.Escape) { Search.Text = browser.Search; GridView.Focus(); e.Handled = true; }
        if (e.Key != Key.Enter || !ConfirmDiscard()) return;
        e.Handled = true;
        browser.Ranked = null;
        browser.Search = Search.Text.Trim();
        GridView.Focus();
        Reload(false);
    }

    private void ClearSearch(object sender, RoutedEventArgs e)
    {
        if (!ConfirmDiscard()) return;
        browser.Ranked = null;
        browser.Search = Search.Text = "";
        Reload(false);
    }

    private bool HasFilters => browser.Star != null || browser.Color != null || browser.Size != null;
    private void UpdateFilters()
    {
        Filters.Visibility = filtersOpen || HasFilters ? Visibility.Visible : Visibility.Collapsed;
        Ratings.Foreground = (System.Windows.Media.Brush)FindResource(filtersOpen || HasFilters ? "Accent" : "Muted");
        RatingFilter.Content = browser.Star is int star ? $"评分  {star} 星  ▾" : "评分  ▾";
        SizeFilter.Content = browser.Size == null ? "尺寸  ▾" : browser.Size is { Min: int side, Max: null } ? $"短边 ≥ {side}  ▾" : "自定义尺寸  ▾";
        ColorFilter.Visibility = browser.Color == null ? Visibility.Collapsed : Visibility.Visible;
        ColorFilter.Content = $"{browser.Color}  ×";
    }

    private void ResetFilters(object sender, RoutedEventArgs e)
    {
        if (!ConfirmDiscard()) return;
        browser.ClearFilters();
        Reload(false);
    }

    private void ClearColor(object sender, RoutedEventArgs e)
    {
        if (!ConfirmDiscard()) return;
        browser.Color = null;
        Reload(false);
    }

    private void ChooseRating(object sender, RoutedEventArgs e)
    {
        filtersOpen = !filtersOpen;
        UpdateFilters();
    }

    private void SelectSize(object sender, RoutedEventArgs e)
    {
        ShowMenu(SizeFilter, new int?[] { null, 480, 720, 1080, 1440, 2160, 4320 }.Select(side =>
        {
            Dimensions? size = side == null ? null : new(side);
            var entry = new MenuItem { Header = side == null ? "所有尺寸" : $"短边 ≥ {side} px", IsChecked = browser.Size == size };
            entry.Click += (_, _) => { if (ConfirmDiscard()) { browser.Size = size; Reload(false); } };
            return entry;
        }).Append(Command("自定义短边、宽高范围…", CustomSize)));
    }

    private static void ShowMenu(Button owner, IEnumerable<MenuItem> options)
    {
        var menu = new ContextMenu { PlacementTarget = owner, Placement = PlacementMode.Bottom };
        foreach (var option in options) menu.Items.Add(option);
        menu.IsOpen = true;
    }

    private void SelectRating(object sender, RoutedEventArgs e)
    {
        var options = new List<MenuItem>();
        foreach (int? value in new int?[] { null, 5, 4, 3, 2, 1, 0 })
        {
            var entry = new MenuItem { Header = value == null ? "全部评分" : value == 0 ? "未评分" : $"{value} 星", IsChecked = browser.Star == value };
            entry.Click += (_, _) => { if (ConfirmDiscard()) { browser.Star = value; Reload(false); } };
            options.Add(entry);
        }
        ShowMenu(RatingFilter, options);
    }

    private void ChooseSort(object sender, RoutedEventArgs e)
    {
        var options = new List<MenuItem>();
        foreach (var (key, title) in new[] { ("modification_time", "修改时间"), ("name", "名称"), ("size", "大小"), ("star", "评分") })
            foreach (var asc in new[] { key == "name", key != "name" })
            {
                var entry = new MenuItem { Header = title + (asc ? " ↑" : " ↓"), IsChecked = browser.OrderBy == key && browser.Ascending == asc };
                entry.Click += (_, _) =>
                {
                    if (!ConfirmDiscard()) return;
                    if (session.CanEdit && view.SortKey is { } scope) Write(async () =>
                    {
                        await session.Api.Put<System.Text.Json.JsonElement>("view/preference", new { scope, order_by = key, order = asc ? "asc" : "desc" }, session.Token);
                        return "已记住当前分组排序";
                    });
                    else
                    {
                        settings.OrderBy = key;
                        settings.Ascending = asc;
                        browser.DefaultSort = new(key, asc ? "asc" : "desc");
                        Reload(false);
                    }
                };
                options.Add(entry);
            }
        if (session.CanEdit && view.SortKey is { } scope && browser.Catalog?.Sorts.ContainsKey(scope) == true)
            options.Add(Command("恢复继承排序", () =>
            {
                if (ConfirmDiscard()) Write(async () =>
                {
                    await session.Api.Delete("view/preference?scope=" + Uri.EscapeDataString(scope), session.Token);
                    return "已恢复继承排序";
                });
            }));
        ShowMenu(Sort, options);
    }

    internal bool ConfirmDiscard() => !Editor.HasChanges || MessageBox.Show(Window.GetWindow(this), "放弃未保存的更改？", "hawk-win",
        MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) == MessageBoxResult.Yes;

    private void SwitchClick(object sender, RoutedEventArgs e)
    {
        if (ConfirmDiscard()) SwitchLibrary?.Invoke();
    }

    private void Refresh(object sender, RoutedEventArgs e) => Reload(true);

    private void Shortcuts(object sender, KeyEventArgs e)
    {
        if (previewing || writing || modal != null) return;
        if (e.Key == Key.System && e.SystemKey == Key.Left && browser.CanBack) { Step(-1); e.Handled = true; return; }
        if (e.Key == Key.System && e.SystemKey == Key.Right && browser.CanForward) { Step(1); e.Handled = true; return; }
        if (Keyboard.Modifiers == ModifierKeys.Control)
        {
            switch (e.Key)
            {
                case Key.F or Key.K: Search.Focus(); Search.SelectAll(); break;
                case Key.O: SwitchClick(sender, e); break;
                case Key.I: PickFiles(sender, e); break;
                case Key.S: Save(); break;
                case Key.C when GridView.IsKeyboardFocusWithin && GridView.Selection is [var item] && item.IsImage: CopyImage(item); break;
                case Key.OemComma: ShowSettings(sender, e); break;
                default: return;
            }
        }
        else if (e.Key == Key.F5) Reload(true);
        else if (e.Key is Key.Delete or Key.Back && GridView.IsKeyboardFocusWithin && !e.IsRepeat) Trash();
        else return;
        e.Handled = true;
    }

    private void Preview(int index)
    {
        previewing = true;
        var preview = new PreviewOverlay(session, GridView.Items, index);
        if (settings.HidePreviewClose) preview.CloseButton.Visibility = Visibility.Collapsed;
        preview.InTrash = view.Trash;
        preview.AllowEdit = session.CanEdit;
        preview.ExportRequested += Export;
        preview.EditRequested += EditImage;
        preview.TrashRequested += item => Trash([item]);
        Grid.SetColumnSpan(preview, 3);
        LayoutRoot.Children.Add(preview);
        preview.Dismissed += () =>
        {
            LayoutRoot.Children.Remove(preview);
            previewing = false;
            if (preview.Index != index && preview.Index < GridView.Items.Length) GridView.Select(preview.Index);
            GridView.Focus();
        };
    }
}
