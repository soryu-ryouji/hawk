using System.ComponentModel;
using System.Diagnostics;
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
        foreach (var address in await TailscalePeers()) targets.Add(address);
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

    /// <summary>Tailscale 等三层覆盖网络没有广播域，从 tailnet 节点列表取单播探测目标（不含本机 Self）。</summary>
    private static async Task<IPAddress[]> TailscalePeers()
    {
        foreach (var executable in TailscaleExecutables())
        {
            try
            {
                var start = new ProcessStartInfo(executable)
                {
                    RedirectStandardOutput = true,
                    RedirectStandardError = true,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                };
                start.ArgumentList.Add("status");
                start.ArgumentList.Add("--json");
                using var process = Process.Start(start);
                if (process == null) continue;
                using var timeout = new CancellationTokenSource(500);
                var output = await process.StandardOutput.ReadToEndAsync(timeout.Token);
                await process.WaitForExitAsync(timeout.Token);
                if (process.ExitCode != 0) return [];
                return ParseTailscalePeers(output);
            }
            catch (Win32Exception) { continue; } // 候选路径不存在，继续尝试下一个。
            catch (OperationCanceledException) { return []; }
            catch (Exception) { return []; }
        }
        return [];
    }

    private static IEnumerable<string> TailscaleExecutables()
    {
        var paths = new List<string> { "tailscale" };
        if (OperatingSystem.IsWindows())
        {
            foreach (var variable in new[] { "ProgramFiles", "ProgramFiles(x86)" })
            {
                var root = Environment.GetEnvironmentVariable(variable);
                if (!string.IsNullOrEmpty(root)) paths.Insert(0, Path.Combine(root, "Tailscale", "tailscale.exe"));
            }
        }
        else if (OperatingSystem.IsMacOS())
        {
            paths.Insert(0, "/usr/local/bin/tailscale");
            paths.Insert(0, "/opt/homebrew/bin/tailscale");
            paths.Insert(0, "/Applications/Tailscale.app/Contents/MacOS/Tailscale");
        }
        else
        {
            paths.Insert(0, "/usr/local/bin/tailscale");
            paths.Insert(0, "/usr/bin/tailscale");
        }
        return paths.Distinct(StringComparer.OrdinalIgnoreCase);
    }

    internal static IPAddress[] ParseTailscalePeers(string output)
    {
        try
        {
            using var document = JsonDocument.Parse(output);
            if (!document.RootElement.TryGetProperty("Peer", out var peers) || peers.ValueKind != JsonValueKind.Object) return [];
            var addresses = new HashSet<IPAddress>();
            foreach (var peer in peers.EnumerateObject())
            {
                if (peer.Value.ValueKind != JsonValueKind.Object ||
                    !peer.Value.TryGetProperty("TailscaleIPs", out var ips) || ips.ValueKind != JsonValueKind.Array) continue;
                foreach (var item in ips.EnumerateArray())
                {
                    if (item.ValueKind != JsonValueKind.String || !IPAddress.TryParse(item.GetString(), out var address) ||
                        address.AddressFamily != AddressFamily.InterNetwork || IPAddress.IsLoopback(address) ||
                        address.Equals(IPAddress.Any)) continue;
                    addresses.Add(address);
                }
            }
            return addresses.OrderBy(address => address.ToString(), StringComparer.Ordinal).ToArray();
        }
        catch (JsonException) { return []; }
    }
}
