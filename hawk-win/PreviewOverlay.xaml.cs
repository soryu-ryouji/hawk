using System.Windows;
using System.Windows.Input;
using System.Windows.Controls;
using System.Diagnostics;
using System.Windows.Media.Imaging;
using System.Windows.Threading;
using Hawk.Win.Core;

namespace Hawk.Win;

public partial class PreviewOverlay : System.Windows.Controls.UserControl
{
    private readonly LibrarySession session;
    private readonly Asset[] items;
    private readonly DispatcherTimer positionTimer = new() { Interval = TimeSpan.FromMilliseconds(250) };
    private readonly Stopwatch idle = new();
    private CancellationTokenSource? loading;
    private HawkApi.PlaybackSession? playback;
    private double zoom = 1;
    private bool fit = true;
    private Point dragStart;
    private Vector scrollStart;
    private bool pinching;
    private bool mediaReady, playRequested, playing, syncingSeek;
    private Window? host;
    private bool fullScreen;
    private WindowState restoreState;
    private bool restoreTopmost;
    internal int Index { get; private set; }

    internal PreviewOverlay(LibrarySession session, Asset[] items, int index)
    {
        InitializeComponent();
        this.session = session;
        this.items = items;
        Index = index;
        positionTimer.Tick += PlaybackTick;
    }

    internal bool InTrash { get; set; }
    internal bool AllowEdit { get; set; }
    internal event Action<Asset>? ExportRequested;
    internal event Action<Asset>? EditRequested;
    internal event Action<Asset>? TrashRequested;
    internal event Action? Dismissed;
    private bool IsCurrentVideo => Index >= 0 && Index < items.Length && items[Index].IsVideo;
    private bool IsCurrentImage => Index >= 0 && Index < items.Length && items[Index].IsImage;

    private void StartTouch(object sender, ManipulationStartingEventArgs e)
    {
        if (IsCurrentVideo) return;
        pinching = false;
        e.ManipulationContainer = Viewport;
        e.Mode = ManipulationModes.Translate | ManipulationModes.Scale;
        e.Handled = true;
    }

    private void TouchDelta(object sender, ManipulationDeltaEventArgs e)
    {
        if (IsCurrentVideo) return;
        var delta = e.DeltaManipulation;
        if (Math.Abs(delta.Scale.X - 1) > .001)
        {
            pinching = true;
            Magnify(delta.Scale.X, e.ManipulationOrigin);
        }
        else if (!fit)
        {
            Viewport.ScrollToHorizontalOffset(Viewport.HorizontalOffset - delta.Translation.X);
            Viewport.ScrollToVerticalOffset(Viewport.VerticalOffset - delta.Translation.Y);
        }
        e.Handled = true;
    }

    private void EndTouch(object sender, ManipulationCompletedEventArgs e)
    {
        if (IsCurrentVideo) return;
        var distance = e.TotalManipulation.Translation;
        if (fit && !pinching && Math.Abs(distance.X) > Math.Max(60, Math.Abs(distance.Y))) ShowItem(Index - Math.Sign(distance.X));
        e.Handled = true;
    }

    private void OnMenu(object sender, MouseButtonEventArgs e)
    {
        if (items.Length == 0) return;
        var asset = items[Index];
        var menu = new ContextMenu();
        void Add(string title, Action action)
        {
            var option = new MenuItem { Header = title };
            option.Click += (_, _) => { try { action(); } catch (Exception error) { Status.Text = error.Message; } };
            menu.Items.Add(option);
        }
        if (asset.IsImage) Add("复制图片", () => CopyClick(sender, e));
        Add(asset.IsVideo ? "视频另存为…" : asset.IsImage ? "图片另存为…" : "素材另存为…", () => ExportRequested?.Invoke(asset));
        Add("复制文件路径", () => Clipboard.SetText(session.Root == null ? asset.Path : Path.GetFullPath(asset.Path, session.Root)));
        if (session.Root != null && !InTrash) Add("在资源管理器中显示", () => Process.Start(new ProcessStartInfo("explorer.exe", $"/select,\"{Path.GetFullPath(asset.Path, session.Root)}\"")));
        if (Edit.IsVisible) Add("编辑图片…", () => EditClick(sender, e));
        if (AllowEdit) Add(InTrash ? "还原" : "移入回收站", () => { Close(); TrashRequested?.Invoke(asset); });
        menu.IsOpen = true;
        e.Handled = true;
    }

    private void EditClick(object sender, RoutedEventArgs e)
    {
        if (!IsCurrentImage) return;
        Close();
        EditRequested?.Invoke(items[Index]);
    }

    private void CopyClick(object sender, RoutedEventArgs e)
    {
        if (!IsCurrentImage || Photo.Source is not BitmapSource source) return;
        try { Clipboard.SetImage(source); Copy.Content = "已复制"; }
        catch (Exception ex) { Status.Text = ex.Message; }
    }

    private void BeginPreview(object sender, RoutedEventArgs e)
    {
        Focus();
        host = Window.GetWindow(this);
        if (host != null) host.Deactivated += HostDeactivated;
        ShowItem(Index);
    }

    private void EndPreview(object sender, RoutedEventArgs e)
    {
        loading?.Cancel();
        StopPlayback();
        SetFullScreen(false);
        if (host != null) host.Deactivated -= HostDeactivated;
        host = null;
    }

    private void HostDeactivated(object? sender, EventArgs e)
    {
        if (playback != null && playRequested) PauseVideo();
    }

    private void Close()
    {
        loading?.Cancel();
        StopPlayback();
        SetFullScreen(false);
        Dismissed?.Invoke();
    }

    private async void ShowItem(int index)
    {
        if (index < 0 || index >= items.Length) return;
        loading?.Cancel();
        StopPlayback();
        using var request = CancellationTokenSource.CreateLinkedTokenSource(session.Token);
        loading = request;
        Index = index;
        var item = items[index];
        if (!item.IsVideo) SetFullScreen(false);
        Edit.Visibility = item.IsImage && AllowEdit && !InTrash && Images.Editable(item.Path) ? Visibility.Visible : Visibility.Collapsed;
        Copy.Visibility = item.IsImage ? Visibility.Visible : Visibility.Collapsed;
        Copy.Content = "复制";
        Counter.ToolTip = item.FileName;
        Counter.Text = $"{index + 1} / {items.Length}";
        Previous.IsEnabled = index > 0;
        Previous.ToolTip = item.IsVideo ? "上一项" : "上一张";
        Next.IsEnabled = index < items.Length - 1;
        Next.ToolTip = item.IsVideo ? "下一项" : "下一张";
        Photo.Source = null;
        VideoPoster.Source = null;
        Viewport.Visibility = item.IsImage ? Visibility.Visible : Visibility.Collapsed;
        VideoSurface.Visibility = item.IsVideo ? Visibility.Visible : Visibility.Collapsed;
        Scale.Visibility = Visibility.Collapsed;
        Status.Text = item.IsVideo ? "正在打开视频…" : item.IsImage ? "正在加载原图…" : "该类型暂不支持预览。";
        try
        {
            if (item.IsVideo) await ShowVideo(item, request.Token);
            else if (item.IsImage)
            {
                var image = await session.Images.Load(ImageKey.Original(item.Key), request.Token);
                request.Token.ThrowIfCancellationRequested();
                Photo.Source = image;
                Status.Text = "";
                Fit();
            }
        }
        catch (Exception e)
        {
            if (!request.IsCancellationRequested)
            {
                if (item.IsVideo) StopPlayback();
                Status.Text = $"无法预览该文件。{e.Message}";
            }
        }
        finally { if (loading == request) loading = null; }
    }

    private async Task ShowVideo(Asset item, CancellationToken token)
    {
        var poster = LoadPoster(item, token);
        // 短视频首次播放即落盘；大文件保留原来的 Range 播放，不额外下载完整文件。
        if (session.Api.Cache is { Enabled: true, Settings.Videos: true } cache && item.Size is > 0 and <= 16 * 1024 * 1024 &&
            cache.Find(RemoteCache.FileKey(item.Id)) == null) await session.Api.Keep(item.Key, false, token);
        var started = await session.Api.StartPlayback(item.Key, token);
        if (token.IsCancellationRequested)
        {
            _ = ReleasePlayback(started);
            return;
        }
        playback = started;
        playRequested = true;
        PlayPause.Content = "暂停";
        Video.Source = started.Url;
        Video.Play();
        var image = await poster;
        token.ThrowIfCancellationRequested();
        VideoPoster.Source = image;
    }

    private async Task<BitmapSource?> LoadPoster(Asset item, CancellationToken token)
    {
        if (!item.CanThumbnail) return null;
        try { return await session.Images.Load(ImageKey.Thumbnail(item.Id), token); }
        catch (Exception) when (token.IsCancellationRequested) { return null; }
        catch (Exception e) when (e is not OutOfMemoryException) { return null; }
    }

    private void StopPlayback()
    {
        SetPlaying(false);
        var ended = playback;
        playback = null;
        mediaReady = false;
        PlayPause.IsEnabled = false;
        Seek.IsEnabled = false;
        syncingSeek = true;
        Seek.Value = 0;
        syncingSeek = false;
        Position.Text = Duration.Text = "00:00";
        VideoPoster.Visibility = Visibility.Visible;
        if (Video.Source != null)
        {
            Video.Stop();
            Video.Source = null;
        }
        if (ended != null) _ = ReleasePlayback(ended);
    }

    private async Task ReleasePlayback(HawkApi.PlaybackSession ended)
    {
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            await session.Api.DeletePlayback(ended.Ticket, timeout.Token);
        }
        catch (Exception) { /* 释放失败时由服务端滑动过期兜底，不在界面记录完整播放 URL。 */ }
    }

    private void VideoOpened(object sender, RoutedEventArgs e)
    {
        if (playback == null) return;
        mediaReady = true;
        PlayPause.IsEnabled = true;
        VideoPoster.Visibility = Visibility.Collapsed;
        Status.Text = "";
        Seek.IsEnabled = Video.NaturalDuration.HasTimeSpan;
        if (Video.NaturalDuration.HasTimeSpan)
            Seek.Maximum = Math.Max(1, Video.NaturalDuration.TimeSpan.TotalMilliseconds);
        if (playRequested) PlayVideo();
        else PauseVideo();
        UpdateTimeline();
    }

    private void VideoFailed(object sender, ExceptionRoutedEventArgs e)
    {
        if (playback == null) return;
        StopPlayback();
        Status.Text = "无法播放该视频。请确认 Windows 支持此编码。" +
            (string.IsNullOrWhiteSpace(e.ErrorException?.Message) ? "" : e.ErrorException.Message);
    }

    private void VideoEnded(object sender, RoutedEventArgs e)
    {
        if (playback == null) return;
        Video.Stop();
        SetPlaying(false);
        VideoPoster.Visibility = Visibility.Visible;
        UpdateTimeline();
    }

    private void VideoClicked(object sender, MouseButtonEventArgs e)
    {
        if (playback == null) return;
        if (e.ClickCount == 2) SetFullScreen(!fullScreen);
        else ToggleVideo();
        e.Handled = true;
    }

    private void TogglePlay(object sender, RoutedEventArgs e) => ToggleVideo();

    private void ToggleVideo()
    {
        if (playback == null) return;
        if (!mediaReady)
        {
            playRequested = !playRequested;
            PlayPause.Content = playRequested ? "暂停" : "播放";
            if (playRequested) Video.Play();
            else Video.Pause();
        }
        else if (playing) PauseVideo();
        else PlayVideo();
    }

    private void PlayVideo()
    {
        if (playback == null || !mediaReady) return;
        VideoPoster.Visibility = Visibility.Collapsed;
        Video.Play();
        SetPlaying(true);
    }

    private void PauseVideo()
    {
        if (mediaReady) Video.Pause();
        SetPlaying(false);
        UpdateTimeline();
    }

    private void SetPlaying(bool active)
    {
        playing = playRequested = active;
        PlayPause.Content = active ? "暂停" : "播放";
        positionTimer.IsEnabled = active;
        ShowControls();
    }

    private void ShowControls()
    {
        ControlsLayer.Visibility = Visibility.Visible;
        idle.Restart();
    }

    private void OnActivity(object sender, InputEventArgs e)
    {
        if (playing) ShowControls();
    }

    private void PlaybackTick(object? sender, EventArgs e)
    {
        UpdateTimeline();
        if (ControlsLayer.Visibility != Visibility.Visible || idle.ElapsedMilliseconds < 2500 ||
            ControlsLayer.IsMouseOver || ControlsLayer.IsMouseCaptureWithin) return;
        if (ControlsLayer.IsKeyboardFocusWithin)
        {
            if (InputManager.Current.MostRecentInputDevice is KeyboardDevice) return;
            Focus();
        }
        ControlsLayer.Visibility = Visibility.Hidden;
    }

    private void UpdateTimeline()
    {
        if (!mediaReady || !Video.NaturalDuration.HasTimeSpan) return;
        if (!Seek.IsMouseCaptureWithin)
        {
            syncingSeek = true;
            Seek.Value = Math.Clamp(Video.Position.TotalMilliseconds, 0, Seek.Maximum);
            syncingSeek = false;
        }
        Position.Text = Asset.FormatDuration((long)Video.Position.TotalMilliseconds);
        Duration.Text = Asset.FormatDuration((long)Video.NaturalDuration.TimeSpan.TotalMilliseconds);
    }

    private void SeekChanged(object sender, RoutedPropertyChangedEventArgs<double> e)
    {
        if (!syncingSeek) SetPosition(e.NewValue);
    }

    private void SetPosition(double milliseconds)
    {
        if (!mediaReady || playback == null || !Video.NaturalDuration.HasTimeSpan) return;
        try
        {
            Video.Position = TimeSpan.FromMilliseconds(Math.Clamp(milliseconds, 0, Seek.Maximum));
            VideoPoster.Visibility = Visibility.Collapsed;
            Position.Text = Asset.FormatDuration((long)Video.Position.TotalMilliseconds);
        }
        catch (InvalidOperationException)
        {
            Seek.IsEnabled = false;
            Status.Text = "当前视频不支持进度定位。";
        }
    }

    private void VolumeChanged(object sender, RoutedPropertyChangedEventArgs<double> e)
    {
        if (Video != null) Video.Volume = Math.Clamp(e.NewValue, 0, 1);
    }

    private void ToggleFullScreen(object sender, RoutedEventArgs e) => SetFullScreen(!fullScreen);

    private void SetFullScreen(bool enabled)
    {
        if (enabled && !IsCurrentVideo || enabled == fullScreen) return;
        if (enabled)
        {
            host ??= Window.GetWindow(this);
            if (host == null) return;
            restoreState = host.WindowState;
            restoreTopmost = host.Topmost;
            fullScreen = true;
            host.WindowState = WindowState.Maximized;
            host.Topmost = true;
        }
        else
        {
            fullScreen = false;
            if (host is { IsVisible: true })
            {
                host.Topmost = restoreTopmost;
                host.WindowState = restoreState;
            }
        }
        FullScreen.Content = fullScreen ? "退出全屏" : "全屏";
    }

    private void SetZoom(double value, Point? center = null)
    {
        if (Photo.Source is not BitmapSource image) return;
        double w = Viewport.ActualWidth, h = Viewport.ActualHeight;
        var mouse = center ?? new Point(w / 2, h / 2);
        double x = (Viewport.HorizontalOffset + mouse.X - Math.Max(0, (w - Photo.Width) / 2)) / zoom;
        double y = (Viewport.VerticalOffset + mouse.Y - Math.Max(0, (h - Photo.Height) / 2)) / zoom;
        zoom = Math.Clamp(value, .001, 20);
        Photo.Width = image.PixelWidth * zoom;
        Photo.Height = image.PixelHeight * zoom;
        Scale.Content = $"{zoom:P0}";
        Scale.Visibility = fit ? Visibility.Collapsed : Visibility.Visible;
        Viewport.ScrollToHorizontalOffset(fit ? 0 : x * zoom - mouse.X);
        Viewport.ScrollToVerticalOffset(fit ? 0 : y * zoom - mouse.Y);
    }

    private void Fit()
    {
        fit = true;
        if (Photo.Source is BitmapSource image)
            SetZoom(Math.Min(1, Math.Min(Viewport.ActualWidth / image.PixelWidth, Viewport.ActualHeight / image.PixelHeight)));
    }

    private void Magnify(double factor, Point? mouse = null) { fit = false; SetZoom(zoom * factor, mouse); }
    private void ViewportChanged(object sender, SizeChangedEventArgs e) { if (fit) Fit(); }
    private void Fit(object sender, RoutedEventArgs e) => Fit();
    private void ActualSize(object sender, RoutedEventArgs e) { fit = false; SetZoom(1); }
    private void Dismiss(object sender, RoutedEventArgs e) => Close();
    private void GoBack(object sender, RoutedEventArgs e) => ShowItem(Index - 1);
    private void GoNext(object sender, RoutedEventArgs e) => ShowItem(Index + 1);

    private void Wheel(object sender, MouseWheelEventArgs e)
    {
        if (IsCurrentVideo) return;
        e.Handled = true;
        Magnify(e.Delta > 0 ? 1.15 : 1 / 1.15, e.GetPosition(Viewport));
    }

    private void Grab(object sender, MouseButtonEventArgs e)
    {
        if (IsCurrentVideo) return;
        if (e.ClickCount == 2)
        {
            if (fit) ActualSize(sender, e);
            else Fit();
            return;
        }
        dragStart = e.GetPosition(Viewport);
        scrollStart = new Vector(Viewport.HorizontalOffset, Viewport.VerticalOffset);
        Viewport.CaptureMouse();
        Viewport.Cursor = Cursors.Hand;
    }

    private void Pan(object sender, MouseEventArgs e)
    {
        if (IsCurrentVideo || !Viewport.IsMouseCaptured) return;
        var offset = scrollStart + (dragStart - e.GetPosition(Viewport));
        Viewport.ScrollToHorizontalOffset(offset.X);
        Viewport.ScrollToVerticalOffset(offset.Y);
    }

    private void Release(object sender, MouseButtonEventArgs e)
    {
        Viewport.ReleaseMouseCapture();
        Viewport.Cursor = null;
    }

    private void Navigate(object sender, KeyEventArgs e)
    {
        if (items.Length == 0) return;
        var video = IsCurrentVideo;
        if (video)
        {
            ShowControls();
            if (e.Key is Key.Left or Key.Right && (Seek.IsKeyboardFocusWithin || Volume.IsKeyboardFocusWithin)) return;
        }
        switch (e.Key)
        {
            case Key.C when Keyboard.Modifiers == ModifierKeys.Control && IsCurrentImage: CopyClick(sender, e); break;
            case Key.Delete or Key.Back when AllowEdit && !e.IsRepeat: Close(); TrashRequested?.Invoke(items[Index]); break;
            case Key.Left: ShowItem(Index - 1); break;
            case Key.Right: ShowItem(Index + 1); break;
            case Key.Escape:
                if (fullScreen) SetFullScreen(false);
                else Close();
                break;
            case Key.Space: Close(); break;
            case Key.F when video: SetFullScreen(!fullScreen); break;
            default: return;
        }
        e.Handled = true;
    }
}
