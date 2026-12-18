using System.ComponentModel;
using System.Windows;
using Hawk.Win.Core;
using Forms = System.Windows.Forms;

namespace Hawk.Win;

public partial class MainWindow
{
    private Forms.NotifyIcon? tray;
    private WindowState restoreState = WindowState.Normal;
    private bool exiting;
    private string? updateStage;

    internal void RestartForUpdate(string stage)
    {
        updateStage = stage;
        try { ExitApplication(); }
        finally { updateStage = null; }
    }

    private void InitializeTray()
    {
        using var icon = Application.GetResourceStream(new Uri("/hawk;component/icon.ico", UriKind.Relative)).Stream;
        var menu = new Forms.ContextMenuStrip();
        menu.Items.Add("打开 hawk-win", null, (_, _) => RestoreWindow());
        var hide = menu.Items.Add("收起到托盘", null, (_, _) => Hide());
        menu.Opening += (_, _) => hide.Enabled = IsVisible;
        menu.Items.Add(new Forms.ToolStripSeparator());
        menu.Items.Add("退出", null, (_, _) => ExitApplication());
        tray = new Forms.NotifyIcon
        {
            Icon = new System.Drawing.Icon(icon),
            Text = "hawk-win",
            ContextMenuStrip = menu,
            Visible = true
        };
        tray.MouseClick += (_, e) =>
        {
            if (e.Button == Forms.MouseButtons.Left) RestoreWindow();
        };
    }

    private void HandleClose(object? sender, CancelEventArgs e)
    {
        settings.Flush();
        if (!exiting && settings.CloseAction != CloseAction.Exit)
        {
            e.Cancel = true;
            // 先让 WPF 结束本次关闭，再改变窗口状态。后台保留当前会话和 daemon。
            Dispatcher.InvokeAsync(() =>
            {
                if (settings.CloseAction == CloseAction.Taskbar) WindowState = WindowState.Minimized;
                else Hide();
            });
            return;
        }
        if (Workspace.Content is LibraryView view && !view.ConfirmDiscard()) { e.Cancel = true; return; }
        if (updateStage != null)
        {
            try { Updates.Install(updateStage); }
            catch (Exception error) { e.Cancel = true; MessageBox.Show(this, error.Message, "无法安装更新"); }
        }
    }

    internal void RestoreWindow()
    {
        if (WindowState == WindowState.Minimized) WindowState = restoreState;
        if (!IsVisible) Show();
        Activate();
    }

    internal void ExitApplication()
    {
        if (Workspace.Content is LibraryView view && view.Editor.HasChanges) RestoreWindow();
        exiting = true;
        try { Close(); }
        finally { exiting = false; }
    }

    private void DisposeTray()
    {
        if (tray == null) return;
        tray.Visible = false;
        tray.ContextMenuStrip?.Dispose();
        tray.Icon?.Dispose();
        tray.Dispose();
        tray = null;
    }
}
