using System.IO;
using System.Windows;
using System.Windows.Controls;
using Hawk.Win.Core;

namespace Hawk.Win;

public partial class LibraryView
{
    // 只在本次同步 OLE 拖动期间持有快照；不从外部 DataObject 反序列化位置或路径。
    private readonly string dragFormat = $"hawk-win.selection.{Guid.NewGuid():N}";
    private Asset[]? dragging;
    private ListBoxItem? highlighted;
    private long lastScroll;

    internal DataObject DragData(Asset[] items)
    {
        var data = new DataObject(dragFormat, "selection");
        if (session.Root is not { } root) return data;
        var paths = new List<string>();
        foreach (var item in items)
        {
            if (Path.IsPathRooted(item.Path) || item.Path.Contains(':')) return data;
            var file = Path.GetFullPath(item.Path, root);
            var relative = Path.GetRelativePath(root, file);
            if (relative.StartsWith(@"..\") || relative.StartsWith(@".hawk\", StringComparison.OrdinalIgnoreCase) || !File.Exists(file)) return data;
            paths.Add(file);
        }
        data.SetData(DataFormats.FileDrop, paths.ToArray());
        return data;
    }

    private async void StartDrag(Asset[] items)
    {
        if (dragging != null || !session.CanEdit || view.Trash || writing || previewing || modal != null || items.Length == 0) return;
        dragging = items;
        // 仅允许系统复制。库内移动由 Organize 提交给 daemon，不能让资源管理器移走原件。
        DirectoryInfo? export = null;
        try
        {
            var data = DragData(items);
            if (session.Api.Cache is { Enabled: true } && !session.Api.HasUnlockTicket &&
                items.All(item => (item.IsImage || item.IsVideo) && session.Api.Cache.Find(RemoteCache.FileKey(item.Id)) != null))
            {
                var paths = new List<string>();
                export = Directory.CreateTempSubdirectory("hawk-drag-");
                foreach (var item in items)
                {
                    if (item.FileName.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 || item.FileName is "" or "." or "..") break;
                    if (Path.GetExtension(item.FileName).ToLowerInvariant() is not (".jpg" or ".jpeg" or ".png" or ".gif" or ".bmp" or ".webp" or ".avif" or
                        ".tif" or ".tiff" or ".heic" or ".heif" or ".mp4" or ".m4v" or ".mov" or ".webm" or ".mkv" or ".avi" or ".wmv" or ".flv")) break;
                    var file = await session.Api.CachedOriginal(item.Key, session.Token);
                    if (file == null) break;
                    var directory = export.CreateSubdirectory(paths.Count.ToString());
                    var copy = Path.Combine(directory.FullName, item.FileName);
                    await Task.Run(() => File.Copy(file, copy), session.Token);
                    paths.Add(copy);
                }
                if (System.Windows.Input.Mouse.LeftButton != System.Windows.Input.MouseButtonState.Pressed || session.Token.IsCancellationRequested) return;
                if (paths.Count == items.Length) data.SetData(DataFormats.FileDrop, paths.ToArray());
            }
            if (!session.Token.IsCancellationRequested) DragDrop.DoDragDrop(GridView, data, DragDropEffects.Copy);
        }
        catch (Exception error) { ShowMessage(error.Message, true); }
        finally
        {
            dragging = null;
            Highlight(null);
            if (export != null)
            {
                await Task.Delay(TimeSpan.FromMinutes(2));
                try { export.Delete(true); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }
            }
        }
    }

    private void Highlight(ListBoxItem? row)
    {
        if (highlighted == row) return;
        highlighted?.ClearValue(TagProperty);
        highlighted = row;
        if (row != null) row.Tag = "drop";
    }

    private void LeaveFiles(object sender, DragEventArgs e) => Highlight(null);
    private void DragFiles(object sender, DragEventArgs e) => HandleDrag(e, false);
    private void DropFiles(object sender, DragEventArgs e) => HandleDrag(e, true);

    private void HandleDrag(DragEventArgs e, bool drop)
    {
        var internalDrag = dragging != null && e.Data.GetDataPresent(dragFormat, false);
        if (!internalDrag && !e.Data.GetDataPresent(DataFormats.FileDrop)) return;
        e.Handled = true;
        e.Effects = DragAt(e.GetPosition(Navigation), e.AllowedEffects, internalDrag ? dragging : null, e.Data, drop);
    }

    internal DragDropEffects DragAt(Point pos, DragDropEffects allowedEffects, Asset[]? selection, IDataObject data, bool drop)
    {
        var internalDrag = selection != null;
        var sidebar = new Rect(Navigation.RenderSize).Contains(pos);
        var row = sidebar && Navigation.InputHitTest(pos) is DependencyObject hit
            ? ItemsControl.ContainerFromElement(Navigation, hit) as ListBoxItem : null;
        var nav = row?.DataContext as NavRow;
        var target = nav?.Section == Scope.Folder ? new View(Scope.Root, "根目录") : nav?.Target;
        if (target?.Scope is not (Scope.Folder or Scope.Tag or Scope.Category or Scope.Root)) target = null;
        var allowed = !writing && !previewing && modal == null && !view.Trash &&
            (internalDrag ? session.CanEdit && target != null : CanImport && (!sidebar || target != null));
        var effect = allowed ? DragDropEffects.Copy & allowedEffects : DragDropEffects.None;
        Highlight(drop || effect == DragDropEffects.None ? null : row);
        if (!drop && sidebar && Environment.TickCount64 - lastScroll > 100 && Navigation.Items.Count > 0)
        {
            int index = row == null ? -1 : Navigation.ItemContainerGenerator.IndexFromContainer(row);
            if (index >= 0 && (pos.Y < 24 || pos.Y > Navigation.ActualHeight - 24))
            {
                lastScroll = Environment.TickCount64;
                Navigation.ScrollIntoView(Navigation.Items[Math.Clamp(index + (pos.Y < 24 ? -1 : 1), 0, Navigation.Items.Count - 1)]);
            }
        }
        if (!drop || effect == DragDropEffects.None) return effect;
        if (selection != null) Organize(selection, target!);
        else if (data.GetData(DataFormats.FileDrop) is string[] files) Import(files, target ?? view, target?.Scope is Scope.Folder or Scope.Root);
        return effect;
    }

    private void Organize(Asset[] items, View target, bool remove = false)
    {
        if (items.Length == 0 || view.Trash || !session.CanEdit || !ConfirmDiscard()) return;
        var change = BatchChange.For(items, target, remove);
        var action = target.Scope is Scope.Root or Scope.Folder ? "移动到" : remove ? "移除" : "添加到";
        Write(() => change.Apply(session, $"{action}「{target.Name}」"));
    }
}
