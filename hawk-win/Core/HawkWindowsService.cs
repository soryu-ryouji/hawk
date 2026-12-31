using System.Diagnostics;
using System.Security.Cryptography;
using System.ServiceProcess;

namespace Hawk.Win.Core;

internal sealed record HawkServiceOptions(string Root, string Library, int Port)
{
    public static HawkServiceOptions Parse(string[] args)
    {
        if (args.Length == 0 || args[0] != "--service") throw new ArgumentException("服务模式必须以 --service 开始。");
        string? root = null;
        string? library = null;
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
                case "--port":
                    if (!int.TryParse(Value(), out port) || port is < 1 or > 65535) throw new ArgumentException("服务端口必须在 1–65535 之间。");
                    break;
                default: throw new ArgumentException($"未知服务参数: {args[i]}");
            }
        }
        if (string.IsNullOrWhiteSpace(root) || string.IsNullOrWhiteSpace(library)) throw new ArgumentException("服务模式需要 --root 和 --library。");
        return new(Path.GetFullPath(root), Path.GetFullPath(library), port);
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
        start.Environment.Remove("HAWK_AI_TOKEN");
        start.Environment.Remove("HAWK_AI_PORT");
        return start;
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
    private Task? running;
    private int stopping;

    public HawkWindowsService(HawkServiceOptions options)
        : this(new HawkAgent(options.Root), options.CreateStartInfo) { }

    internal HawkWindowsService(HawkAgent agent, Func<ProcessStartInfo> start)
    {
        this.agent = agent;
        this.start = start;
        ServiceName = "HawkAgent";
        CanStop = true;
        CanShutdown = true;
        AutoLog = false;
    }

    protected override void OnStart(string[] args)
    {
        running = agent.RunAsync(start, CancellationToken.None);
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
