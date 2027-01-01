using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Threading;
using Hawk.Win.Core;

namespace Hawk.Win;

public partial class Gallery : UserControl
{
    private readonly DispatcherTimer layoutTimer = new() { Interval = TimeSpan.FromMilliseconds(90) };
    private List<Tile[]> rows = [];
    private Tile[] tiles = [];
    private readonly Selection selection = new();
    private readonly HashSet<Image> failedPhotos = [];
    internal Func<bool>? BeforeSelection { get; set; }
    private double scrollOffset;
    private double targetHeight = 160;
    internal LibrarySession Session { get; set; } = null!;
    internal Asset[] Items => selection.Items;
    internal Asset[] Selection => selection.Selected;
    internal event Action? SelectionChanged;
    internal event Action<int>? Preview;

    public Gallery()
    {
        InitializeComponent();
        ContextMenu = new ContextMenu();
        PreviewMouseRightButtonDown += (_, e) =>
        {
            if (e.OriginalSource is FrameworkElement { DataContext: Tile tile } && !selection.Indices.Contains(tile.Index) && !Select(tile.Index))
                e.Handled = true;
        };
        layoutTimer.Tick += (_, _) => Layout(true);
    }

    internal void Show(Asset[] items, bool preserve)
    {
        if (preserve && Items.SequenceEqual(items))
        {
            // 生成或修复 WebP 不一定改变列表字段。只重试仍在视口内的失败卡片。
            foreach (var photo in failedPhotos.ToArray()) RequestPhoto(photo);
            return;
        }
        selection.Reset(items, preserve);
        Layout(preserve);
        SelectionChanged?.Invoke();
    }

    internal void SetHeight(double height)
    {
        targetHeight = height;
        ResizeLater();
    }

    private void Resize(object sender, SizeChangedEventArgs e)
    {
        if (e.WidthChanged) ResizeLater();
    }

    private void ResizeLater()
    {
        layoutTimer.Stop();
        layoutTimer.Start();
    }

    private ScrollViewer? viewer;
    private void Scrolled(object sender, ScrollChangedEventArgs e)
    {
        viewer = e.OriginalSource as ScrollViewer;
        scrollOffset = e.VerticalOffset;
    }

    private void Layout(bool preserve)
    {
        layoutTimer.Stop();
        EndGesture(false);
        int visible = -1;
        if (preserve)
        {
            var offset = scrollOffset;
            foreach (var row in rows)
            {
                if (offset < row[0].Height + RowLayout.RowExtra)
                {
                    if (visible < 0) visible = row[0].Index;
                    if (row.FirstOrDefault(t => t.Selected) is { } focused) { visible = focused.Index; break; }
                    if (offset < -ActualHeight) break;
                }
                offset -= row[0].Height + RowLayout.RowExtra;
            }
        }
        rows = RowLayout.Build(Items, Math.Max(120, ActualWidth - 36), targetHeight);
        tiles = rows.SelectMany(r => r).ToArray();
        foreach (var index in selection.Indices) tiles[index].Selected = true;
        Rows.ItemsSource = rows;
        if (rows.Count > 0) Rows.ScrollIntoView(rows[tiles[Math.Clamp(visible, 0, tiles.Length - 1)].Row]);
    }

    internal bool Select(int index, ModifierKeys keys = ModifierKeys.None)
    {
        if (BeforeSelection?.Invoke() == false) return false;
        foreach (var i in selection.Indices) tiles[i].Selected = false;
        selection.Select(index, keys.HasFlag(ModifierKeys.Control), keys.HasFlag(ModifierKeys.Shift));
        foreach (var i in selection.Indices) tiles[i].Selected = true;
        if (index >= 0) Rows.ScrollIntoView(rows[tiles[index].Row]);
        SelectionChanged?.Invoke();
        return true;
    }

    internal void OpenPreview()
    {
        if (selection.Cursor >= 0 && selection.Indices.Contains(selection.Cursor)) Preview?.Invoke(selection.Cursor);
    }

    private void Navigate(object sender, KeyEventArgs e)
    {
        if (gesture != null)
        {
            if (e.Key == Key.Escape) EndGesture(false);
            e.Handled = true;
            return;
        }
        if (tiles.Length == 0) return;
        var i = Math.Max(selection.Cursor, 0);
        var row = tiles[i].Row;
        var column = i - rows[row][0].Index;
        int InRow(int r) => rows[r][Math.Min(rows[r].Length - 1, column)].Index;
        var next = e.Key switch
        {
            Key.Home => 0,
            Key.End => tiles.Length - 1,
            Key.Left => Math.Max(0, i - 1),
            Key.Right => Math.Min(tiles.Length - 1, selection.Cursor + 1),
            Key.Up => InRow(Math.Max(0, row - 1)),
            Key.Down => InRow(Math.Min(rows.Count - 1, row + 1)),
            Key.Escape => -1,
            _ => -2
        };
        if (next != -2) Select(next, Keyboard.Modifiers & ModifierKeys.Shift);
        else if (e.Key is Key.Space or Key.Enter) OpenPreview();
        else if (e.Key == Key.A && Keyboard.Modifiers == ModifierKeys.Control)
        {
            if (BeforeSelection?.Invoke() != false)
            {
                selection.Replace(Enumerable.Range(0, tiles.Length));
                foreach (var tile in tiles) tile.Selected = true;
                SelectionChanged?.Invoke();
            }
        }
        else return;
        e.Handled = true;
    }

    private void ChangePhoto(object sender, DependencyPropertyChangedEventArgs e)
    {
        if (sender is Image { IsLoaded: true } photo) RequestPhoto(photo);
    }

    private void LoadPhoto(object sender, RoutedEventArgs e) => RequestPhoto((Image)sender);
    private void UnloadPhoto(object sender, RoutedEventArgs e) => ClearPhoto((Image)sender);

    private void ClearPhoto(Image photo)
    {
        failedPhotos.Remove(photo);
        (photo.Tag as CancellationTokenSource)?.Cancel();
        photo.Tag = null;
        photo.Source = null;
        photo.ClearValue(ToolTipProperty);
    }

    private async void RequestPhoto(Image photo)
    {
        ClearPhoto(photo);
        if (photo.DataContext is not Tile tile || !tile.Item.CanThumbnail || Session.Token.IsCancellationRequested) return;
        using var request = CancellationTokenSource.CreateLinkedTokenSource(Session.Token);
        photo.Tag = request;
        try
        {
            var image = await Session.Images.Load(ImageKey.Thumbnail(tile.Item.Id), request.Token);
            if (!request.IsCancellationRequested) photo.Source = image;
        }
        catch (Exception ex) when (ex is not OutOfMemoryException)
        {
            if (request.IsCancellationRequested) return;
            failedPhotos.Add(photo);
            photo.ToolTip = tile.Item.IsVideo ? "海报暂不可用，双击播放视频" : "缩略图暂不可用，双击查看原图";
        }
        finally { if (photo.Tag == request) photo.Tag = null; }
    }
}
