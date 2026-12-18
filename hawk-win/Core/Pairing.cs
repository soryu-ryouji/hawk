using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json;
using QRCoder;

namespace Hawk.Win.Core;

internal record DeviceKey(string Id, string Label, string? AccessKey);
internal record LanClient(string KeyId, bool Online, long LastSeenMs);
internal record ClientList(LanClient[] Clients);
internal record PairRequest(string Id, string ClientName);
internal record PairRequests(PairRequest[] Requests);
internal record PairCreated(string RequestId, int ExpiresInSeconds);
internal record PairStatus(string Status, string? AccessKey, string? PeerId, int Protocol);
internal record PairedPeer(string Id, string Name, string LibraryName, string Url, string PeerKey);
internal record PairDecision(string Status, PairedPeer? Peer);

internal static class Pairing
{
    internal const string Keys = "app/lan/device-keys";
    internal const string Requests = "app/lan/pair-requests";
    public static string[] Addresses(int? port) => port is not > 0 ? [] : NetworkInterface.GetAllNetworkInterfaces()
        .Where(n => n.OperationalStatus == OperationalStatus.Up && n.NetworkInterfaceType != NetworkInterfaceType.Loopback)
        .SelectMany(n => n.GetIPProperties().UnicastAddresses).Select(a => a.Address)
        .Where(ip => ip.AddressFamily == AddressFamily.InterNetwork && !IPAddress.IsLoopback(ip))
        .Select(ip => $"http://{ip}:{port}").Distinct().ToArray();

    public static byte[] Qr(LanSettings settings, string accessKey)
    {
        var urls = Addresses(settings.PeerActivePort);
        if (urls.Length == 0) throw new IOException("请先开启设备直连并连接局域网。");
        var json = JsonSerializer.Serialize(new { v = 3, target_library_id = settings.TargetLibraryId, access_key = accessKey, lan_endpoints = urls });
        return PngByteQRCodeHelper.GetQRCode(json, QRCodeGenerator.ECCLevel.M, 6);
    }

    public static async Task<SavedPeer> Request(string address, CancellationToken token, LibrarySession? local = null)
    {
        var endpoint = LibrarySession.PeerAddress(address);
        using var api = new HawkApi(endpoint);
        var peer = await api.Get<PeerInfo>("app/lan/connection-info", token);
        if (peer.Protocol != 3) throw new IOException("对方的配对协议不匹配。");
        DeviceKey? reverseKey = null;
        object? reverse = null;
        try
        {
            if (local?.Local == true)
            {
                var lan = await local.Api.Get<LanSettings>("app/lan", token);
                if (lan.PeerId == peer.PeerId) throw new IOException("不能与当前设备配对。");
                var urls = Addresses(lan.PeerActivePort);
                if (urls.Length > 0)
                {
                    reverseKey = await local.Api.Post<DeviceKey>(Keys, new { label = peer.Name, peer.PeerId, peer.LibraryName, url = endpoint.GetLeftPart(UriPartial.Authority) }, token);
                    reverse = new { lan.PeerId, lan.Name, lan.LibraryName, urls, peer_key = reverseKey.AccessKey, lan.TargetLibraryId };
                }
            }
            var created = await api.Post<PairCreated>(Requests, new { client_name = Environment.MachineName, reverse }, token);
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
            timeout.CancelAfter(TimeSpan.FromSeconds(Math.Clamp(created.ExpiresInSeconds, 1, 95)));
            while (true)
            {
                await Task.Delay(1000, timeout.Token);
                var status = await api.Get<PairStatus>($"{Requests}/{Uri.EscapeDataString(created.RequestId)}", timeout.Token);
                if (status.Status == "pending") continue;
                if (status.Status != "approved" || status.AccessKey == null || status.Protocol != 3 || status.PeerId != peer.PeerId)
                    throw new IOException(status.Status == "denied" ? "对方拒绝了配对请求。" : "配对请求已过期或设备错误。");
                using var test = LibrarySession.Connect(address, status.AccessKey, peer.PeerId);
                await test.Ready(_ => { });
                token.ThrowIfCancellationRequested();
                return test.SavePeer();
            }
        }
        catch
        {
            if (reverseKey != null && !local!.Token.IsCancellationRequested)
                await local.Api.Delete($"{Keys}/{Uri.EscapeDataString(reverseKey.Id)}", local.Token);
            throw;
        }
    }
}
