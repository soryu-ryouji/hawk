using System.Windows;
using System.Windows.Controls;
using Hawk.Win.Core;

namespace Hawk.Win;

public partial class LibraryView
{
    private async void CheckForUpdate()
    {
        try
        {
            var channel = settings.UpdateChannel;
            var update = await Updates.Check(channel, session.Token);
            if (update != null && settings.UpdateChannel == channel) ShowMessage($"发现新版本 {update.Version}，请在设置 → 更新中查看。");
        }
        catch (Exception error) when (error is not OutOfMemoryException) { /* 手动检查时展示错误。 */ }
    }
}

public partial class SettingsDialog
{
    private UpdateInfo? update;
    private CancellationTokenSource? download;

    private void ChangeChannel(object sender, SelectionChangedEventArgs e)
    {
        if (Channel.SelectedValue is not string channel) return;
        preferences.UpdateChannel = channel;
        ResetInstall();
        UpdateStatus.Visibility = Visibility.Collapsed;
        CheckButton.IsEnabled = channel != "off";
    }

    private void ResetInstall()
    {
        update = null;
        InstallButton.Visibility = Visibility.Collapsed;
    }

    private async void CheckUpdate(object sender, RoutedEventArgs e)
    {
        ResetInstall();
        Channel.IsEnabled = CheckButton.IsEnabled = false;
        UpdateStatus.Text = "正在检查…";
        UpdateStatus.Visibility = Visibility.Visible;
        try
        {
            update = await Updates.Check(preferences.UpdateChannel, session.Token);
            UpdateStatus.Text = update == null ? "已是最新版本" : "可用版本 · " + update.Version;
            if (update != null && Updates.Published) InstallButton.Visibility = Visibility.Visible;
            else if (update != null) UpdateStatus.Text += " · 源码运行时请使用发布包更新。";
        }
        catch (Exception error) { UpdateStatus.Text = error.Message; }
        finally { Channel.IsEnabled = CheckButton.IsEnabled = true; }
    }

    private async void InstallUpdate(object sender, RoutedEventArgs e)
    {
        if (download != null) { download.Cancel(); return; }
        if (update == null || !Confirm($"下载 {update.Version}，校验通过后关闭并重新启动 hawk-win？")) return;
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(session.Token);
        download = cts;
        void Cancel(object? _, RoutedEventArgs args) => cts.Cancel();
        Unloaded += Cancel;
        InstallButton.Content = "取消下载";
        Channel.IsEnabled = CheckButton.IsEnabled = false;
        try
        {
            var progress = new Progress<long>(n => { if (download == cts) UpdateStatus.Text = "已下载 " + Asset.FormatSize(n); });
            var stage = await Updates.Download(update, progress, cts.Token);
            if (!cts.IsCancellationRequested && Window.GetWindow(this) is MainWindow window) window.RestartForUpdate(stage);
            else Directory.Delete(stage, true);
        }
        catch (OperationCanceledException) { UpdateStatus.Text = "下载已取消或超时"; }
        catch (Exception error) { UpdateStatus.Text = error.Message; }
        finally
        {
            Unloaded -= Cancel;
            download = null;
            InstallButton.Content = "下载并重启…";
            Channel.IsEnabled = CheckButton.IsEnabled = true;
        }
    }
}
