using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;

namespace Hawk.Win.Core;

internal sealed class LibrarySession : IDisposable
{
    private readonly Process? child;
    private readonly CancellationTokenSource lifetime = new();
    private string? lastError;
    private readonly string credential;
    private readonly string? expectedPeerId;
    public PeerInfo? Peer { get; private set; }
    public CancellationToken Token { get; }
    public HawkApi Api { get; }
    public Images Images { get; }
    public HawkApi IntegrationApi { get; }
    public Uri Address { get; }
    public string? Root { get; }
    public bool Local => child != null;
    public bool CanEdit { get; private set; }
    public bool CanImport { get; private set; }
    public bool Exited => child?.HasExited == true;

    private LibrarySession(Uri address, string credential, Process? child = null, string? root = null, string? expectedPeerId = null)
    {
        Address = address;
        Token = lifetime.Token;
        this.credential = credential;
        this.expectedPeerId = expectedPeerId;
        Api = new HawkApi(address);
        IntegrationApi = new HawkApi(address);
        IntegrationApi.Authorize(credential);
        if (child != null) Api.Authorize(credential);
        Images = new Images(Api);
        this.child = child;
        Root = root;
    }

    internal object PluginTarget => new { id = Root ?? Peer?.PeerId, kind = Local ? "local" : "lan", remote = !Local,
        label = Peer?.LibraryName ?? Path.GetFileName(Root), api_base = Address.GetLeftPart(UriPartial.Authority), credential };

    public static LibrarySession OpenLocal(string folder, string dataDirectory, int apiPort = 0, string? cache = null)
    {
        var root = Path.GetFullPath(folder);
        if (!Directory.Exists(root)) throw new DirectoryNotFoundException($"找不到素材库目录 {root}");
        // 预选独立环回端口，daemon 严格绑定。
        int port;
        using (var probe = new TcpListener(IPAddress.Loopback, apiPort))
        {
            probe.Start();
            port = ((IPEndPoint)probe.LocalEndpoint).Port;
        }
        var key = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        var start = new ProcessStartInfo(Path.Combine(AppContext.BaseDirectory, "hawk-daemon.exe"))
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardError = true,
            StandardErrorEncoding = Encoding.UTF8,
            ArgumentList = { "local", root, "--port", port.ToString(), "--identity-dir", Path.Combine(dataDirectory, "remote"),
                "--web-dist", ClientAssets.Web.Value, "--cache-parent", cache ?? Path.Combine(dataDirectory, "cache") }
        };
        start.Environment["HAWK_ADMIN_TOKEN"] = key;
        start.Environment.Remove("HAWK_AI_TOKEN");
        start.Environment.Remove("HAWK_AI_PORT");
        var child = Process.Start(start) ?? throw new IOException("无法启动 hawk-daemon。");
        var session = new LibrarySession(new Uri($"http://127.0.0.1:{port}"), key, child, root);
        child.ErrorDataReceived += (_, e) =>
        {
            if (e.Data != null) session.lastError = e.Data;
        };
        child.BeginErrorReadLine();
        return session;
    }

    public static Uri PeerAddress(string input)
    {
        var text = input.Trim();
        if (!text.Contains("://")) text = "http://" + text;
        if (!Uri.TryCreate(text, UriKind.Absolute, out var uri) || uri.Scheme != Uri.UriSchemeHttp ||
            uri.UserInfo.Length != 0 || uri.PathAndQuery != "/" || uri.Fragment.Length != 0 || uri.Port == 0)
            throw new ArgumentException("请输入直连地址，例如 192.168.1.20:27375。");
        return uri.IsDefaultPort && !text.TrimEnd('/').EndsWith(":80")
            ? new UriBuilder(uri) { Port = 27375 }.Uri : uri;
    }

    public static LibrarySession Connect(string address, string accessKey, string? expectedPeerId = null)
    {
        var key = accessKey.Trim();
        if (key.Length == 0 || key.Any(char.IsWhiteSpace)) throw new ArgumentException("请输入有效的访问密钥。");
        return new LibrarySession(PeerAddress(address), key, expectedPeerId: expectedPeerId);
    }

    public async Task Ready(Action<Startup> progress)
    {
        if (child != null)
        {
            var wait = Stopwatch.StartNew();
            while (true)
            {
                Token.ThrowIfCancellationRequested();
                if (child.HasExited)
                {
                    child.WaitForExit();
                    throw new IOException($"hawk-daemon 启动失败（{child.ExitCode}）{lastError}");
                }
                try
                {
                    var state = await Api.Get<Startup>("app/startup", Token);
                    if (state.Status == "ready") break;
                    if (state.Status != "starting") throw new IOException(state.Message ?? "素材库索引失败。");
                    progress(state);
                    wait.Restart();
                }
                catch (HttpRequestException e) when (e.StatusCode == null && wait.Elapsed < TimeSpan.FromSeconds(120))
                {
                    // SQLite 在监听前打开，大库可能需要较长时间。
                }
                await Task.Delay(250, Token);
            }
        }
        using var handshake = CancellationTokenSource.CreateLinkedTokenSource(Token);
        PeerInfo? peer = null;
        if (!Local)
        {
            handshake.CancelAfter(TimeSpan.FromSeconds(6));
            peer = await Api.Get<PeerInfo>("app/lan/connection-info", handshake.Token);
            if (peer.Protocol != 3 || string.IsNullOrWhiteSpace(peer.PeerId))
                throw new InvalidDataException("直连协议不匹配，请检查目标设备的 hawk 版本。");
            if (expectedPeerId != null && peer.PeerId != expectedPeerId)
                throw new InvalidDataException("该地址对应的设备已更换，请核对地址后重新连接。");
            Api.Authorize(credential);
        }
        var info = await Api.Get<AppInfo>("app/info", handshake.Token);
        if (info.Channel != (Local ? "loopback" : "lan_peer"))
            throw new InvalidDataException("连接通道不匹配，请检查直连端口。");
        Peer = peer;
        if (peer != null)
        {
            Api.Cache = IntegrationApi.Cache = new RemoteCache($"{peer.PeerId}\n{peer.TargetLibraryId ?? peer.LibraryName}\n{credential}\n{info.Role}");
        }
        CanEdit = info.Role is "admin" or "editor";
        CanImport = CanEdit || info.Role == "importer";
    }

    public SavedPeer SavePeer() => SavedPeer.Create(Peer ?? throw new InvalidOperationException("设备尚未连接。"), Address, credential);

    public void Dispose()
    {
        if (Token.IsCancellationRequested) return;
        lifetime.Cancel();
        lifetime.Dispose();
        Api.Dispose();
        IntegrationApi.Dispose();
        if (child == null) return;
        using (child)
        {
            try
            {
                if (!child.HasExited) child.Kill();
                child.WaitForExit(5000);
            }
            catch (InvalidOperationException) { } // 子进程可能已自行退出。
        }
    }
}
