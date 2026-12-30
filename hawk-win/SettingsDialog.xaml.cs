using System.Diagnostics;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using Hawk.Win.Core;

namespace Hawk.Win;

public partial class SettingsDialog : UserControl
{
    private record Page(string Label, Geometry Icon, string Keywords, FrameworkElement Panel);
    private record HiddenRow(string Kind, string Label, Geometry Icon, string Name, Visibility Editable);

    private readonly Preferences preferences;
    private readonly LibrarySession session;
    private readonly Page[] sections;
    private LanSettings? lan;
    private ScanInfo? scan;
    internal event Action? SwitchRequested;
    internal event Action<SavedPeer>? ConnectRequested;
    internal event Action? Changed;
    internal event Action<string, bool>? BackgroundNotice;

    private readonly PluginService plugins;
    internal SettingsDialog(Preferences settings, LibrarySession session, Catalog? catalog, BrowserIntegration integration, PluginService plugins)
    {
        InitializeComponent();
        preferences = settings;
        DataContext = settings;
        PluginStatus.DataContext = integration;
        CloseLabel.Text = CloseTitle(preferences.CloseAction);
        this.session = session;
        this.plugins = plugins;
        VisionUrl.Text = settings.VisionEndpoint;
        VisionModel.Text = settings.VisionModel;
        sections =
        [
            new("外观", Icon("all"), "缩略图 尺寸 关闭 最小化 后台 任务栏 退出 预览 托盘 开机自启动 开机启动 自动启动 登录 面板 布局 侧栏 检查器 栏宽", Appearance),
            new("隐藏项", Icon("eyeOff"), "全局 文件夹 分类 标签", Hiding),
            new("网络", Icon("globe"), "连接 局域网 访问 密钥 设备 端口 权限 切换 记住 自动连接 重连", Network),
            new("插件", Icon("inbox"), "浏览器 图片 收集 保存 扩展 采集 Chrome Firefox Safari 脚本 MCP AI 整理 模型", Plugins),
            new("存储", Icon("folder"), "本机 缓存 目录 扫描 文件 数据 素材库 索引 体检 清理 重复 图片", Storage),
            new("更新", Icon("refresh"), "升级 通道 稳定版 nightly 下载", UpdatePage),
            new("关于", Icon("library"), "版本 快捷键", About)
        ];
        Sections.ItemsSource = sections;
        Sections.SelectedIndex = 0;

        LibraryName.Text = StorageName.Text = catalog?.Library.Name ?? "素材库";
        ConnectionType.Text = session.Local ? "本地" : "局域网";
        Address.Text = session.Root ?? session.Address.Authority;
        Permission.Text = session.Local ? "管理员" : session.CanEdit ? "可编辑和导入" : session.CanImport ? "可导入" : "只读";
        Sharing.Visibility = session.Local ? Visibility.Visible : Visibility.Collapsed;
        RemoteOptions.Visibility = session.Local ? Visibility.Collapsed : Visibility.Visible;
        KeepConnection.IsChecked = session.Peer != null && settings.LastPeerId == session.Peer.PeerId;
        StorageInfo.Text = session.Root ?? "文件由局域网设备管理  ·  " + session.Address.Authority;
        DataPath.Text = Preferences.DirectoryPath;
        CachePath.Text = preferences.CacheParent ?? Path.Combine(Preferences.DirectoryPath, "cache");
        Unloaded += (_, _) => { HideKey(); pairing?.Cancel(); };
        CurrentBuild.Text = Version.Text = "Windows 版  ·  " + Updates.Current;
        Channel.SelectedValue = preferences.UpdateChannel;
        HidingHint.Text = session.CanEdit ? "隐藏项仍可被搜索到。" : "隐藏项仍可被搜索到。当前连接没有编辑权限。";
        if (catalog != null) ShowHidden(catalog.Hidden);
        ShowRemoteStorage();
        if (session.Local)
        {
            Scanning.Visibility = Visibility.Visible;
            ShowScan(catalog?.Library.Scan);
        }
    }

    private Geometry Icon(string key) => (Geometry)FindResource(key);

    private void Filter(object sender, TextChangedEventArgs e)
    {
        var term = Search.Text.Trim();
        SearchHint.Visibility = Search.Text.Length == 0 ? Visibility.Visible : Visibility.Collapsed;
        var matches = sections.Where(p => (p.Label + " " + p.Keywords).Contains(term, StringComparison.OrdinalIgnoreCase)).ToArray();
        var selected = Sections.SelectedItem;
        Sections.ItemsSource = matches;
        Sections.SelectedIndex = matches.Length == 0 ? -1 : Math.Max(0, Sections.Items.IndexOf(selected));
    }

    private void SelectSection(object sender, SelectionChangedEventArgs e)
    {
        var panel = (Sections.SelectedItem as Page)?.Panel ?? NoResults;
        foreach (UIElement page in Pages.Children) page.Visibility = page == panel ? Visibility.Visible : Visibility.Collapsed;
        Feedback.Visibility = Visibility.Collapsed;
        Scroll.ScrollToTop();
        if (panel == Appearance) ShowStartAtLogin();
        if (panel == Network)
        {
            if (session.Local && lan == null) LoadLan();
            ShowDevices([]);
        }
        else HideKey();
        if (panel == Plugins) LoadPlugins();
        else { McpSecret.Clear(); ModelKey.Clear(); }
        if (panel == Hiding) LoadHidden();
        if (panel == Storage && session.Local) LoadScan();
    }

    private void Shortcuts(object sender, KeyEventArgs e)
    {
        if (e.Key == Key.Escape && Search.Text.Length > 0)
        {
            Search.Clear();
            Search.Focus();
            e.Handled = true;
        }
        else if (e.Key == Key.Enter && Search.IsKeyboardFocused && Sections.Items.Count > 0)
        {
            Sections.SelectedIndex = 0;
            Sections.Focus();
            e.Handled = true;
        }
    }

    private void Smaller(object sender, RoutedEventArgs e) => preferences.TileHeight -= 8;
    private void Larger(object sender, RoutedEventArgs e) => preferences.TileHeight += 8;

    private void ShowStartAtLogin()
    {
        try
        {
            StartAtLogin.IsEnabled = LoginItem.Current != null;
            StartAtLogin.IsChecked = LoginItem.Current?.Enabled == true;
            StartAtLoginError.Visibility = Visibility.Collapsed;
        }
        catch (Exception error)
        {
            StartAtLogin.IsEnabled = false;
            StartAtLogin.IsChecked = false;
            StartAtLoginError.Text = "无法读取开机自启动设置。" + error.Message;
            StartAtLoginError.Visibility = Visibility.Visible;
        }
    }

    private void ChangeStartAtLogin(object sender, RoutedEventArgs e)
    {
        if (LoginItem.Current is not { } item) return;
        Feedback.Visibility = Visibility.Collapsed;
        var enabled = StartAtLogin.IsChecked == true;
        try { item.Enabled = enabled; }
        catch (Exception error) { Notify("无法更改开机自启动设置。" + error.Message, true); return; }
        finally { ShowStartAtLogin(); }
        if (StartAtLogin.IsEnabled && StartAtLogin.IsChecked != enabled)
            Notify("开机自启动设置未生效，请检查 Windows 设置中的「应用 → 启动」。", true);
    }

    private void ResetWidth(object sender, RoutedEventArgs e)
    {
        preferences.SidebarWidth = 220;
        preferences.InspectorWidth = 280;
    }

    private static string CloseTitle(CloseAction action) => action switch
    {
        CloseAction.Taskbar => "最小化到任务栏",
        CloseAction.Exit => "直接退出",
        _ => "收起到托盘"
    };

    private void ChooseClose(object sender, RoutedEventArgs e)
    {
        var menu = new ContextMenu { Placement = PlacementMode.Bottom, PlacementTarget = CloseChoice, MinWidth = CloseChoice.ActualWidth };
        foreach (var action in Enum.GetValues<CloseAction>())
        {
            var entry = new MenuItem { Header = CloseTitle(action), IsChecked = action == preferences.CloseAction };
            entry.Click += (_, _) =>
            {
                preferences.CloseAction = action;
                CloseLabel.Text = CloseTitle(action);
            };
            menu.Items.Add(entry);
        }
        menu.IsOpen = true;
    }

    private void Notify(string message, bool error = false)
    {
        if (!IsLoaded)
        {
            BackgroundNotice?.Invoke(message, error);
            return;
        }
        Feedback.Text = message;
        Feedback.Foreground = error ? Brushes.LightSalmon : (Brush)FindResource("Accent");
        Feedback.Visibility = Visibility.Visible;
    }

    private void ShowHidden(Hidden hidden)
    {
        IEnumerable<HiddenRow> Rows(string kind, string label, string[] names) =>
            names.Select(name => new HiddenRow(kind, label, Icon(kind), name, session.CanEdit ? Visibility.Visible : Visibility.Collapsed));
        HiddenItems.ItemsSource = Rows("folder", "文件夹", hidden.Folders).Concat(Rows("category", "分类", hidden.Categories))
            .Concat(Rows("tag", "标签", hidden.Tags)).ToList();
        Empty.Visibility = HiddenItems.HasItems ? Visibility.Collapsed : Visibility.Visible;
    }

    private async void LoadHidden()
    {
        if (!HiddenItems.IsEnabled) return;
        HiddenItems.IsEnabled = false;
        try { ShowHidden(await session.Api.Get<Hidden>("global_filter/list", session.Token)); }
        catch (Exception error) { Notify(error.Message, true); }
        finally { HiddenItems.IsEnabled = true; }
    }

    private async void Unhide(object sender, RoutedEventArgs e)
    {
        if (!session.CanEdit || ((Button)sender).DataContext is not HiddenRow row) return;
        HiddenItems.IsEnabled = false;
        try
        {
            await session.Api.SetHidden(row.Kind, row.Name, false, session.Token);
            Changed?.Invoke();
            ShowHidden(await session.Api.Get<Hidden>("global_filter/list", session.Token));
        }
        catch (Exception error) { Notify(error.Message, true); }
        finally { HiddenItems.IsEnabled = true; }
    }

    private void Switch(object sender, RoutedEventArgs e) => SwitchRequested?.Invoke();

    private void RememberDevice(object sender, RoutedEventArgs e)
    {
        if (session.Peer == null) return;
        try
        {
            if (KeepConnection.IsChecked == true) preferences.RememberPeer(session.SavePeer());
            else preferences.ForgetPeer(session.Peer.PeerId);
        }
        catch (System.Security.Cryptography.CryptographicException)
        {
            KeepConnection.IsChecked = false;
            Notify("Windows 无法加密访问密钥，连接未保存。", true);
        }
    }

    private void ShowLan(LanSettings value)
    {
        lan = value;
        PeerEnabled.IsChecked = value.PeerEnabled;
        PeerEnabled.IsEnabled = WebEnabled.IsEnabled = true;
        WebEnabled.IsChecked = value.Enabled;
        LocalPort.Text = preferences.ApiPort.ToString();
        PeerPort.Text = value.PeerPort.ToString();
        WebPort.Text = value.Port.ToString();
        WebStatus.Text = value.Active ? string.Join("  ", Pairing.Addresses(value.ActivePort)) : value.Error ?? "网站已关闭";
        LanStatus.Text = value.PeerActive ? $"直连 {value.PeerActivePort} · " + string.Join("  ", Pairing.Addresses(value.PeerActivePort)) :
            value.PeerEnabled ? value.PeerError ?? "等待服务启动" : $"已关闭  ·  直连端口 {value.PeerPort}";
        ShowKeys(value);
    }

    private async void LoadLan()
    {
        LanStatus.Text = "正在读取网络设置…";
        try { ShowLan(await session.Api.Get<LanSettings>("app/lan", session.Token)); }
        catch (Exception error) { LanStatus.Text = error.Message; }
    }

    private async void ChangeLan(object sender, RoutedEventArgs e)
    {
        if (lan == null) return;
        Sharing.IsEnabled = false;
        Feedback.Visibility = Visibility.Collapsed;
        try
        {
            if (!int.TryParse(WebPort.Text, out var port) || !int.TryParse(PeerPort.Text, out var peerPort) ||
                !int.TryParse(LocalPort.Text, out var apiPort) || port is < 1 or > 65535 || peerPort is < 1 or > 65535 ||
                apiPort is < 0 or > 65535 || peerPort == port || apiPort == port || apiPort == peerPort)
                throw new ArgumentException("请使用不同的 1–65535 端口，本地 API 可填 0 自动分配。");
            var enabled = WebEnabled.IsChecked == true;
            var peerEnabled = PeerEnabled.IsChecked == true;
            DeviceKey? first = null;
            if (enabled && lan.Keys.Length == 0) first = await session.Api.Post<DeviceKey>(Pairing.Keys, new { label = "网站访问" }, session.Token);
            var next = await session.Api.Put<LanSettings>("app/lan", new { enabled, port, peerEnabled, peerPort }, session.Token);
            var restart = apiPort != preferences.ApiPort;
            preferences.ApiPort = apiPort;
            HideKey();
            ShowLan(next);
            if (first != null) RevealKey(first);
            if (lan.PeerEnabled && !lan.PeerActive || lan.Enabled && !lan.Active) Notify("设置已保存，服务未启动。" + lan.PeerError + lan.Error, true);
            else if (restart) Notify("本地 API 端口重新打开素材库后生效");
            else if (sender is Button) Notify("网络设置已保存");
        }
        catch (Exception error) { ShowLan(lan); Notify(error.Message, true); }
        finally { Sharing.IsEnabled = true; }
    }

    private void ShowScan(ScanInfo? value)
    {
        scan = value;
        Periodic.IsEnabled = value != null;
        Periodic.IsChecked = value?.Periodic == true;
        Interval.Text = value == null ? "正在读取扫描设置…" : $"扫描间隔  ·  {value.Interval} 秒";
    }

    private async void LoadScan()
    {
        if (!Scanning.IsEnabled) return;
        Scanning.IsEnabled = false;
        try { ShowScan((await session.Api.Get<LibraryInfo>("library/info", session.Token)).Scan); }
        catch (Exception error) { Notify(error.Message, true); }
        finally { Scanning.IsEnabled = true; }
    }

    private async void ChangeScan(object sender, RoutedEventArgs e)
    {
        Scanning.IsEnabled = false;
        Feedback.Visibility = Visibility.Collapsed;
        try { ShowScan((await session.Api.SetPeriodic(Periodic.IsChecked == true, session.Token)).Scan); }
        catch (Exception error) { ShowScan(scan); Notify(error.Message, true); }
        finally { Scanning.IsEnabled = true; }
    }

    private async void Scan(object sender, RoutedEventArgs e)
    {
        Rescan.IsEnabled = false;
        try
        {
            await session.Api.Post("library/rescan", new { }, session.Token);
            Notify("已提交扫描");
            Changed?.Invoke();
        }
        catch (Exception error) { Notify(error.Message, true); }
        finally { Rescan.IsEnabled = true; }
    }

    private async void CleanupIndex(object sender, RoutedEventArgs e)
    {
        Scanning.IsEnabled = false;
        try
        {
            var result = await session.Api.Post<CleanupResult>("library/cleanup_index", new { }, session.Token);
            Notify($"已检查 {result.Checked:N0} 个位置，清理 {result.Removed:N0} 条索引");
            if (result.Removed > 0) Changed?.Invoke();
        }
        catch (Exception error) { Notify(error.Message, true); }
        finally { Scanning.IsEnabled = true; }
    }

    private void OpenData(object sender, RoutedEventArgs e)
    {
        try { Process.Start(new ProcessStartInfo(Preferences.DirectoryPath) { UseShellExecute = true }); }
        catch (Exception error) { Notify(error.Message, true); }
    }
}
