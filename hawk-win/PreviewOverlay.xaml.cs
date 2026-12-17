using System.Windows;
using System.Windows.Input;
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

    internal event Action? Dismissed;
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
            case Key.Left: ShowItem(Index - 1); break;
            case Key.Right: ShowItem(Index + 1); break;
            case Key.Escape or Key.Space: Close(); break;
            default: return;
        }
        e.Handled = true;
    }
}
