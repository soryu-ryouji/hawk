using System.Diagnostics;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Runtime.InteropServices;
using System.IO.Compression;

namespace Hawk.Win.Core;

public sealed record AgentManifest(string Version, string Architecture, Dictionary<string, string> Files, string Signature);
public sealed record AgentState(string? CurrentVersion, string? PreviousVersion, string? PendingVersion, string Status, DateTimeOffset UpdatedAt);

/// <summary>Windows service/runtime coordinator. File operations are transactional and recover after power loss.</summary>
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
        root = Path.GetFullPath(installRoot); versions = Path.Combine(root, "versions"); staging = Path.Combine(root, "staging");
        stateFile = Path.Combine(root, "agent-state.json"); daemon = daemonFile; this.architecture = architecture ?? RuntimeInformation.ProcessArchitecture.ToString().ToLowerInvariant();
        State = LoadState();
    }
    private AgentState LoadState()
    {
        Directory.CreateDirectory(root);
        if (!File.Exists(stateFile)) return new(null, null, null, "stopped", DateTimeOffset.UtcNow);
        try { return JsonSerializer.Deserialize<AgentState>(File.ReadAllText(stateFile), json) ?? new(null,null,null,"stopped",DateTimeOffset.UtcNow); }
        catch { return new(null,null,null,"recovery-required",DateTimeOffset.UtcNow); }
    }
    private void Save(AgentState state)
    {
        var tmp = stateFile + ".tmp"; File.WriteAllText(tmp, JsonSerializer.Serialize(state, json)); File.Move(tmp, stateFile, true); State = state;
    }
    public void Recover()
    {
        Directory.CreateDirectory(versions); Directory.CreateDirectory(staging);
        if (State.Status is "updating" or "recovery-required" && State.PreviousVersion is { } old && Directory.Exists(Path.Combine(versions, old))) { SwitchCurrent(old); Save(State with { CurrentVersion = old, PendingVersion = null, Status = "rolled-back", UpdatedAt = DateTimeOffset.UtcNow }); }
        foreach (var d in Directory.EnumerateDirectories(staging)) try { Directory.Delete(d, true); } catch { }
        if (State.CurrentVersion is { } current && !Directory.Exists(Path.Combine(versions, current))) Save(State with { CurrentVersion = null, Status = "recovery-required", UpdatedAt = DateTimeOffset.UtcNow });
    }
    public Task RunAsync(Func<ProcessStartInfo> start, CancellationToken token, Func<Process, CancellationToken, Task<bool>>? healthCheck = null)
    {
        if (running is { IsCompleted: false }) throw new InvalidOperationException("HawkAgent 已在运行。");
        running = RunCoreAsync(start, token, healthCheck);
        return running;
    }
    private async Task RunCoreAsync(Func<ProcessStartInfo> start, CancellationToken token, Func<Process, CancellationToken, Task<bool>>? healthCheck)
    {
        supervisor = CancellationTokenSource.CreateLinkedTokenSource(token);
        Recover(); Save(State with { Status="running", UpdatedAt=DateTimeOffset.UtcNow });
        try
        {
            while (!supervisor.IsCancellationRequested)
            {
                using var p = Process.Start(start()); if (p is null) throw new IOException("无法启动 hawk-daemon。"); child = p;
                try
                {
                    if (healthCheck is not null && !await healthCheck(p, supervisor.Token)) await StopChildAsync(p);
                    else await p.WaitForExitAsync(supervisor.Token);
                }
                catch (OperationCanceledException) when (supervisor.IsCancellationRequested)
                {
                    await StopChildAsync(p);
                }
                child = null; if (supervisor.IsCancellationRequested) break;
                restartCount++; var delay = TimeSpan.FromSeconds(Math.Min(30, 1 << Math.Min(restartCount, 5)));
                try { await Task.Delay(delay, supervisor.Token); } catch (OperationCanceledException) when (supervisor.IsCancellationRequested) { break; }
            }
        }
        finally
        {
            child = null;
            Save(State with { Status="stopped", UpdatedAt=DateTimeOffset.UtcNow });
        }
    }
    internal static async Task StopChildAsync(Process process)
    {
        try { if (!process.HasExited) process.Kill(true); } catch { }
        await process.WaitForExitAsync(CancellationToken.None);
    }

    public async Task<string> InstallPackageAsync(string package, string expectedSha256, string publicKeyPem, CancellationToken token, Func<string, CancellationToken, Task<bool>>? healthCheck = null)
    {
        Directory.CreateDirectory(staging); Directory.CreateDirectory(versions);
        var id = Guid.NewGuid().ToString("N"); var dir = Path.Combine(staging, id); Directory.CreateDirectory(dir);
        try
        {
            await using var input = File.OpenRead(package); var digest = Convert.ToHexString(await SHA256.HashDataAsync(input, token));
            if (!digest.Equals(expectedSha256.Trim(), StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("更新包 SHA-256 校验失败。");
            input.Position=0; using var zip = new ZipArchive(input, ZipArchiveMode.Read); var manifestEntry=zip.GetEntry("manifest.json") ?? throw new InvalidDataException("缺少 manifest.json。");
            AgentManifest? manifest; using(var ms=manifestEntry.Open()) manifest=JsonSerializer.Deserialize<AgentManifest>(ms,json); if(manifest is null) throw new InvalidDataException("manifest 无效。");
            if(!IsValidVersion(manifest.Version)) throw new InvalidDataException("manifest.Version 必须是单一安全目录名。");
            if(!manifest.Architecture.Equals(architecture,StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException($"目标架构不匹配: {manifest.Architecture}。");
            using var rsa=RSA.Create(); rsa.ImportFromPem(publicKeyPem); var sig=Convert.FromBase64String(manifest.Signature);
            var signed=JsonSerializer.Serialize(new { manifest.Version, manifest.Architecture, manifest.Files }, json); if(!rsa.VerifyData(System.Text.Encoding.UTF8.GetBytes(signed),sig,HashAlgorithmName.SHA256,RSASignaturePadding.Pkcs1)) throw new CryptographicException("manifest 签名校验失败。");
            foreach(var file in manifest.Files){ if(Path.IsPathRooted(file.Key)||file.Key.Contains("..")) throw new InvalidDataException("manifest 文件路径无效。"); var e=zip.GetEntry(file.Key) ?? throw new InvalidDataException("manifest 文件缺失。"); var target=Path.Combine(dir,file.Key); Directory.CreateDirectory(Path.GetDirectoryName(target)!); e.ExtractToFile(target); using var fs=File.OpenRead(target); var actual=Convert.ToHexString(SHA256.HashData(fs)); if(!actual.Equals(file.Value,StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException("文件 SHA-256 校验失败。"); }
            var targetVersion=Path.Combine(versions,manifest.Version); if(Directory.Exists(targetVersion)) Directory.Delete(targetVersion,true); Directory.Move(dir,targetVersion);
            var previous=State.CurrentVersion; Save(State with { PreviousVersion=previous, PendingVersion=manifest.Version, Status="updating", UpdatedAt=DateTimeOffset.UtcNow });
            try
            {
                SwitchCurrent(manifest.Version);
                if (healthCheck is not null && !await healthCheck(CurrentPath, token))
                {
                    if (State.PreviousVersion is null)
                    {
                        if (Directory.Exists(CurrentPath)) Directory.Delete(CurrentPath, true);
                        Save(State with { CurrentVersion = null, PreviousVersion = null, PendingVersion = null, Status = "failed", UpdatedAt = DateTimeOffset.UtcNow });
                        throw new InvalidDataException("首次安装健康检查失败，已移除候选版本。");
                    }
                    if (!Rollback()) throw new InvalidDataException("新版本健康检查失败，且无法回滚。");
                    throw new InvalidDataException("新版本健康检查失败，已自动回滚。");
                }
                Save(State with { CurrentVersion=manifest.Version, PendingVersion=null, Status="running", UpdatedAt=DateTimeOffset.UtcNow }); return manifest.Version;
            }
            catch
            {
                if (State.Status == "updating")
                {
                    if (State.PreviousVersion is not null) { try { Rollback(); } catch { } }
                    if (State.Status == "updating") Save(State with { PendingVersion = null, Status = "recovery-required", UpdatedAt = DateTimeOffset.UtcNow });
                }
                throw;
            }
        } catch { try{Directory.Delete(dir,true);}catch{} throw; }
    }
    private bool IsValidVersion(string? version)
    {
        if (string.IsNullOrWhiteSpace(version) || version.Trim() != version || version is "." or ".." || Path.IsPathRooted(version)) return false;
        if (version.Contains('/') || version.Contains('\\') || version.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0) return false;
        try { return string.Equals(Path.GetDirectoryName(Path.GetFullPath(Path.Combine(versions, version))), versions, StringComparison.OrdinalIgnoreCase); }
        catch { return false; }
    }

    private void SwitchCurrent(string version)
    {
        var source = Path.Combine(versions, version); if (!Directory.Exists(source)) throw new DirectoryNotFoundException(source);
        var next = CurrentPath + ".new"; var old = CurrentPath + ".old";
        if (Directory.Exists(next)) Directory.Delete(next, true); CopyDirectory(source, next);
        try { if (Directory.Exists(old)) Directory.Delete(old, true); if (Directory.Exists(CurrentPath)) Directory.Move(CurrentPath, old); Directory.Move(next, CurrentPath); if (Directory.Exists(old)) Directory.Delete(old, true); }
        catch { try { if (Directory.Exists(next)) Directory.Delete(next, true); if (!Directory.Exists(CurrentPath) && Directory.Exists(old)) Directory.Move(old, CurrentPath); } catch { } throw; }
    }
    private static void CopyDirectory(string source, string target)
    { Directory.CreateDirectory(target); foreach (var file in Directory.EnumerateFiles(source, "*", SearchOption.AllDirectories)) { var rel=Path.GetRelativePath(source,file); var dest=Path.Combine(target,rel); Directory.CreateDirectory(Path.GetDirectoryName(dest)!); File.Copy(file,dest,true); } }
    public bool Rollback()
    { if(State.PreviousVersion is not { } old || !Directory.Exists(Path.Combine(versions,old))) return false; SwitchCurrent(old); Save(State with { CurrentVersion=old, PendingVersion=null, Status="rolled-back", UpdatedAt=DateTimeOffset.UtcNow }); return true; }
    public void Stop(){ if(supervisor is not null && !supervisor.IsCancellationRequested) supervisor.Cancel(); if(child is not null) try{child.Kill(true);}catch{} }
    public async ValueTask DisposeAsync(){ Stop(); try { if(running is not null) await running; } finally { supervisor?.Dispose(); } }
}

public static class HawkAgentService
{
    public static ProcessStartInfo ServiceCommand(string executable, string root, string library, int port = 27371) => new("sc.exe") { UseShellExecute=false, CreateNoWindow=true, ArgumentList={"create","HawkAgent","binPath=",$"\"{executable}\" --service --root \"{root}\" --library \"{library}\" --port {port}","start=","auto"} };
}
