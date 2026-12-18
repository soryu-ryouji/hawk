using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json;

namespace Hawk.Win.Core;

internal record PeerDevice(string Label, string Address, string Id);

internal static class Discovery
{
    private record Announcement(int Hawk, string Op, string Id, string Name, string LibraryName, int PeerPort);

    public static async Task<PeerDevice[]> Find()
    {
        using var socket = new UdpClient(0) { EnableBroadcast = true };
        var targets = new HashSet<IPAddress> { IPAddress.Broadcast };
        foreach (var adapter in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (adapter.OperationalStatus != OperationalStatus.Up || adapter.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
            foreach (var entry in adapter.GetIPProperties().UnicastAddresses)
            {
                if (entry.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                var ip = entry.Address.GetAddressBytes();
                var mask = entry.IPv4Mask.GetAddressBytes();
                for (int i = 0; i < ip.Length; i++) ip[i] |= (byte)~mask[i];
                targets.Add(new IPAddress(ip));
            }
        }
        var probe = JsonSerializer.SerializeToUtf8Bytes(new { hawk = 1, op = "probe" });
        foreach (var address in targets)
        {
            try { await socket.SendAsync(probe, new IPEndPoint(address, 27374)); }
            catch (SocketException) { } // 某张网卡可能不支持广播。
        }
        var peers = new Dictionary<string, PeerDevice>();
        var options = new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower };
        using var timeout = new CancellationTokenSource(900);
        while (!timeout.IsCancellationRequested)
        {
            try
            {
                var reply = await socket.ReceiveAsync(timeout.Token);
                var peer = JsonSerializer.Deserialize<Announcement>(reply.Buffer, options);
                if (peer is not { Hawk: 1, Op: "announce", PeerPort: > 0 and <= 65535 } || string.IsNullOrEmpty(peer.Id)) continue;
                peers[peer.Id] = new PeerDevice($"{peer.Name} · {peer.LibraryName}", $"http://{reply.RemoteEndPoint.Address}:{peer.PeerPort}", peer.Id);
            }
            // Windows 可能把单个广播目标的 ICMP 端口不可达报告给下一次接收。
            // 其他网卡和设备仍可在本轮超时前回应。
            catch (SocketException error) when (error.SocketErrorCode == SocketError.ConnectionReset) { }
            catch (JsonException) { }
            catch (OperationCanceledException) { break; }
        }
        return peers.Values.OrderBy(x => x.Label).ToArray();
    }
}
