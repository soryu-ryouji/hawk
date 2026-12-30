using System.Windows;
using System.Windows.Controls;
using Hawk.Win.Core;
using Microsoft.Win32;

namespace Hawk.Win;

public partial class LibraryView
{
    private Location? follow;

    // 等当前批次结束再应用 SSE 变更，避免导入期间反复重排网格。
    private async void Write(Func<Task<string>> action)
    {
        if (writing || session.Token.IsCancellationRequested) return;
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
            if (!session.Token.IsCancellationRequested) { ShowMessage(ex.Message, true); refreshTimer.Start(); }
        }
        finally { writing = false; IsEnabled = true; }
    }

    private void Save()
    {
        if (session.CanEdit && !view.Trash && Editor.HasChanges) Write(Editor.SaveChanges);
    }

    private void Trash() => Trash(GridView.Selection);
    private void Trash(Asset[] selected)
    {
        if (selected.Length == 0 || !session.CanEdit || !ConfirmDiscard()) return;
        var restore = view.Trash;
        var verb = restore ? "还原" : "移入回收站";
        var summary = selected.Length == 1 ? $"“{selected[0].Path}”" : $"选中的 {selected.Length} 项";
        if (restore) Apply();
        else OpenDialog(new DialogHost(verb, $"将{summary}移入回收站？", verb, _ => Apply()));

        void Apply() => Write(async () =>
        {
            int completed = 0;
            string? error = null;
            foreach (var item in selected)
            {
                try
                {
                    await session.Api.Post(restore ? "item/restore" : "item/delete", item.Key, session.Token);
                    completed++;
                }
                catch (HttpRequestException e) { error ??= $"{item.FileName}：{e.Message}"; }
            }
            return $"已{verb} {completed} 项" + (error == null ? "" : $"，失败 {selected.Length - completed} 项。{error}");
        });
    }

    private void ClearTrash(object sender, RoutedEventArgs e)
    {
        if (!session.CanEdit || !ConfirmDiscard()) return;
        OpenDialog(new("清空回收站", "永久删除回收站的全部文件（包括未显示的项目）？此操作无法撤销。", "永久删除", _ => Write(async () =>
        {
            await session.Api.Post("trash/clear", new { }, session.Token);
            return "回收站已清空";
        })));
    }

    private static MenuItem Command(string text, Action action)
    {
        var entry = new MenuItem { Header = text };
        entry.Click += (_, _) => action();
        return entry;
    }

    private void OpenGridMenu(object sender, ContextMenuEventArgs e)
    {
        var menu = GridView.ContextMenu!;
        menu.Items.Clear();
        void Add(string label, Action action) => menu.Items.Add(Command(label, action));
        var selected = GridView.Selection;
        if (selected.Length == 1)
        {
            var item = selected[0];
            Add("预览", GridView.OpenPreview);
            if (item.IsImage) Add("复制图片", () => CopyImage(item));
            Add(item.IsVideo ? "视频另存为…" : item.IsImage ? "图片另存为…" : "素材另存为…", () => Export(item));
            if (session.Api.Cache is { Enabled: true } cache && !session.Api.HasUnlockTicket && !view.Trash)
            {
                var pinned = cache.Pinned(item.Id);
                Add(pinned ? "取消常驻此设备" : "始终保留在此设备", async () =>
                {
                    try
                    {
                        if (pinned) cache.Pin(item.Id, false);
                        else if (!await session.Api.Keep(item.Key, true, session.Token)) throw new IOException("无法保存，请检查缓存容量和可用空间。");
                        ShowMessage(pinned ? "已取消常驻" : "已保留在此设备");
                    }
                    catch (Exception error) { ShowMessage(error.Message, true); }
                });
            }
            if (item.IsImage && !view.Trash && session.CanEdit && Images.Editable(item.Path)) Add("编辑图片…", () => EditImage(item));
            if (session.Local && !view.Trash) Add("在资源管理器中显示", Editor.RevealItem);
            if (session.CanEdit && !view.Trash) Add("刷新缩略图", () => RefreshThumbnail(item));
        }
        if (selected.Length > 0 && session.CanEdit && !view.Trash)
        {
            foreach (var (plugin, cmd) in plugins.Commands)
                if (cmd.Scope == "selection" || cmd.Scope == "suggest" && selected.Length == 1)
                    Add($"{plugin.Name} · {cmd.Title}", () => RunCommand(plugin, cmd, selected));
            Add("移动到文件夹…", () => PickTarget(selected, Scope.Folder));
            Add("添加到分类…", () => PickTarget(selected, Scope.Category));
            Add("添加标签…", () => PickTarget(selected, Scope.Tag));
            if (view.Scope is Scope.Category or Scope.Tag) Add("从当前分组移除", () => Organize(selected, view, true));
            Add("设置评分…", () =>
            {
                var picker = new ContextMenu();
                foreach (var star in Enumerable.Range(0, 6).Reverse())
                    picker.Items.Add(Command(star == 0 ? "清除评分" : new string('★', star), () =>
                    {
                        if (ConfirmDiscard()) Write(() => new BatchChange(BatchChange.Unique(selected), Star: star).Apply(session, "评分"));
                    }));
                picker.IsOpen = true;
            });
        }
        if (selected.Length > 0 && session.CanEdit) Add(view.Trash ? "还原" : "移入回收站", Trash);
        if (view.Trash && session.CanEdit) Add("清空回收站…", () => ClearTrash(this, e));
        if (CanImport) Add("导入文件…", () => PickFiles(this, e));
        Add("刷新", () => Reload(true));
    }

    private void PickTarget(Asset[] selected, Scope scope)
    {
        var folder = scope == Scope.Folder;
        var title = folder ? "移动到文件夹" : scope == Scope.Category ? "添加到分类" : "添加标签";
        var options = entries.Where(n => n.Target?.Scope == scope).Select(n => n.Target!).ToList();
        if (folder) options.Insert(0, new(Scope.Root, "根目录"));
        var box = new ComboBox { IsEditable = true, ItemsSource = options, DisplayMemberPath = nameof(View.DisplayName), MinHeight = 30 };
        var dialog = new DialogHost(title, folder ? "选择目标文件夹" : "选择现有分组或输入新名称", "确定", _ =>
        {
            var target = box.SelectedItem as View ?? options.Find(o => o.DisplayName == box.Text.Trim());
            if (target == null && folder) { ShowMessage("请选择现有文件夹。", true); return; }
            var name = box.Text.Trim();
            if (name.Length != 0) Organize(selected, target ?? new View(scope, name, name));
        });
        dialog.Extra.Children.Add(box);
        dialog.FocusOn(box);
        OpenDialog(dialog);
    }

    private bool CanImport => !writing && !previewing && modal == null && session.CanImport && !view.Trash;

    private void PickFiles(object sender, RoutedEventArgs e)
    {
        if (!CanImport) return;
        var picker = new OpenFileDialog
        {
            Title = "导入素材", Multiselect = true,
            Filter = "图片|*.jpg;*.jpeg;*.png;*.gif;*.webp;*.bmp;*.tif;*.tiff;*.avif|所有文件|*.*"
        };
        if (picker.ShowDialog(Window.GetWindow(this)) == true) Import(picker.FileNames, view);
    }

    private void Import(string[] files, View destination, bool structured = false)
    {
        if (!CanImport || !ConfirmDiscard()) return;
        if (session.Local) Apply();
        else OpenDialog(new DialogHost("导入到局域网素材库", $"将选中的 {files.Length} 项（含子文件夹中的文件）上传至「{LibraryName.Text} · {destination.DisplayName}」？", "导入", _ => Apply()));

        void Apply() => Write(async () =>
        {
            ShowMessage("正在收集文件…");
            var plan = await Task.Run(() => ImportPlan.Collect(files, destination, structured, session.Token), session.Token);
            await plan.EnsureFolders(session);
            if (plan.Files.Count == 0) return plan.Directories.Count == 0 ? "没有可导入的文件" : $"已处理 {plan.Directories.Count} 个空目录";
            int added = 0, skipped = 0, failed = 0;
            bool? skip = null;
            string? error = null;
            foreach (var (file, target) in plan.Files)
            {
                session.Token.ThrowIfCancellationRequested();
                Notice.Visibility = Visibility.Visible;
                Notice.Text = $"正在导入 {added + skipped + failed + 1} / {plan.Files.Count} …";
                try
                {
                    var result = await session.Api.Import(file, target, session.Local, session.Token, skip ?? true);
                    if (result.Skipped && skip == null)
                    {
                        var choice = MessageBox.Show(Window.GetWindow(this), $"「{Path.GetFileName(file)}」的内容已在库中。\n是：仍导入副本；否：跳过重复；取消：停止导入。\n选择将用于本批次剩余文件。", "重复素材", MessageBoxButton.YesNoCancel, MessageBoxImage.Question, MessageBoxResult.No);
                        if (choice == MessageBoxResult.Cancel) break;
                        skip = choice == MessageBoxResult.No;
                        if (skip == false) result = await session.Api.Import(file, target, session.Local, session.Token, false);
                    }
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
