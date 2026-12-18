using System.Windows;
using System.Windows.Input;
using System.Windows.Controls;
using System.Diagnostics;
using System.Windows.Media.Imaging;
using Hawk.Win.Core;

namespace Hawk.Win;

public partial class PreviewOverlay : System.Windows.Controls.UserControl
{
    private readonly LibrarySession session;
    private readonly Asset[] items;
    private CancellationTokenSource? loading;
    private double zoom = 1;
    private bool fit = true;
    private Point dragStart;
    private Vector scrollStart;
    internal int Index { get; private set; }

    internal PreviewOverlay(LibrarySession session, Asset[] items, int index)
    {
        InitializeComponent();
        this.session = session;
        this.items = items;
        Index = index;
    }

    internal bool InTrash { get; set; }
    internal bool AllowEdit { get; set; }
    internal event Action<Asset>? ExportRequested;
    private bool pinching;

    private void StartTouch(object sender, ManipulationStartingEventArgs e)
    {
        pinching = false;
        e.ManipulationContainer = Viewport;
        e.Mode = ManipulationModes.Translate | ManipulationModes.Scale;
        e.Handled = true;
    }

    private void TouchDelta(object sender, ManipulationDeltaEventArgs e)
    {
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
        var distance = e.TotalManipulation.Translation;
        if (fit && !pinching && Math.Abs(distance.X) > Math.Max(60, Math.Abs(distance.Y))) ShowItem(Index - Math.Sign(distance.X));
        e.Handled = true;
    }

    private void OnMenu(object sender, MouseButtonEventArgs e)
    {
        var asset = items[Index];
        var menu = new ContextMenu();
        void Add(string title, Action action)
        {
            var option = new MenuItem { Header = title };
            option.Click += (_, _) => { try { action(); } catch (Exception error) { Status.Text = error.Message; } };
            menu.Items.Add(option);
        }
        Add("复制图片", () => CopyClick(sender, e));
        Add("图片另存为…", () => ExportRequested?.Invoke(asset));
        Add("复制文件路径", () => Clipboard.SetText(session.Root == null ? asset.Path : Path.GetFullPath(asset.Path, session.Root)));
        if (session.Root != null && !InTrash) Add("在资源管理器中显示", () => Process.Start(new ProcessStartInfo("explorer.exe", $"/select,\"{Path.GetFullPath(asset.Path, session.Root)}\"")));
        if (Edit.IsVisible) Add("编辑图片…", () => EditClick(sender, e));
        if (AllowEdit) Add(InTrash ? "还原" : "移入回收站", () => { Close(); TrashRequested?.Invoke(asset); });
        menu.IsOpen = true;
        e.Handled = true;
    }
    internal event Action<Asset>? EditRequested;
    internal event Action<Asset>? TrashRequested;
    internal event Action? Dismissed;

    private void EditClick(object sender, RoutedEventArgs e) { Close(); EditRequested?.Invoke(items[Index]); }
    private void CopyClick(object sender, RoutedEventArgs e)
    {
        if (Photo.Source is not BitmapSource source) return;
        try { Clipboard.SetImage(source); Copy.Content = "已复制"; }
        catch (Exception ex) { Status.Text = ex.Message; }
    }
    private void BeginPreview(object sender, RoutedEventArgs e) { Focus(); ShowItem(Index); }
    private void EndPreview(object sender, RoutedEventArgs e) => loading?.Cancel();
    private void Close() => Dismissed?.Invoke();

    private async void ShowItem(int index)
    {
        if (index < 0 || index >= items.Length) return;
        loading?.Cancel();
        using var request = CancellationTokenSource.CreateLinkedTokenSource(session.Token);
        loading = request;
        Index = index;
        var item = items[index];
        Edit.Visibility = AllowEdit && !InTrash && Images.Editable(item.Path) ? Visibility.Visible : Visibility.Collapsed;
        Copy.Content = "复制";
        Counter.ToolTip = item.FileName;
        Counter.Text = $"{index + 1} / {items.Length}";
        Previous.IsEnabled = index > 0;
        Next.IsEnabled = index < items.Length - 1;
        Photo.Source = null;
        Scale.Visibility = Visibility.Collapsed;
        Status.Text = "正在加载原图…";
        try
        {
            var image = await session.Images.Load(item.Id, true, request.Token);
            request.Token.ThrowIfCancellationRequested();
            Photo.Source = image;
            Status.Text = "";
            Fit();
        }
        catch (Exception e)
        {
            if (!request.IsCancellationRequested) Status.Text = $"无法预览该文件。{e.Message}";
        }
        finally { if (loading == request) loading = null; }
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
        e.Handled = true;
        Magnify(e.Delta > 0 ? 1.15 : 1 / 1.15, e.GetPosition(Viewport));
    }

    private void Grab(object sender, MouseButtonEventArgs e)
    {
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
        if (!Viewport.IsMouseCaptured) return;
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
        switch (e.Key)
        {
            case Key.C when Keyboard.Modifiers == ModifierKeys.Control: CopyClick(sender, e); break;
            case Key.Delete or Key.Back when AllowEdit && !e.IsRepeat: Close(); TrashRequested?.Invoke(items[Index]); break;
            case Key.Left: ShowItem(Index - 1); break;
            case Key.Right: ShowItem(Index + 1); break;
            case Key.Escape or Key.Space: Close(); break;
            default: return;
        }
        e.Handled = true;
    }
}
