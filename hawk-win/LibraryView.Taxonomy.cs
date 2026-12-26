using System.Diagnostics;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using Hawk.Win.Core;

namespace Hawk.Win;

public partial class LibraryView
{
    private void AddEntry(object sender, RoutedEventArgs e) => CreateEntry(((NavRow)((Button)sender).DataContext).Section!.Value, "");

    private void CreateEntry(Scope scope, string parent)
    {
        if (!ConfirmDiscard()) return;
        var title = scope switch { Scope.Folder => "文件夹", Scope.Tag => "标签", _ => "分类" };
        OpenDialog(new("新建" + title, title + "名称" + (parent != "" ? $" · {parent}" : ""), "创建", name => Write(async () =>
        {
            if (scope == Scope.Folder)
            {
                await session.Api.Post<Folder>("folder/create", new { name, parent_path = parent }, session.Token);
                if (parent != "") expandedFolders.Add(parent);
            }
            else await session.Api.Post(scope == Scope.Tag ? "tag/create" : "category/create", new { name }, session.Token);
            if (collapsed.Remove(scope)) settings.Collapsed = [.. collapsed];
            return $"已创建 {name}";
        }), input: true));
    }

    private void RenameEntry(View target)
    {
        if (!ConfirmDiscard()) return;
        var dialog = new DialogHost("重命名", target.Value, "保存", name => Write(async () =>
        {
            var replacement = name;
            if (target.Scope == Scope.Folder)
            {
                replacement = (await session.Api.Post<Folder>("folder/update", new { path = target.Value, name }, session.Token)).Path;
                RenameExpandedFolders(target.Value, replacement);
            }
            else await session.Api.Post($"{target.Kind}/update", new { name = target.Value, new_name = name }, session.Token);
            browser.Rename(target, replacement);
            return $"已重命名为 {name}";
        }), input: true);
        dialog.NameInput.Text = target.Name;
        dialog.NameInput.SelectAll();
        OpenDialog(dialog);
    }

    internal void RenameExpandedFolders(string from, string to)
    {
        foreach (var path in expandedFolders.Where(path => path == from || path.StartsWith(from + '/', StringComparison.Ordinal)).ToArray())
        {
            expandedFolders.Remove(path);
            expandedFolders.Add(to + path[from.Length..]);
        }
    }

    private void DeleteEntry(View target)
    {
        if (!ConfirmDiscard()) return;
        var folder = target.Scope == Scope.Folder;
        OpenDialog(new(folder ? "移入回收站" : "删除分组", folder ? $"将「{target.Value}」及其中的全部内容移入回收站？" :
            $"删除「{target.Name}」并从所有素材上移除该分组？素材文件不受影响。", "确认", _ => Write(async () =>
        {
            await session.Api.Post($"{target.Kind}/delete", folder ? new { path = target.Value } : new { name = target.Value }, session.Token);
            browser.Rename(target, null);
            return folder ? "已移入回收站" : "分组已删除";
        })));
    }

    private void RenameLibrary()
    {
        if (!ConfirmDiscard()) return;
        var dialog = new DialogHost("重命名素材库", "只更改显示名称，不改变文件夹路径。", "保存", name => Write(async () =>
        {
            await session.Api.Rename(name, session.Token);
            return "素材库名称已更新";
        }), input: true);
        dialog.NameInput.Text = LibraryName.Text;
        dialog.NameInput.SelectAll();
        OpenDialog(dialog);
    }

    private void OpenFolder(string path)
    {
        try
        {
            var folder = Path.GetFullPath(path, session.Root!);
            if (!Directory.Exists(folder)) throw new IOException("找不到该文件夹。");
            Process.Start(new ProcessStartInfo(folder) { UseShellExecute = true });
        }
        catch (Exception ex) { ShowMessage(ex.Message, true); }
    }

    private void Maintenance(View target, bool scan)
    {
        if (!ConfirmDiscard()) return;
        Write(async () =>
        {
            if (scan)
            {
                await session.Api.Post("library/rescan", new { path = target.FolderPath }, session.Token);
                return $"正在扫描「{target.Name}」";
            }
            var result = await session.Api.Post<CacheResult>("library/refresh_cache", new { type = target.Kind ?? "library", value = target.Value }, session.Token);
            return $"已提交 {result.Dispatched} 项缓存修复，清理 {result.Removed} 个失效位置";
        });
    }

    private void LockCommands(View target, Catalog catalog, Action<string, Action> add)
    {
        var entry = catalog.Locks.Covering(target);
        if (entry != null)
        {
            if (session.Api.Unlocked(entry)) add("重新锁定", () =>
            {
                if (!ConfirmDiscard()) return;
                session.Api.Relock(entry);
                ResetVisibility();
            });
            else add("解锁…", () => PasswordDialog(entry, "解锁"));
            if (session.Local && entry.Name == target.Value)
            {
                add("修改锁密码…", () => PasswordDialog(entry, "修改锁密码"));
                add("移除锁…", () => PasswordDialog(entry, "移除锁"));
            }
        }
        else if (session.Local) add("设置密码锁…", () => PasswordDialog(new(target.Kind!, target.Value), "设置密码锁"));
    }

    private void UnlockView(object sender, RoutedEventArgs e)
    {
        if (browser.Locked != null) PasswordDialog(browser.Locked, "解锁");
    }

    private void PasswordDialog(Dimension entry, string action)
    {
        if (!ConfirmDiscard()) return;
        var first = new PasswordBox { Height = 30, Padding = new Thickness(5) };
        var second = new PasswordBox { Height = 30, Padding = new Thickness(5) };
        var change = action == "修改锁密码";
        var dialog = new DialogHost(action, $"「{entry.Name}」 · " + (change ? "当前密码" : "密码"), action, _ =>
        {
            var password = first.Password;
            var next = second.Password;
            first.Clear();
            second.Clear();
            Write(async () =>
            {
                if (action == "解锁")
                {
                    if (!await session.Api.Unlock(entry, password, session.Token)) return "已重新锁定";
                }
                else
                {
                    var path = action == "移除锁" ? "lock/remove" : "lock/set";
                    await session.Api.Post(path, new { dimension = entry.DimensionName, entry.Name, password = change ? next : password, old_password = change ? password : null }, session.Token);
                    session.Api.Relock(entry);
                    ResetVisibility();
                }
                return action + "成功";
            });
        });
        dialog.Extra.Children.Add(first);
        if (change)
        {
            dialog.Extra.Children.Add(new TextBlock { Text = "新的全局密码（所有锁定位置同步修改）", Margin = new Thickness(0, 10, 0, 5) });
            dialog.Extra.Children.Add(second);
        }
        if (action == "设置密码锁")
            dialog.Extra.Children.Add(new TextBlock { Text = "所有锁定位置共用一套密码；已有其他锁时，请输入当前内容锁密码。关闭窗口或收起到托盘后会重新锁定。", TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 10, 0, 0) });
        else if (action == "解锁")
            dialog.Extra.Children.Add(new TextBlock { Text = "解锁一次即可查看全部锁定位置。关闭窗口或收起到托盘后会重新锁定。", TextWrapping = TextWrapping.Wrap, Margin = new Thickness(0, 10, 0, 0) });
        dialog.AcceptButton.IsEnabled = false;
        foreach (var box in new[] { first, second })
        {
            box.PasswordChanged += (_, _) => dialog.AcceptButton.IsEnabled = first.Password.Length > 0 && (!change || second.Password.Length > 0);
            box.KeyDown += (_, args) =>
            {
                if (args.Key != Key.Enter) return;
                if (box == first && change) second.Focus();
                else if (dialog.AcceptButton.IsEnabled) dialog.AcceptButton.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                args.Handled = true;
            };
        }
        dialog.FocusOn(first);
        OpenDialog(dialog);
    }

    internal bool PrepareForBackground()
    {
        var unlocked = session.Api.HasUnlockTicket;
        if (unlocked && (!ConfirmDiscard() || modal?.CanClose?.Invoke() == false)) return false;

        // 没有票据也要作废在途解锁，且不能留下填好密码、只需点确定的弹窗。
        session.Api.Relock();
        if (unlocked) ResetVisibility();
        else if (modal?.Extra.Children.OfType<PasswordBox>().Any() == true) modal.Close();
        return true;
    }

    private void ResetVisibility()
    {
        if (previewing && LayoutRoot.Children[^1] is PreviewOverlay overlay)
        {
            LayoutRoot.Children.Remove(overlay);
            previewing = false;
        }
        modal?.Close();
        if (toolbarMenu != null) toolbarMenu.IsOpen = false;
        GridView.ContextMenu!.IsOpen = false;
        GridView.ContextMenu.Items.Clear();
        Notice.Visibility = Visibility.Collapsed;
        totalSize = 0;
        session.Images.Clear();
        filterCounts = null;
        GridView.Show([], false);
        browser.HideLockedPaths();
        if (browser.Catalog is { } catalog) BuildNavigation(catalog);
        Reload(true);
    }
}
