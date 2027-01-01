using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using System.Runtime.InteropServices;
using System.IO.Compression;

namespace Hawk.Win.Core;

public sealed record AgentManifest(string Version, string Architecture, Dictionary<string, string> Files, string Signature);
public sealed record AgentState(string? CurrentVersion, string? PreviousVersion, string? PendingVersion, string Status, DateTimeOffset UpdatedAt);

/// <summary>Supervises one daemon and activates signed, versioned Windows packages.</summary>
public sealed class HawkAgent : IAsyncDisposable
{
    private readonly string root;
    private readonly string versions;
    private readonly string staging;
    private readonly string stateFile;
    private readonly string daemon;
    private readonly string architecture;
    private readonly JsonSerializerOptions json = new(JsonSerializerDefaults.Web) { WriteIndented = true };
    private Process? child;
    private CancellationTokenSource? supervisor;
    private Task? running;
    private int restartCount;
    public AgentState State { get; private set; }
    public string CurrentPath => Path.Combine(root, "current");
    public HawkAgent(string installRoot, string daemonFile = "hawk-daemon.exe", string? architecture = null)
    {
        root = Path.GetFullPath(installRoot);
        versions = Path.Combine(root, "versions");
        staging = Path.Combine(root, "staging");
        stateFile = Path.Combine(root, "agent-state.json");
        daemon = daemonFile;
        this.architecture = architecture ?? RuntimeInformation.ProcessArchitecture.ToString().ToLowerInvariant();
        Directory.CreateDirectory(root);
        State = LoadState();
    }

    private AgentState LoadState()
    {
        if (!File.Exists(stateFile)) return new(null, null, null, "stopped", DateTimeOffset.UtcNow);
        try
        {
            var saved = JsonSerializer.Deserialize<AgentState>(File.ReadAllText(stateFile), json);
            if (saved is not null && !string.IsNullOrEmpty(saved.Status)) return saved;
        }
        catch (JsonException) { }
        return new(null, null, null, "recovery-required", DateTimeOffset.UtcNow);
    }

    private void Save(AgentState state)
    {
        var tmp = stateFile + ".tmp";
        File.WriteAllText(tmp, JsonSerializer.Serialize(state, json));
        File.Move(tmp, stateFile, true);
        State = state;
    }

    public void Recover()
    {
        using var ownership = AcquireRoot();
        RecoverLocked();
    }

    private void RecoverLocked()
    {
        Directory.CreateDirectory(versions);
        Directory.CreateDirectory(staging);
        if (State.Status is "updating" or "recovery-required")
        {
            if (State.PreviousVersion is not null)
            {
                if (!Rollback()) throw new InvalidDataException("缺少可恢复的旧版本，不能启动未确认的更新。");
            }
            else if (State.PendingVersion is not null && State.CurrentVersion is null)
            {
                RemoveFirstCandidate();
            }
            else throw new InvalidDataException("更新状态损坏，需要检查 agent-state.json。");
        }
        foreach (var d in Directory.EnumerateDirectories(staging))
            try { Directory.Delete(d, true); } catch (IOException) { }
        if (State.CurrentVersion is { } current && (!IsValidSegment(current) || !Directory.Exists(Path.Combine(versions, current))))
        {
            Save(State with { Status = "recovery-required", UpdatedAt = DateTimeOffset.UtcNow });
            throw new InvalidDataException("缺少当前版本的归档目录。");
        }
    }

    private void RemoveFirstCandidate()
    {
        if (Directory.Exists(CurrentPath)) Directory.Delete(CurrentPath, true);
        Save(State with { CurrentVersion = null, PreviousVersion = null, PendingVersion = null, Status = "failed", UpdatedAt = DateTimeOffset.UtcNow });
    }

    // --service 与 --update 不能同时改 current 或 agent-state.json，也不能并发安装两个包。
    private FileStream AcquireRoot()
    {
        var handle = File.Open(Path.Combine(root, "agent.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        try
        {
            State = LoadState();
            return handle;
        }
        catch
        {
            handle.Dispose();
            throw;
        }
    }

    public Task RunAsync(Func<ProcessStartInfo> start, CancellationToken token, Func<Process, CancellationToken, Task<bool>>? healthCheck = null)
    {
        if (running is { IsCompleted: false }) throw new InvalidOperationException("HawkAgent 已在运行。");
        running = RunCoreAsync(start, token, healthCheck);
        return running;
    }
    private async Task RunCoreAsync(Func<ProcessStartInfo> start, CancellationToken token, Func<Process, CancellationToken, Task<bool>>? healthCheck)
    {
        using var ownership = AcquireRoot();
        supervisor = CancellationTokenSource.CreateLinkedTokenSource(token);
        RecoverLocked();
        Save(State with { Status = "running", UpdatedAt = DateTimeOffset.UtcNow });
        try
        {
            while (!supervisor.IsCancellationRequested)
            {
                using var p = Process.Start(start()) ?? throw new IOException("无法启动 hawk-daemon。");
                child = p;
                try
                {
                    if (healthCheck is not null && !await healthCheck(p, supervisor.Token)) await StopChildAsync(p);
                    else await p.WaitForExitAsync(supervisor.Token);
                }
                catch (OperationCanceledException) when (supervisor.IsCancellationRequested)
                {
                    await StopChildAsync(p);
                }
                child = null;
                if (supervisor.IsCancellationRequested) break;
                restartCount++;
                var delay = TimeSpan.FromSeconds(Math.Min(30, 1 << Math.Min(restartCount, 5)));
                try { await Task.Delay(delay, supervisor.Token); } catch (OperationCanceledException) when (supervisor.IsCancellationRequested) { break; }
            }
        }
        finally
        {
            child = null;
            Save(State with { Status = "stopped", UpdatedAt = DateTimeOffset.UtcNow });
        }
    }
    internal static async Task StopChildAsync(Process process)
    {
        try { if (!process.HasExited) process.Kill(true); } catch { }
        await process.WaitForExitAsync(CancellationToken.None);
    }

    public async Task<string> InstallPackageAsync(string package, string expectedSha256, string publicKeyPem, CancellationToken token, Func<string, CancellationToken, Task<bool>> healthCheck)
    {
        using var ownership = AcquireRoot();
        RecoverLocked();
        var dir = Path.Combine(staging, Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            var manifest = await VerifyAndExtractAsync(package, expectedSha256, publicKeyPem, dir, token);
            var previous = State.CurrentVersion;
            if (string.Equals(previous, manifest.Version, StringComparison.OrdinalIgnoreCase))
                throw new InvalidDataException("不能覆盖当前版本的回滚目录，请使用新版本号。");
            if (previous is null && Directory.Exists(CurrentPath))
                throw new InvalidDataException("当前目录未登记版本，无法安全回滚。");
            token.ThrowIfCancellationRequested();
            var targetVersion = Path.Combine(versions, manifest.Version);
            // 不删除归档目录。旧版本、目录别名都不能成为删除目标。
            if (Directory.Exists(targetVersion))
            {
                throw new InvalidDataException("版本目录已存在，请使用新版本号。");
            }
            Directory.Move(dir, targetVersion);
            Save(State with { PreviousVersion = previous, PendingVersion = manifest.Version, Status = "updating", UpdatedAt = DateTimeOffset.UtcNow });
            try
            {
                SwitchCurrent(manifest.Version);
                if (!await healthCheck(CurrentPath, token))
                    throw new InvalidDataException(previous is null ? "首次安装健康检查失败。" : "新版本健康检查失败。");
                token.ThrowIfCancellationRequested();
                Save(State with { CurrentVersion = manifest.Version, PendingVersion = null, Status = "running", UpdatedAt = DateTimeOffset.UtcNow });
                return manifest.Version;
            }
            catch (Exception failure)
            {
                try
                {
                    if (previous is null) RemoveFirstCandidate();
                    else if (!Rollback()) throw new InvalidDataException("缺少回滚版本。");
                }
                catch
                {
                    Save(State with { Status = "recovery-required", UpdatedAt = DateTimeOffset.UtcNow });
                    throw;
                }
                // 只有本次新建且已确认不在使用的候选可清理，允许解除文件锁后重试同一包。
                try { Directory.Delete(targetVersion, true); } catch (IOException) { } catch (UnauthorizedAccessException) { }
                if (previous is not null && failure is InvalidDataException)
                    throw new InvalidDataException($"{failure.Message}已自动回滚。", failure);
                throw;
            }
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, true);
        }
    }

    private async Task<AgentManifest> VerifyAndExtractAsync(string package, string expectedSha256, string publicKeyPem, string dir, CancellationToken token)
    {
        await using var input = File.OpenRead(package);
        var digest = Convert.ToHexString(await SHA256.HashDataAsync(input, token));
        if (!digest.Equals(expectedSha256.Trim(), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("更新包 SHA-256 校验失败。");
        input.Position = 0;
        using var zip = new ZipArchive(input, ZipArchiveMode.Read);
        var manifestEntry = zip.GetEntry("manifest.json") ?? throw new InvalidDataException("缺少 manifest.json。");
        using var stream = manifestEntry.Open();
        var manifest = JsonSerializer.Deserialize<AgentManifest>(stream, json) ?? throw new InvalidDataException("manifest 无效。");
        if (!IsValidSegment(manifest.Version)) throw new InvalidDataException("manifest.Version 必须是单一安全目录名。");
        if (!string.Equals(manifest.Architecture, architecture, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException($"目标架构不匹配: {manifest.Architecture}。");
        if (manifest.Files is null || string.IsNullOrWhiteSpace(manifest.Signature)) throw new InvalidDataException("manifest 缺少文件清单或签名。");
        using var rsa = RSA.Create();
        rsa.ImportFromPem(publicKeyPem);
        var signed = JsonSerializer.SerializeToUtf8Bytes(new { manifest.Version, manifest.Architecture, manifest.Files }, json);
        if (!rsa.VerifyData(signed, Convert.FromBase64String(manifest.Signature), HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1))
            throw new CryptographicException("manifest 签名校验失败。");
        foreach (var required in new[] { "hawk.exe", daemon, "hawk-media.exe" })
            if (!manifest.Files.ContainsKey(required)) throw new InvalidDataException($"更新包缺少 {required}。");
        foreach (var (path, hash) in manifest.Files)
        {
            token.ThrowIfCancellationRequested();
            if (Path.IsPathRooted(path) || path.Split('/', '\\').Any(p => !IsValidSegment(p))) throw new InvalidDataException("manifest 文件路径无效。");
            var entry = zip.GetEntry(path) ?? throw new InvalidDataException($"manifest 文件缺失: {path}。");
            var target = Path.Combine(dir, path);
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            entry.ExtractToFile(target);
            using var fs = File.OpenRead(target);
            var actual = Convert.ToHexString(await SHA256.HashDataAsync(fs, token));
            if (!actual.Equals(hash, StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("文件 SHA-256 校验失败。");
        }
        return manifest;
    }

    private static bool IsValidSegment(string? version)
    {
        if (string.IsNullOrWhiteSpace(version) || version.Trim() != version || version.EndsWith('.') || Path.IsPathRooted(version)) return false;
        if (version.Contains('/') || version.Contains('\\') || version.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) return false;
        return true;
    }

    private void SwitchCurrent(string version)
    {
        var source = Path.Combine(versions, version);
        if (!Directory.Exists(source)) throw new DirectoryNotFoundException(source);
        var next = CurrentPath + ".new";
        var old = CurrentPath + ".old";
        if (Directory.Exists(next)) Directory.Delete(next, true);
        CopyDirectory(source, next);
        try
        {
            if (Directory.Exists(old)) Directory.Delete(old, true);
            if (Directory.Exists(CurrentPath)) Directory.Move(CurrentPath, old);
            Directory.Move(next, CurrentPath);
            if (Directory.Exists(old)) Directory.Delete(old, true);
        }
        catch
        {
            if (!Directory.Exists(CurrentPath) && Directory.Exists(old)) Directory.Move(old, CurrentPath);
            if (Directory.Exists(next)) Directory.Delete(next, true);
            throw;
        }
    }

    private static void CopyDirectory(string source, string target)
    {
        Directory.CreateDirectory(target);
        foreach (var file in Directory.EnumerateFiles(source, "*", SearchOption.AllDirectories))
        {
            var dest = Path.Combine(target, Path.GetRelativePath(source, file));
            Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
            File.Copy(file, dest);
        }
    }

    private bool Rollback()
    {
        if (State.PreviousVersion is not { } old || !IsValidSegment(old) || !Directory.Exists(Path.Combine(versions, old))) return false;
        SwitchCurrent(old);
        Save(State with { CurrentVersion = old, PendingVersion = null, Status = "rolled-back", UpdatedAt = DateTimeOffset.UtcNow });
        return true;
    }

    public void Stop()
    {
        if (supervisor is not null && !supervisor.IsCancellationRequested) supervisor.Cancel();
        try { child?.Kill(true); } catch (InvalidOperationException) { }
    }

    public async ValueTask DisposeAsync()
    {
        Stop();
        try { if (running is not null) await running; }
        finally { supervisor?.Dispose(); }
    }
}

public static class HawkAgentService
{
    public static ProcessStartInfo ServiceCommand(string executable, string root, string library, int port = 27371) => new("sc.exe") { UseShellExecute = false, CreateNoWindow = true, ArgumentList = { "create", "HawkAgent", "binPath=", $"\"{executable}\" --service --root \"{root}\" --library \"{library}\" --port {port}", "start=", "auto" } };
}
