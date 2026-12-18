using System.Windows;
using Hawk.Win.Core;

namespace Hawk.Win;

public partial class MainWindow
{
    private CancellationTokenSource? pairing;

    private async void Pair(object sender, RoutedEventArgs e)
    {
        if (pairing != null || session != null) return;
        using var request = new CancellationTokenSource();
        pairing = request;
        Peer.Visibility = Visibility.Collapsed;
        Loading.Visibility = Visibility.Visible;
        Phase.Text = "等待对方同意配对…";
        Progress.IsIndeterminate = true;
        ErrorMessage.Text = "";
        try
        {
            var saved = await Pairing.Request(Address.Text, request.Token);
            if (!request.IsCancellationRequested) Open(saved.Connect, true, saved);
        }
        catch (Exception error)
        {
            if (request.IsCancellationRequested) return;
            Loading.Visibility = Visibility.Collapsed;
            Peer.Visibility = Visibility.Visible;
            ErrorMessage.Text = error is OperationCanceledException ? "配对已超时" : error.Message;
        }
        finally { pairing = null; }
    }

    private async void WatchPairs(LibrarySession current)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(3));
        try
        {
            while (await timer.WaitForNextTickAsync(current.Token))
            {
                if (!IsVisible || WindowState == WindowState.Minimized) continue;
                try
                {
                    var pending = await current.Api.Get<PairRequests>(Pairing.Requests, current.Token);
                    foreach (var pair in pending.Requests)
                    {
                        if (current != session) return;
                        var allow = MessageBox.Show(this, $"「{pair.ClientName}」申请配对。允许该设备读写当前素材库？仅批准你刚刚发起的请求。", "局域网配对",
                            MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No) == MessageBoxResult.Yes;
                        var result = await current.Api.Post<PairDecision>($"{Pairing.Requests}/{Uri.EscapeDataString(pair.Id)}/decision", new { allow }, current.Token);
                        if (allow && result is { Status: "approved", Peer: { } peer })
                        {
                            var info = new PeerInfo(peer.Id, peer.Name, peer.LibraryName, 3);
                            settings.RememberPeer(SavedPeer.Create(info, LibrarySession.PeerAddress(peer.Url), peer.PeerKey), false);
                        }
                    }
                }
                catch (Exception error) when (error is HttpRequestException or IOException or OperationCanceledException) { }
                catch (Exception error) { if (!current.Token.IsCancellationRequested) MessageBox.Show(this, error.Message, "配对失败"); }
            }
        }
        catch (OperationCanceledException) { }
    }

    private async void WatchAddress(LibrarySession current, LibraryView view)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(10));
        try
        {
            while (await timer.WaitForNextTickAsync(current.Token))
            {
                if (settings.LastPeer is not { } saved || current.Peer?.PeerId != saved.Id || view.Network.Visibility != Visibility.Visible || !IsVisible) continue;
                if (await Rediscover(current, saved, view)) return;
            }
        }
        catch (OperationCanceledException) { }
    }

    private async Task<bool> Rediscover(LibrarySession current, SavedPeer saved, LibraryView? view = null)
    {
        try
        {
            var next = (await Discovery.Find()).FirstOrDefault(p => p.Id == saved.Id && p.Address != saved.Address);
            if (current != session || next == null || current.Address == new Uri(next.Address)) return false;
            // UDP 广播没有身份认证，不能仅凭设备 ID 把保存的密钥发往新地址。
            if (MessageBox.Show(this, $"发现「{saved.Label}」的新地址 {next.Address}。核对地址后使用已保存的密钥重连？", "设备地址变更",
                MessageBoxButton.YesNo, MessageBoxImage.Warning, MessageBoxResult.No) != MessageBoxResult.Yes || view?.ConfirmDiscard() == false) return false;
            Reset();
            Open(() => saved.ConnectAt(next.Address), true, saved);
            return true;
        }
        catch (Exception error) when (error is System.Net.Sockets.SocketException or System.Net.NetworkInformation.NetworkInformationException) { return false; }
    }
}
