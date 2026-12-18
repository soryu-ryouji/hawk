using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Threading;
using Hawk.Win.Core;

namespace Hawk.Win;

public partial class Gallery
{
    private record Gesture(Point Start, double Offset, int Index, bool Collapse, ModifierKeys Keys);
    private Gesture? gesture;
    private HashSet<int>? pending;
    private DispatcherTimer? autoScroll;
    internal bool Selecting => gesture != null;
    internal event Action<Asset[]>? DragAssets;

    private void Click(object sender, MouseButtonEventArgs e)
    {
        if (Items.Length == 0 || e.OriginalSource is not FrameworkElement source) return;
        for (DependencyObject? node = source; node != null && node != this; node = VisualTreeHelper.GetParent(node))
            if (node is ScrollBar) return;
        var index = source.DataContext is Tile tile ? tile.Index : -1;
        e.Handled = true;
        Focus();
        var keys = Keyboard.Modifiers;
        // 在选中项上按下不立刻清空多选。只有没有发生拖动的普通单击才收缩选区。
        bool collapse = keys == ModifierKeys.None && selection.Indices.Contains(index);
        if (index >= 0 && !collapse && !Select(index, keys)) return;
        if (index >= 0 && e.ClickCount == 2)
        {
            Preview?.Invoke(index);
            return;
        }
        if (index >= 0 && !selection.Indices.Contains(index)) return;
        if (Rows.CaptureMouse()) gesture = new(e.GetPosition(this), scrollOffset, index, collapse, keys);
    }

    private void PointerMove(object sender, MouseEventArgs e)
    {
        if (gesture is not { } down) return;
        if (e.LeftButton != MouseButtonState.Pressed) { EndGesture(false); return; }
        var delta = e.GetPosition(this) - down.Start;
        if (Math.Abs(delta.X) < SystemParameters.MinimumHorizontalDragDistance &&
            Math.Abs(delta.Y) < SystemParameters.MinimumVerticalDragDistance && pending == null) return;
        if (down.Index >= 0)
        {
            EndGesture(false);
            DragAssets?.Invoke(Selection);
            return;
        }
        if (autoScroll == null)
        {
            autoScroll = new() { Interval = TimeSpan.FromMilliseconds(30) };
            autoScroll.Tick += (_, _) => UpdateMarquee(true);
        }
        autoScroll.Start();
        UpdateMarquee(false);
    }

    private void UpdateMarquee(bool scroll)
    {
        if (gesture is not { } down) return;
        var current = Mouse.GetPosition(this);
        if (scroll && (current.Y < 25 || current.Y > ActualHeight - 25))
        {
            viewer?.ScrollToVerticalOffset(scrollOffset + (current.Y < 25 ? -24 : 24));
        }
        var box = new Rect(new Point(down.Start.X, down.Start.Y + down.Offset - scrollOffset), current);
        Canvas.SetLeft(Marquee, box.Left);
        Canvas.SetTop(Marquee, box.Top);
        Marquee.Width = box.Width;
        Marquee.Height = box.Height;
        Marquee.Visibility = Visibility.Visible;
        var toggle = down.Keys.HasFlag(ModifierKeys.Control);
        HashSet<int> next = toggle || down.Keys.HasFlag(ModifierKeys.Shift) ? [.. selection.Indices] : [];
        double y = Rows.Margin.Top + 3 - scrollOffset;
        foreach (var row in rows)
        {
            if (y > box.Bottom) break;
            if (y + row[0].Height + RowLayout.RowExtra >= box.Top)
            {
                double x = Rows.Margin.Left + 3;
                foreach (var tile in row)
                {
                    if (box.IntersectsWith(new Rect(x, y, tile.Width + 4, tile.Height + 58)) && !next.Add(tile.Index) && toggle)
                        next.Remove(tile.Index);
                    x += tile.Width + 10;
                }
            }
            y += row[0].Height + RowLayout.RowExtra;
        }
        foreach (var i in pending ?? selection.Indices) if (!next.Contains(i)) tiles[i].Selected = false;
        foreach (var i in next) tiles[i].Selected = true;
        pending = next;
    }

    private void PointerUp(object sender, MouseButtonEventArgs e) => EndGesture(true);
    private void LostCapture(object sender, MouseEventArgs e) { if (e.OriginalSource == Rows) EndGesture(false); }

    private void EndGesture(bool commit)
    {
        if (gesture is not { } down) return;
        gesture = null;
        autoScroll?.Stop();
        Marquee.Visibility = Visibility.Collapsed;
        Rows.ReleaseMouseCapture();
        var result = pending;
        pending = null;
        if (result == null)
        {
            if (commit && (down.Index < 0 || down.Collapse && selection.Indices.Count > 1)) Select(down.Index);
            return;
        }
        if (commit && BeforeSelection?.Invoke() != false)
        {
            selection.Replace(result);
            SelectionChanged?.Invoke();
        }
        else foreach (var tile in tiles) tile.Selected = selection.Indices.Contains(tile.Index);
    }
}
