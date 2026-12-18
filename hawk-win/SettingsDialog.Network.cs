using System.Diagnostics;
using System.Windows;
using System.Windows.Controls;
using Hawk.Win.Core;

namespace Hawk.Win;

public partial class SettingsDialog
{
    private CancellationTokenSource? pairing;
    private static Button Option(string label, Action action)
    {
        var button = new Button { Content = label, Margin = new Thickness(4, 0, 0, 0) };
        button.Click += (_, _) => action();
        return button;
    }

    private static DockPanel Row(string label, params Button[] buttons)
    {
        var row = new DockPanel { Margin = new Thickness(0, 6, 0, 2) };
        foreach (var button in buttons.Reverse()) { DockPanel.SetDock(button, Dock.Right); row.Children.Add(button); }
        row.Children.Add(new TextBlock { Text = label, TextTrimming = TextTrimming.CharacterEllipsis, ToolTip = label, VerticalAlignment = VerticalAlignment.Center });
        return row;
    }

    private void RefreshKeys(object sender, RoutedEventArgs e) { HideKey(); LoadLan(); }
    private async void ShowKeys(LanSettings value)
    {
        Keys.Children.Clear();
        try
        {
            var data = await session.Api.Get<ClientList>("app/lan/clients", session.Token);
            if (value != lan) return;
            foreach (var key in value.Keys)
            {
                var status = data.Clients.FirstOrDefault(c => c.KeyId == key.Id);
                var label = key.Label + (status?.Online == true ? " · 在线" : status?.LastSeenMs > 0 ? " · " + DateTimeOffset.FromUnixTimeMilliseconds(status.LastSeenMs).LocalDateTime.ToString("g") : "");
                Keys.Children.Add(Row(label, Option("查看 / 二维码", () => ManageKey(key, false)), Option("撤销", () => ManageKey(key, true))));
            }
        }
        catch (Exception error) { Notify(error.Message, true); }
    }

    private async void ManageKey(DeviceKey key, bool revoke)
    {
        var path = Pairing.Keys + "/" + Uri.EscapeDataString(key.Id);
        HideKey();
        try
        {
            if (!revoke) { RevealKey(await session.Api.Get<DeviceKey>(path, session.Token)); return; }
            if (!Confirm($"撤销「{key.Label}」？使用此密钥的设备将失去访问权限。")) return;
            await session.Api.Delete(path, session.Token);
            LoadLan();
        }
        catch (Exception error) { Notify(error.Message, true); }
    }

    private async void CreateKey(object sender, RoutedEventArgs e)
    {
        var label = KeyLabel.Text.Trim();
        var secret = CustomKey.Password.Trim();
        if (label.Length == 0 || secret.Length is > 0 and < 12) { Notify("请输入设备名；自定义密钥至少 12 个字符。", true); return; }
        Sharing.IsEnabled = false;
        try
        {
            var key = await session.Api.Post<DeviceKey>(Pairing.Keys, new { label, access_key = secret }, session.Token);
            CustomKey.Clear();
            LoadLan();
            RevealKey(key);
        }
        catch (Exception error) { Notify(error.Message, true); }
        finally { Sharing.IsEnabled = true; }
    }

    private void RevealKey(DeviceKey key)
    {
        if (!IsLoaded || !Network.IsVisible) return;
        Secret.Text = key.AccessKey;
        KeyResult.Visibility = Visibility.Visible;
        Qr.Source = null;
        if (lan?.PeerActive == true) Qr.Source = Images.Decode(Pairing.Qr(lan, key.AccessKey!));
        Qr.Visibility = Qr.Source == null ? Visibility.Collapsed : Visibility.Visible;
        Secret.BringIntoView();
    }

    private void HideKey(object? sender = null, RoutedEventArgs? e = null)
    {
        KeyResult.Visibility = Visibility.Collapsed;
        Secret.Clear();
        CustomKey.Clear();
        Qr.Source = null;
    }

    private void ShowDevices(PeerDevice[] found)
    {
        Devices.Children.Clear();
        foreach (var peer in preferences.SavedPeers)
        {
            var connect = Option("连接", () => ConnectRequested?.Invoke(peer));
            connect.IsEnabled = peer.Id != session.Peer?.PeerId;
            Devices.Children.Add(Row(peer.Label, connect, Option("忘记", () =>
            {
                if (!Confirm($"忘记「{peer.Label}」？")) return;
                preferences.ForgetPeer(peer.Id);
                if (peer.Id == session.Peer?.PeerId) KeepConnection.IsChecked = false;
                ShowDevices(found);
            })));
        }
        foreach (var peer in found.Where(d => d.Id != lan?.PeerId && !preferences.SavedPeers.Any(p => p.Id == d.Id)))
            Devices.Children.Add(Row(peer.Label, Option("选择", () => PeerAddress.Text = peer.Address)));
    }

    private async void ScanDevices(object sender, RoutedEventArgs e)
    {
        try { ShowDevices(await Discovery.Find()); }
        catch (Exception error) { Notify(error.Message, true); }
    }

    private async void Pair(object sender, RoutedEventArgs e)
    {
        if (pairing != null) { pairing.Cancel(); return; }
        if (!Confirm($"向「{PeerAddress.Text}」申请配对？本机开启直连时也会授予对方对本库的读写权限。")) return;
        using var cts = CancellationTokenSource.CreateLinkedTokenSource(session.Token);
        pairing = cts;
        RequestPair.Content = "取消配对";
        Notify("正在等待目标设备确认…");
        try
        {
            var peer = await Pairing.Request(PeerAddress.Text, cts.Token, session);
            preferences.RememberPeer(peer, false);
            ShowDevices([]);
            Notify("已配对，可在设备列表中连接。");
            if (session.Local) LoadLan();
        }
        catch (OperationCanceledException) { Notify("配对已取消或超时"); }
        catch (Exception error) { Notify(error.Message, true); }
        finally { pairing = null; RequestPair.Content = "申请配对"; }
    }

    private async void SpeedTest(object sender, RoutedEventArgs e)
    {
        var timer = Stopwatch.StartNew();
        try { await session.Api.Get<AppInfo>("app/info", session.Token); Notify($"当前连接延时：{timer.ElapsedMilliseconds} ms"); }
        catch (Exception error) { Notify(error.Message, true); }
    }

    private bool Confirm(string message) => MessageBox.Show(Window.GetWindow(this), message, "hawk-win", MessageBoxButton.YesNo,
        MessageBoxImage.Question, MessageBoxResult.No) == MessageBoxResult.Yes;
}
