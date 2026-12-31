using System.IO;
using System.IO.Compression;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Hawk.Win.Core;
using Xunit;

public sealed class HawkAgentTests
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { WriteIndented = true };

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

    private static async Task<(string Path, string Sha)> MakePackage(string root, string version, string content, RSA key)
    {
        var path = Path.Combine(root, $"hawk-{version}.zip");
        var files = new Dictionary<string, string>
        {
            ["app.txt"] = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(content))),
            ["hawk-daemon.exe"] = Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes($"daemon-{content}")))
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
            await WriteEntry(zip, "hawk-daemon.exe", Encoding.UTF8.GetBytes($"daemon-{content}"));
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
