using System.Windows;
using System.Windows.Controls;
using Hawk.Win.Core;
using Microsoft.Win32;

namespace Hawk.Win;

public partial class LibraryView
{
    // 等当前批次结束再应用 SSE 变更，避免导入期间反复重排网格。
    private async void Write(Func<Task<string>> action)
    {
        if (writing) return;
        writing = true;
        IsEnabled = false;
        browser.Cancel();
        try
        {
            var message = await action();
            if (session.Token.IsCancellationRequested) return;
            ShowMessage(message);
            Reload(true, true);
        }
        catch (Exception ex)
        {
            if (!session.Token.IsCancellationRequested) ShowMessage(ex.Message, true);
        }
        finally
        {
            writing = false;
            IsEnabled = true;
        }
    }

    private void Save()
    {
        if (session.CanEdit && !view.Trash && Editor.HasChanges) Write(Editor.SaveChanges);
    }

    private void Trash()
    {
        var selected = GridView.Selection;
        if (selected.Length == 0 || !session.CanEdit) return;
        var restore = view.Trash;
        var verb = restore ? "还原" : "移入回收站";
        var summary = selected.Length == 1 ? $"“{selected[0].FileName}”" : $"选中的 {selected.Length} 项";
        if (restore) Apply();
        else OpenDialog(new DialogHost(verb, $"将{summary}移入回收站？", verb, _ => Apply()));

        void Apply() => Write(async () =>
        {
            int completed = 0;
            foreach (var item in selected)
            {
                try
                {
                    await session.Api.Post(restore ? "item/restore" : "item/delete", item.Key, session.Token);
                    completed++;
                }
                catch (HttpRequestException e)
                {
                    Reload(true);
                    throw new IOException($"已{verb} {completed} 项，{item.FileName} 操作失败。{e.Message}");
                }
            }
            return $"已{verb} {completed} 项";
        });
    }

    private bool CanImport => !previewing && modal == null && session.CanImport && !view.Trash;

    private void AddEntry(object sender, RoutedEventArgs e)
    {
        var row = (NavRow)((Button)sender).DataContext;
        if (!ConfirmDiscard()) return;
        var parent = view.FolderPath;
        var label = row.Label + "名称" + (row.Section == Scope.Folder && parent != "" ? $" · {parent}" : "");
        OpenDialog(new DialogHost(row.CreateLabel, label, "创建", name => Write(async () =>
        {
            if (row.Section == Scope.Folder)
                await session.Api.Post<Folder>("folder/create", new { name, parent_path = parent }, session.Token);
            else await session.Api.Post(row.Section == Scope.Tag ? "tag/create" : "category/create", new { name }, session.Token);
            return $"已创建 {name}";
        }), input: true));
    }

    private void OpenGridMenu(object sender, ContextMenuEventArgs e)
    {
        var menu = GridView.ContextMenu!;
        menu.Items.Clear();
        void Add(string label, Action action)
        {
            var entry = new MenuItem { Header = label };
            entry.Click += (_, _) => action();
            menu.Items.Add(entry);
        }
        var selected = GridView.Selection;
        if (selected.Length == 1)
        {
            Add("预览", GridView.OpenPreview);
            if (session.Local) Add("在资源管理器中显示", Editor.RevealItem);
        }
        if (selected.Length > 0 && session.CanEdit) Add(view.Trash ? "还原" : "移入回收站", Trash);
        if (CanImport) Add("导入文件…", () => PickFiles(this, new RoutedEventArgs()));
        Add("刷新", () => Reload(true));
    }

    private void PickFiles(object sender, RoutedEventArgs e)
    {
        if (!CanImport) return;
        var picker = new OpenFileDialog
        {
            Title = "导入素材",
            Multiselect = true,
            Filter = "图片|*.jpg;*.jpeg;*.png;*.gif;*.webp;*.bmp;*.tif;*.tiff;*.avif|所有文件|*.*"
        };
        if (picker.ShowDialog(Window.GetWindow(this)) == true) Import(picker.FileNames);
    }

    private void DragFiles(object sender, DragEventArgs e)
    {
        if (!e.Data.GetDataPresent(DataFormats.FileDrop)) return;
        e.Effects = CanImport ? DragDropEffects.Copy : DragDropEffects.None;
        e.Handled = true;
    }

    private void DropFiles(object sender, DragEventArgs e)
    {
        if (CanImport && e.Data.GetData(DataFormats.FileDrop) is string[] files)
        {
            e.Handled = true;
            Import(files);
        }
    }

    private void Import(string[] files)
    {
        if (!ConfirmDiscard()) return;
        if (files.Any(Directory.Exists)) { ShowMessage("请拖入文件。要浏览整个文件夹，请使用 Ctrl+O 打开素材库。", true); return; }
        var target = view;
        if (session.Local) Apply();
        else OpenDialog(new DialogHost("导入到局域网素材库", $"将 {files.Length} 个文件上传至「{LibraryName.Text}」？", "导入", _ => Apply()));

        void Apply() => Write(async () =>
        {
            int added = 0, skipped = 0, failed = 0;
            string? error = null;
            foreach (var file in files)
            {
                session.Token.ThrowIfCancellationRequested();
                Notice.Visibility = Visibility.Visible;
                Notice.Text = $"正在导入 {added + skipped + failed + 1} / {files.Length} …";
                try
                {
                    var result = await session.Api.Import(file, target, session.Local, session.Token);
                    if (result.Skipped) skipped++;
                    else added++;
                }
                catch (Exception ex) when (ex is HttpRequestException or IOException or UnauthorizedAccessException)
                {
                    failed++;
                    error ??= $"{Path.GetFileName(file)}：{ex.Message}";
                }
            }
            return $"导入 {added} 项，跳过重复 {skipped} 项" + (failed > 0 ? $"，失败 {failed} 项。{error}" : "");
        });
    }
}
