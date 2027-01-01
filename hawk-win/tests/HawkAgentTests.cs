using System.IO;
using System.IO.Compression;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Hawk.Win.Core;
using Xunit;

public sealed class HawkAgentTests
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { WriteIndented = true };

    [Theory]
    [InlineData("")]
    [InlineData(".")]
    [InlineData("..")]
    [InlineData("../escape")]
    [InlineData("nested/2.0.0")]
    [InlineData("nested\\2.0.0")]
    [InlineData("/absolute")]
    public async Task ManifestVersionCannotEscapeVersionsDirectory(string version)
    {
        var work = Directory.CreateTempSubdirectory("hawk-agent-version-");
        try
        {
            using var key = RSA.Create(2048);
            var package = await MakePackage(work.FullName, version, "candidate", key);
            var install = Path.Combine(work.FullName, "install");
            await using var agent = new HawkAgent(install, architecture: "x64");
            var error = await Record.ExceptionAsync(() => agent.InstallPackageAsync(package.Path, package.Sha, key.ExportSubjectPublicKeyInfoPem(), CancellationToken.None));
            Assert.IsType<InvalidDataException>(error);
            Assert.Contains("manifest.Version", error.Message);
            Assert.Equal("stopped", agent.State.Status);
            Assert.Null(agent.State.CurrentVersion);
            Assert.True(Directory.Exists(install));
        }
        finally
        {
            if (Directory.Exists(work.FullName)) Directory.Delete(work.FullName, true);
        }
    }

    [Fact]
    public async Task FirstInstallHealthFailureRemovesCandidate()
    {
        var work = Directory.CreateTempSubdirectory("hawk-agent-first-health-");
        try
        {
            using var key = RSA.Create(2048);
            var package = await MakePackage(work.FullName, "1.0.0", "v1", key);
            await using var agent = new HawkAgent(Path.Combine(work.FullName, "install"), architecture: "x64");
            var error = await Record.ExceptionAsync(() => agent.InstallPackageAsync(package.Path, package.Sha, key.ExportSubjectPublicKeyInfoPem(), CancellationToken.None, (_, _) => Task.FromResult(false)));
            Assert.Contains("首次安装健康检查失败", error.Message);
            Assert.Equal("failed", agent.State.Status);
            Assert.Null(agent.State.CurrentVersion);
            Assert.Null(agent.State.PendingVersion);
            Assert.False(Directory.Exists(agent.CurrentPath));
        }
        finally
        {
            if (Directory.Exists(work.FullName)) Directory.Delete(work.FullName, true);
        }
    }

    [Fact]
    public async Task ProductionUpdateEntryRollsBackUnhealthyCandidate()
    {
        var work = Directory.CreateTempSubdirectory("hawk-agent-production-update-");
        try
        {
            using var key = RSA.Create(2048);
            var publicKey = key.ExportSubjectPublicKeyInfoPem();
            var v1 = await MakePackage(work.FullName, "1.0.0", "v1", key);
            var v2 = await MakePackage(work.FullName, "2.0.0", "v2", key);
            var install = Path.Combine(work.FullName, "install");
            await using (var agent = new HawkAgent(install, architecture: "x64"))
                await agent.InstallPackageAsync(v1.Path, v1.Sha, publicKey, CancellationToken.None, (_, _) => Task.FromResult(true));
            var keyPath = Path.Combine(work.FullName, "public.pem");
            await File.WriteAllTextAsync(keyPath, publicKey);
            var options = HawkServiceOptions.Parse([
                "--update", "--root", install, "--library", work.FullName,
                "--update-package", v2.Path, "--update-sha256", v2.Sha, "--update-public-key", keyPath
            ]) with { HealthTimeout = TimeSpan.FromMilliseconds(200) };
            var error = await Record.ExceptionAsync(() => options.InstallUpdateAsync(CancellationToken.None));
            Assert.Contains("已自动回滚", error.Message);
            await using var verify = new HawkAgent(install, architecture: "x64");
            Assert.Equal("rolled-back", verify.State.Status);
            Assert.Equal("v1", Current(install));
        }
        finally
        {
            if (Directory.Exists(work.FullName)) Directory.Delete(work.FullName, true);
        }
    }

    [Fact]
    public async Task ProductionUpdateAcceptsHealthyRealDaemon()
    {
        var work = Directory.CreateTempSubdirectory("hawk-agent-real-daemon-");
        try
        {
            using var key = RSA.Create(2048);
            var package = await MakePackage(work.FullName, "1.0.0", "v1", key, Path.Combine(AppContext.BaseDirectory, "hawk-daemon.exe"));
            var install = Path.Combine(work.FullName, "install");
            var library = Directory.CreateDirectory(Path.Combine(work.FullName, "library")).FullName;
            var keyPath = Path.Combine(work.FullName, "public.pem");
            await File.WriteAllTextAsync(keyPath, key.ExportSubjectPublicKeyInfoPem());
            var reservation = new TcpListener(IPAddress.Loopback, 0);
            reservation.Start();
            var port = ((IPEndPoint)reservation.LocalEndpoint).Port;
            reservation.Stop();
            var options = HawkServiceOptions.Parse([
                "--update", "--root", install, "--library", library, "--port", port.ToString(),
                "--update-package", package.Path, "--update-sha256", package.Sha, "--update-public-key", keyPath
            ]) with { HealthTimeout = TimeSpan.FromSeconds(15) };
            var installed = await options.InstallUpdateAsync(CancellationToken.None);
            Assert.Equal("1.0.0", installed);
            await using var verify = new HawkAgent(install, architecture: "x64");
            Assert.Equal("running", verify.State.Status);
            Assert.Equal("1.0.0", verify.State.CurrentVersion);
            Assert.Equal("v1", Current(install));
        }
        finally
        {
            if (Directory.Exists(work.FullName)) Directory.Delete(work.FullName, true);
        }
    }

    [Fact]
    public async Task FileLockLeavesRecoverableStateAndRecoverRetriesRollback()
    {
        var work = Directory.CreateTempSubdirectory("hawk-agent-lock-");
        try
        {
            using var key = RSA.Create(2048);
            var publicKey = key.ExportSubjectPublicKeyInfoPem();
            var v1 = await MakePackage(work.FullName, "1.0.0", "v1", key);
            var v2 = await MakePackage(work.FullName, "2.0.0", "v2", key);
            var install = Path.Combine(work.FullName, "install");
            await using var agent = new HawkAgent(install, architecture: "x64");
            await agent.InstallPackageAsync(v1.Path, v1.Sha, publicKey, CancellationToken.None, (_, _) => Task.FromResult(true));

            var locked = Path.Combine(agent.CurrentPath, "hawk-daemon.exe");
            using var stream = new FileStream(locked, FileMode.Open, FileAccess.Read, FileShare.Read);
            var error = await Record.ExceptionAsync(() => agent.InstallPackageAsync(v2.Path, v2.Sha, publicKey, CancellationToken.None));
            Assert.NotNull(error);
            Assert.NotEqual("updating", agent.State.Status);
            Assert.Equal("v1", Current(install));
            if (agent.State.Status == "recovery-required")
            {
                stream.Dispose();
                agent.Recover();
            }
            Assert.Equal("rolled-back", agent.State.Status);
            Assert.Equal("v1", Current(install));
        }
        finally
        {
            if (Directory.Exists(work.FullName)) Directory.Delete(work.FullName, true);
        }
    }

    private static string Current(string install)
    {
        var path = Path.Combine(install, "current", "app.txt");
        return File.Exists(path) ? File.ReadAllText(path) : "<missing>";
    }

    private static async Task<(string Path, string Sha)> MakePackage(string root, string version, string content, RSA key, string? daemonPath = null)
    {
        var path = Path.Combine(root, $"hawk-{Guid.NewGuid():N}.zip");
        var daemon = daemonPath is null ? Encoding.UTF8.GetBytes($"daemon-{content}") : await File.ReadAllBytesAsync(daemonPath);
        var files = new Dictionary<string, string>
        {
            ["app.txt"] = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(content))),
            ["hawk-daemon.exe"] = Convert.ToHexString(SHA256.HashData(daemon))
        };
        var unsigned = new AgentManifest(version, "x64", files, "");
        var signed = JsonSerializer.Serialize(new { unsigned.Version, unsigned.Architecture, unsigned.Files }, Json);
        var signature = Convert.ToBase64String(key.SignData(Encoding.UTF8.GetBytes(signed), HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1));
        var manifest = unsigned with { Signature = signature };
        await using (var output = File.Create(path))
        {
            using var zip = new ZipArchive(output, ZipArchiveMode.Create);
            await WriteEntry(zip, "manifest.json", JsonSerializer.SerializeToUtf8Bytes(manifest, Json));
            await WriteEntry(zip, "app.txt", Encoding.UTF8.GetBytes(content));
            await WriteEntry(zip, "hawk-daemon.exe", daemon);
        }
        await using var input = File.OpenRead(path);
        return (path, Convert.ToHexString(await SHA256.HashDataAsync(input)));
    }

    private static async Task WriteEntry(ZipArchive zip, string name, byte[] bytes)
    {
        var entry = zip.CreateEntry(name);
        await using var stream = entry.Open();
        await stream.WriteAsync(bytes);
    }
}
