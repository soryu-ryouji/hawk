using System.Security.Cryptography;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using Hawk.Win.Core;
using Microsoft.Win32;

namespace Hawk.Win;

public partial class MainWindow : Window
{
    private readonly Preferences settings;
    private LibrarySession? session;
    internal BrowserIntegration Integration { get; } = new();
    private PeerDevice[] discovered = [];

    public MainWindow() : this(Preferences.Read()) { Loaded += Start; }

    internal MainWindow(Preferences preferences)
    {
        settings = preferences;
        InitializeComponent();
        settings.PropertyChanged += (_, e) =>
        {
            if (e.PropertyName == nameof(Preferences.BrowserEnabled)) Integration.SetEnabled(settings.BrowserEnabled);
        };
        settings.SaveFailed += message => MessageBox.Show("无法保存偏好设置。" + message, "hawk-win");
        Width = Math.Min(Width, SystemParameters.WorkArea.Width);
        Height = Math.Min(Height, SystemParameters.WorkArea.Height);
        Closing += HandleClose;
        StateChanged += (_, _) =>
        {
            if (WindowState != WindowState.Minimized) restoreState = WindowState;
        };
    }

    private void Start(object sender, RoutedEventArgs e)
    {
        Loaded -= Start;
        InitializeTray();
        OpenLast(Environment.GetCommandLineArgs().ElementAtOrDefault(1));
    }

    internal void OpenLast(string? path = null)
    {
        Integration.SetEnabled(settings.BrowserEnabled);
        path ??= settings.LastLibrary;
        if (!string.IsNullOrEmpty(path)) OpenLocal(path);
        else if (settings.LastPeer is { } saved) Reconnect(saved);
        else Reset();
    }

    private async void MigrateCache(string target)
    {
        if (session?.Root is not { } root) return;
        var source = settings.CacheParent ?? CacheStorage.Default;
        Integration.SetTarget(null);
        session.Dispose();
        session = null;
        Workspace.Content = null;
        Welcome.Visibility = Loading.Visibility = Visibility.Visible;
        Picker.Visibility = Peer.Visibility = Visibility.Collapsed;
        Loading.IsEnabled = false;
        Progress.IsIndeterminate = true;
        Phase.Text = "正在迁移缩略图缓存…";
        try
        {
            var copied = await Task.Run(() => CacheStorage.Copy(source, target));
            settings.CacheParent = target == CacheStorage.Default ? null : target;
            settings.Flush();
            if (settings.SaveStatus == "已自动保存") await Task.Run(() => CacheStorage.RemoveOriginals(copied));
        }
        catch (Exception ex) { MessageBox.Show(this, ex.Message, "缓存迁移未全部完成"); }
        finally { Loading.IsEnabled = true; OpenLocal(root); }
    }

    private void CloseSession(object sender, EventArgs e)
    {
        pairing?.Cancel();
        Integration.Dispose();
        DisposeTray();
        session?.Dispose();
        session = null;
    }

    private void Reset(string error = "")
    {
        pairing?.Cancel();
        Integration.SetTarget(null);
        session?.Dispose();
        session = null;
        Workspace.Content = null;
        Title = "hawk-win";
        Welcome.Visibility = Picker.Visibility = Visibility.Visible;
        Peer.Visibility = Loading.Visibility = Visibility.Collapsed;
        ErrorMessage.Text = error;
        AccessKey.Clear();
        Recent.ItemsSource = settings.History;
        KnownPeers.ItemsSource = settings.SavedPeers;
        Scan(this, new RoutedEventArgs());
        RecentPanel.Visibility = settings.History.Length > 0 ? Visibility.Visible : Visibility.Collapsed;
    }

    private async void Scan(object sender, RoutedEventArgs e)
    {
        if (!ScanButton.IsEnabled) return;
        ScanButton.IsEnabled = false;
        ScanStatus.Visibility = Visibility.Visible;
        ScanStatus.Text = "正在查找局域网设备…";
        discovered = [];
        Peers.ItemsSource = null;
        try
        {
            discovered = await Discovery.Find();
            ShowDevices();
        }
        catch (Exception error) when (error is System.Net.Sockets.SocketException or System.Net.NetworkInformation.NetworkInformationException) { ScanStatus.Text = "设备扫描失败，可手动输入地址连接"; }
        finally { ScanButton.IsEnabled = true; }
    }

    private void ShowDevices()
    {
        KnownPeers.ItemsSource = settings.SavedPeers;
        Peers.ItemsSource = discovered.Where(peer => !settings.SavedPeers.Any(saved => saved.Id == peer.Id)).ToArray();
        ScanStatus.Text = "暂未发现局域网设备";
        ScanStatus.Visibility = KnownPeers.HasItems || Peers.HasItems ? Visibility.Collapsed : Visibility.Visible;
    }

    private void ForgetDevice(object sender, RoutedEventArgs e)
    {
        var saved = (SavedPeer)((Button)sender).DataContext;
        if (MessageBox.Show(this, $"忘记「{saved.Label}」？下次连接时需要重新输入访问密钥。", "hawk-win",
            MessageBoxButton.YesNo, MessageBoxImage.Question, MessageBoxResult.No) != MessageBoxResult.Yes) return;
        settings.ForgetPeer(saved.Id);
        ShowDevices();
    }

    private void OpenSavedDevice(object sender, RoutedEventArgs e) => Reconnect((SavedPeer)((Button)sender).DataContext);

    private void Reconnect(SavedPeer saved)
    {
        Address.Text = saved.Address;
        KeepConnection.IsChecked = true;
        Open(saved.Connect, remote: true, saved);
    }

    private void UsePeer(object sender, RoutedEventArgs e)
    {
        ShowPeer(sender, e);
        Address.Text = ((PeerDevice)((Button)sender).DataContext).Address;
        AccessKey.Focus();
    }

    private void Back(object sender, RoutedEventArgs e) => Reset();

    private void ShowPeer(object sender, RoutedEventArgs e)
    {
        ErrorMessage.Text = "";
        Picker.Visibility = Visibility.Collapsed;
        Peer.Visibility = Visibility.Visible;
        Address.Focus();
    }

    private void AddressKey(object sender, KeyEventArgs e)
    {
        if (e.Key != Key.Enter) return;
        e.Handled = true;
        AccessKey.Focus();
    }

    private void OpenPeer(object sender, RoutedEventArgs e) => Open(() => LibrarySession.Connect(Address.Text, AccessKey.Password), remote: true);

    private void PickLocal(object sender, RoutedEventArgs e)
    {
        var dialog = new OpenFolderDialog { Title = "选择素材库目录" };
        if (dialog.ShowDialog(this) == true) OpenLocal(dialog.FolderName);
    }

    private void OpenRecent(object sender, RoutedEventArgs e) => OpenLocal((string)((Button)sender).DataContext);
    private void OpenLocal(string path) => Open(() => LibrarySession.OpenLocal(path, Preferences.DirectoryPath, settings.ApiPort, settings.CacheParent));
    private void RemoveRecent(object sender, RoutedEventArgs e)
    {
        settings.ForgetLibrary((string)((Button)sender).DataContext);
        Recent.ItemsSource = settings.History;
        if (!Recent.HasItems) RecentPanel.Visibility = Visibility.Collapsed;
    }

    private async void Open(Func<LibrarySession> create, bool remote = false, SavedPeer? saved = null)
    {
        if (session != null) return;
        Picker.Visibility = Peer.Visibility = Visibility.Collapsed;
        Loading.Visibility = Visibility.Visible;
        Progress.IsIndeterminate = true;
        ErrorMessage.Text = "";
        Phase.Text = saved != null ? $"正在重新连接 {saved.Label}…" : remote ? "正在连接设备…" : "正在打开素材库…";
        LibrarySession? current = null;
        try
        {
            session = current = create();
            AccessKey.Clear();
            await current.Ready(state =>
            {
                var phase = state.Phase switch { "scan" => "扫描文件", "hash" => "计算哈希", _ => "构建索引" };
                Progress.IsIndeterminate = !(state.Total > 0);
                Progress.Value = state.Total > 0 ? 100d * (state.Processed ?? 0) / state.Total.Value : 0;
                Phase.Text = $"{phase} · {state.Processed}" + (state.Total > 0 ? $" / {state.Total}" : "");
            });
            current.Token.ThrowIfCancellationRequested();
            var view = new LibraryView(current, settings, Integration);
            Integration.SetTarget(current);
            view.SwitchLibrary += () => { settings.Remember(null); Reset(); };
            view.ConnectRequested += peer => { Reset(); Reconnect(peer); };
            view.OpenRequested += path => { Reset(); OpenLocal(path); };
            view.MigrateRequested += MigrateCache;
            if (current.Local) WatchPairs(current);
            else WatchAddress(current, view);
            Workspace.Content = view;
            Welcome.Visibility = Visibility.Collapsed;
            if (current.Local) settings.Remember(current.Root);
            else if (KeepConnection.IsChecked == true)
            {
                try { settings.RememberPeer(current.SavePeer()); }
                catch (CryptographicException)
                {
                    settings.Remember(null);
                    MessageBox.Show(this, "已连接，但 Windows 无法加密访问密钥。下次启动需要重新连接。", "hawk-win");
                }
            }
            else
            {
                settings.ForgetPeer(current.Peer!.PeerId);
                settings.Remember(null);
            }
        }
        catch (Exception ex)
        {
            if (session != current) return;
            if (!remote && settings.ApiPort != 0 && ex is System.Net.Sockets.SocketException &&
                MessageBox.Show(this, "本地 API 端口不可用。改用自动分配并重试？", "hawk-win", MessageBoxButton.YesNo) == MessageBoxResult.Yes)
            {
                settings.ApiPort = 0;
                Reset();
                Open(create);
                return;
            }
            if (saved != null && current != null && await Rediscover(current, saved)) return;
            if (session != current) return;
            Reset();
            var credentialsNeeded = ex is CryptographicException ||
                ex is HttpRequestException { StatusCode: System.Net.HttpStatusCode.Unauthorized or System.Net.HttpStatusCode.Forbidden };
            if (remote && (saved == null || credentialsNeeded))
            {
                ShowPeer(this, new RoutedEventArgs());
                AccessKey.Focus();
            }
            ErrorMessage.Text = ex switch
            {
                CryptographicException => "当前 Windows 用户无法解密已保存的密钥，请重新输入。",
                _ when credentialsNeeded => "访问密钥无效或已被撤销，请重新输入。",
                OperationCanceledException => "连接超时，请检查设备和地址。",
                _ when saved != null => $"无法重新连接 {saved.Label}，可从已保存设备重试。{ex.Message}",
                _ => ex.Message
            };
        }
    }
}
