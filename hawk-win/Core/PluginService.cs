using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace Hawk.Win.Core;

internal record PluginCommand(string Id, string Title, string Scope);
internal record PluginInfo(string Id, string Name, string? Description, bool Enabled, PluginCommand[]? Commands, string? Error, string? Status);
internal record MetadataSuggestion(string Description, string[] Tags, string Category, string Name);

// 进程只服务一个库。连接凭证通过匿名管道交付，不在命令行、偏好或脚本上下文中暴露。
internal sealed class PluginService(LibrarySession session, Preferences preferences, string directory) : IDisposable
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private readonly SemaphoreSlim gate = new(1);
    private Process? host;
    private record Reply(JsonElement Data, string? Error);
    public PluginInfo[] Installed { get; private set; } = [];
    public string? Error { get; private set; }
    public IEnumerable<(PluginInfo Plugin, PluginCommand Command)> Commands =>
        Installed.Where(p => p.Enabled).SelectMany(p => (p.Commands ?? []).Select(c => (p, c)));

    private static byte[] Protect(string key, string purpose) => ProtectedData.Protect(Encoding.UTF8.GetBytes(key),
        Encoding.UTF8.GetBytes(purpose), DataProtectionScope.CurrentUser);
    private static string Read(byte[]? key, string purpose) => key == null ? "" : Encoding.UTF8.GetString(
        ProtectedData.Unprotect(key, Encoding.UTF8.GetBytes(purpose), DataProtectionScope.CurrentUser));
    public string McpSecret
    {
        get
        {
            preferences.McpKey ??= Protect(Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(32)), "mcp");
            return Read(preferences.McpKey, "mcp");
        }
    }

    private string VisionSecret(string url, string input) => input == "" && url == preferences.VisionEndpoint ? Read(preferences.VisionKey, url) : input;
    public async Task SaveVision(string endpoint, string model, string input)
    {
        var key = VisionSecret(endpoint, input);
        var protectedKey = Protect(key, endpoint);
        await Call("vision", new { endpoint, model, key });
        preferences.VisionEndpoint = endpoint;
        preferences.VisionModel = model;
        preferences.VisionKey = protectedKey;
    }
    public async Task<string[]> Models(string endpoint, string input) =>
        (await Call("models", new { endpoint, key = VisionSecret(endpoint, input) })).Deserialize<string[]>()!;
    public Task<JsonElement> Run(string plugin, string command, string[]? ids = null, string? input = null, object? view = null)
    {
        var args = new Dictionary<string, object> { ["plugin"] = plugin, ["command"] = command };
        if (ids != null) args["ids"] = ids;
        if (input != null) args["input"] = input;
        if (view != null) args["view"] = view;
        return Call("run", args);
    }
    public async Task Start()
    {
        try { await Call("start", null); }
        catch (Exception error) { Error = error.Message; }
    }
    public async Task Manage(string op, object data)
    {
        await Call(op, data);
        preferences.EnabledPlugins = Installed.Where(p => p.Enabled).Select(p => p.Id).ToArray();
        preferences.Flush();
    }

    private async Task<JsonElement> Call(string op, object? data)
    {
        await gate.WaitAsync(session.Token);
        try
        {
            if (host == null || host.HasExited)
            {
                Dispose();
                var dir = await Task.Run(() => ClientAssets.Plugins.Value, session.Token);
                session.Token.ThrowIfCancellationRequested();
                var start = new ProcessStartInfo(Path.Combine(dir, "node.exe"))
                {
                    UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = dir,
                    RedirectStandardInput = true, RedirectStandardOutput = true,
                    StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8,
                    ArgumentList = { "--no-global-search-paths", "host.cjs", directory }
                };
                start.Environment.Remove("NODE_OPTIONS");
                start.Environment.Remove("NODE_PATH");
                host = Process.Start(start) ?? throw new IOException("无法启动插件进程");
                try
                {
                    var config = new { mcp = McpSecret, endpoint = preferences.VisionEndpoint, model = preferences.VisionModel,
                        key = Read(preferences.VisionKey, preferences.VisionEndpoint) };
                    await Send("init", new { target = session.PluginTarget, enabled = preferences.EnabledPlugins, config });
                    Error = null;
                }
                catch { Dispose(); throw; }
            }
            return op == "start" ? default : await Send(op, data);
        }
        finally { gate.Release(); }
    }

    private async Task<JsonElement> Send(string op, object? data)
    {
        var process = host!;
        await process.StandardInput.WriteLineAsync(JsonSerializer.Serialize(new { op, data }, Json));
        var line = await process.StandardOutput.ReadLineAsync(session.Token) ?? throw new IOException("插件进程已退出。");
        var reply = JsonSerializer.Deserialize<Reply>(line, Json)!;
        if (reply.Error != null) throw new IOException(reply.Error);
        if (op is not ("run" or "models")) Installed = reply.Data.Deserialize<PluginInfo[]>(Json)!;
        return reply.Data;
    }

    public void Dispose()
    {
        if (host == null) return;
        try { if (!host.HasExited) host.Kill(true); }
        catch (InvalidOperationException) { }
        finally { host.Dispose(); host = null; Installed = []; }
    }
}
