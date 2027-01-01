using System.Diagnostics;
using System.Security.Cryptography;
using System.ServiceProcess;

namespace Hawk.Win.Core;

internal sealed record HawkUpdateRequest(string Package, string Sha256, string PublicKeyPath);

internal sealed record HawkServiceOptions
{
    public string Root { get; }
    public string Library { get; }
    public int Port { get; }
    public HawkUpdateRequest? Update { get; }
    public TimeSpan HealthTimeout { get; init; } = TimeSpan.FromSeconds(30);

    public HawkServiceOptions(string root, string library, int port, HawkUpdateRequest? update = null)
    {
        Root = root;
        Library = library;
        Port = port;
        Update = update;
    }

    public static HawkServiceOptions Parse(string[] args)
    {
        if (args.Length == 0 || args[0] is not ("--service" or "--update")) throw new ArgumentException("管理模式必须以 --service 或 --update 开始。");
        var updating = args[0] == "--update";
        string? root = null;
        string? library = null;
        string? package = null;
        string? sha256 = null;
        string? publicKey = null;
        var port = 27371;
        for (var i = 1; i < args.Length; i++)
        {
            string Value()
            {
                if (++i >= args.Length) throw new ArgumentException($"{args[i - 1]} 缺少值。");
                return args[i];
            }
            switch (args[i])
            {
                case "--root": root = Value(); break;
                case "--library": library = Value(); break;
                case "--update-package": package = Value(); break;
                case "--update-sha256": sha256 = Value(); break;
                case "--update-public-key": publicKey = Value(); break;
                case "--port":
                    if (!int.TryParse(Value(), out port) || port is < 1 or > 65535) throw new ArgumentException("服务端口必须在 1–65535 之间。");
                    break;
                default: throw new ArgumentException($"未知服务参数: {args[i]}");
            }
        }
        if (string.IsNullOrWhiteSpace(root) || string.IsNullOrWhiteSpace(library)) throw new ArgumentException("管理模式需要 --root 和 --library。");
        HawkUpdateRequest? update = null;
        if (updating)
        {
            if (string.IsNullOrWhiteSpace(package) || string.IsNullOrWhiteSpace(sha256) || string.IsNullOrWhiteSpace(publicKey)) throw new ArgumentException("--update 需要 --update-package、--update-sha256 和 --update-public-key。");
            update = new(Path.GetFullPath(package), sha256.Trim(), Path.GetFullPath(publicKey));
        }
        else if (package is not null || sha256 is not null || publicKey is not null)
        {
            throw new ArgumentException("更新包参数只能与 --update 一起使用。");
        }
        return new(Path.GetFullPath(root), Path.GetFullPath(library), port, update);
    }

    public ProcessStartInfo CreateStartInfo()
    {
        var current = Path.Combine(Root, "current");
        var start = new ProcessStartInfo(Path.Combine(current, "hawk-daemon.exe"))
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            WorkingDirectory = current,
            ArgumentList =
            {
                "local", Library,
                "--port", Port.ToString(),
                "--identity-dir", Path.Combine(Root, "identity"),
                "--cache-parent", Path.Combine(Root, "cache")
            }
        };
        start.Environment["HAWK_ADMIN_TOKEN"] = AdminToken();
        start.Environment["HAWK_HEALTH_INSTANCE"] = Guid.NewGuid().ToString("N");
        start.Environment.Remove("HAWK_AI_TOKEN");
        start.Environment.Remove("HAWK_AI_PORT");
        return start;
    }

    public async Task<string> InstallUpdateAsync(CancellationToken token)
    {
        var update = Update ?? throw new InvalidOperationException("当前参数不是 --update。");
        var publicKey = await File.ReadAllTextAsync(update.PublicKeyPath, token);
        await using var agent = new HawkAgent(Root);
        return await agent.InstallPackageAsync(update.Package, update.Sha256, publicKey, token, CheckCandidateHealthAsync);
    }

    internal async Task<bool> CheckCandidateHealthAsync(string currentPath, CancellationToken token)
    {
        Process? process = null;
        try
        {
            process = Process.Start(CreateStartInfo());
            return process is not null && await WaitForHealthAsync(process, token);
        }
        catch { return false; }
        finally
        {
            if (process is not null)
            {
                await HawkAgent.StopChildAsync(process);
                process.Dispose();
            }
        }
    }

    internal async Task<bool> WaitForHealthAsync(Process process, CancellationToken token)
    {
        if (!process.StartInfo.Environment.TryGetValue("HAWK_HEALTH_INSTANCE", out var instance) || string.IsNullOrEmpty(instance)) return false;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(token);
        deadline.CancelAfter(HealthTimeout);
        using var http = new HttpClient(new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false }) { Timeout = TimeSpan.FromSeconds(2) };
        var address = $"http://127.0.0.1:{Port}/health";
        while (!process.HasExited && !deadline.IsCancellationRequested)
        {
            try
            {
                using var response = await http.GetAsync(address, deadline.Token);
                if (response.StatusCode == System.Net.HttpStatusCode.OK &&
                    response.Headers.TryGetValues("X-Hawk-Instance", out var values) &&
                    values.SequenceEqual([instance]) && !deadline.IsCancellationRequested && !process.HasExited) return true;
            }
            catch { }
            try { await Task.Delay(TimeSpan.FromMilliseconds(100), deadline.Token); }
            catch { break; }
        }
        return false;
    }

    private string AdminToken()
    {
        Directory.CreateDirectory(Root);
        var path = Path.Combine(Root, "service-admin-token");
        if (File.Exists(path))
        {
            var existing = File.ReadAllText(path).Trim();
            if (existing.Length == 64 && existing.All(Uri.IsHexDigit)) return existing;
            throw new InvalidDataException("service-admin-token 格式无效。");
        }
        var token = Convert.ToHexString(RandomNumberGenerator.GetBytes(32));
        File.WriteAllText(path, token);
        return token;
    }
}

internal class HawkWindowsService : ServiceBase
{
    private readonly HawkAgent agent;
    private readonly Func<ProcessStartInfo> start;
    private readonly Func<Process, CancellationToken, Task<bool>>? healthCheck;
    private Task? running;
    private int stopping;

    public HawkWindowsService(HawkServiceOptions options)
        : this(new HawkAgent(options.Root), options.CreateStartInfo, options.WaitForHealthAsync) { }

    internal HawkWindowsService(HawkAgent agent, Func<ProcessStartInfo> start, Func<Process, CancellationToken, Task<bool>>? healthCheck = null)
    {
        this.agent = agent;
        this.start = start;
        this.healthCheck = healthCheck;
        ServiceName = "HawkAgent";
        CanStop = true;
        CanShutdown = true;
        AutoLog = false;
    }

    protected override void OnStart(string[] args)
    {
        running = agent.RunAsync(start, CancellationToken.None, healthCheck);
        _ = running.ContinueWith(task =>
        {
            if (task.IsFaulted) ExitCode = 1;
            try { Stop(); } catch { }
        }, TaskScheduler.Default);
    }

    protected override void OnStop()
    {
        if (Interlocked.Exchange(ref stopping, 1) != 0) return;
        try { agent.DisposeAsync().AsTask().GetAwaiter().GetResult(); }
        catch { ExitCode = 1; }
    }

    protected override void OnShutdown() => OnStop();

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            try { agent.DisposeAsync().AsTask().GetAwaiter().GetResult(); } catch { }
        }
        base.Dispose(disposing);
    }
}
