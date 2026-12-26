using System.Diagnostics;
using System.IO.Compression;
using System.Net.Http.Json;
using System.Reflection;
using System.Security.Cryptography;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace Hawk.Win.Core;

internal record UpdateInfo(string Version, Uri Package, Uri Checksum);

internal static class Updates
{
    private const string Repo = "soryu-ryouji/hawk";
    private static readonly string[] PackageFiles = ["hawk-daemon.exe", "hawk-media.exe", "hawk.exe"];
    private static readonly HttpClient Client = new() { Timeout = TimeSpan.FromMinutes(5) };
    private static readonly Assembly Assembly = typeof(Updates).Assembly;
    private static readonly string Build = Assembly.GetCustomAttribute<AssemblyInformationalVersionAttribute>()!.InformationalVersion;
    private static readonly bool Lite = Assembly.GetCustomAttributes<AssemblyMetadataAttribute>().Any(a => a.Key == "Package" && a.Value == "lite");
    internal static bool Published => Assembly.GetCustomAttributes<AssemblyMetadataAttribute>().Any(a => a.Key == "Package" && a.Value is "full" or "lite");
    internal static string Package => Lite ? "hawk-win-x64-lite.zip" : "hawk-win-x64.zip";
    internal static string Current => Build.Split('+')[0] + (Lite ? " · 轻量版" : "");
    private record Asset(string Name, [property: JsonPropertyName("browser_download_url")] Uri Url);
    private record Release([property: JsonPropertyName("tag_name")] string Tag, string? Body, Asset[] Assets);
    static Updates() => Client.DefaultRequestHeaders.UserAgent.ParseAdd("hawk-win/0.1");

    public static async Task<UpdateInfo?> Check(string channel, CancellationToken token)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(15));
        var nightly = channel == "nightly";
        var route = nightly ? "tags/nightly" : "latest";
        var release = await Client.GetFromJsonAsync<Release>($"https://api.github.com/repos/{Repo}/releases/{route}", timeout.Token)
            ?? throw new IOException("无法读取发布信息。");
        var version = release.Tag;
        if (nightly)
        {
            var match = Regex.Match(release.Body ?? "", @"<!-- hawk-nightly-sha: ([a-f0-9]{40}) -->");
            if (!match.Success) throw new IOException("缺少 nightly 构建标识。");
            if (Build.EndsWith(match.Groups[1].Value, StringComparison.OrdinalIgnoreCase)) return null;
            version += " · " + match.Groups[1].Value[..7];
        }
        else
        {
            if (!Version.TryParse(release.Tag.TrimStart('v'), out var next)) throw new IOException("无法解析稳定版版本号。");
            if (next <= Version.Parse(Build.Split('+', '-')[0])) return null;
        }
        Uri Find(string file) => release.Assets.FirstOrDefault(a => a.Name == file && a.Url.Scheme == "https" && a.Url.Host == "github.com" &&
            a.Url.AbsolutePath == $"/{Repo}/releases/download/{release.Tag}/{file}")?.Url ?? throw new IOException("此发布尚无 Windows 原生版更新包或校验文件。");
        return new(version, Find(Package), Find(Package + ".sha256"));
    }

    internal static void Extract(Stream zip, string hash, string directory)
    {
        if (!Convert.ToHexString(SHA256.HashData(zip)).Equals(hash.Trim(), StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException("更新包 SHA-256 校验失败。");
        zip.Position = 0;
        using var archive = new ZipArchive(zip, ZipArchiveMode.Read, true);
        if (archive.Entries.Count != PackageFiles.Length || PackageFiles.Any(f => archive.GetEntry(f) is not { Length: > 0 and < 536870912 }))
            throw new InvalidDataException("不是有效的 Windows 原生版安装包。");
        foreach (var name in PackageFiles) archive.GetEntry(name)!.ExtractToFile(Path.Combine(directory, name));
    }

    public static async Task<string> Download(UpdateInfo update, IProgress<long> progress, CancellationToken token)
    {
        var hash = await Client.GetStringAsync(update.Checksum, token);
        var stage = Directory.CreateDirectory(Path.Combine(AppContext.BaseDirectory, ".hawk-update-" + Guid.NewGuid().ToString("N")));
        try
        {
            await using var source = await Client.GetStreamAsync(update.Package, token);
            await using var temp = new FileStream(Path.Combine(stage.FullName, Package), FileMode.CreateNew, FileAccess.ReadWrite,
                FileShare.None, 81920, FileOptions.DeleteOnClose | FileOptions.Asynchronous);
            var buffer = new byte[131072];
            int length;
            while ((length = await source.ReadAsync(buffer, token)) != 0)
            {
                if (temp.Position + length > 512L * 1024 * 1024) throw new InvalidDataException("更新包超出限制。");
                await temp.WriteAsync(buffer.AsMemory(0, length), token);
                progress.Report(temp.Position);
            }
            temp.Position = 0;
            await Task.Run(() => Extract(temp, hash, stage.FullName), token);
            return stage.FullName;
        }
        catch { stage.Delete(true); throw; }
    }

    // 安装目录可含用户的其他文件，不能像 Electron 包那样替换整个目录。
    public static void Install(string stage)
    {
        var info = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"))
        {
            UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = AppContext.BaseDirectory,
            ArgumentList = { "-NoProfile", "-NonInteractive", "-Command", """
                $ErrorActionPreference='Stop'
                $stage=$env:HAWK_UPDATE_STAGE
                $files=$env:HAWK_UPDATE_FILES -split ','
                $app=Join-Path $PWD 'hawk.exe'
                $old=Get-Process -Id $env:HAWK_UPDATE_PID -ErrorAction SilentlyContinue
                if ($old -and !$old.WaitForExit(30000)) { exit 1 }
                $added=@()
                try {
                  foreach ($file in $files) {
                    $target=Join-Path $PWD $file
                    if (Test-Path -LiteralPath $target) {
                      [IO.File]::Replace((Join-Path $stage $file),$target,(Join-Path $stage ($file+'.bak')))
                    } else {
                      [IO.File]::Copy((Join-Path $stage $file),$target)
                      $added+=$target
                    }
                  }
                  Start-Process -FilePath $app
                } catch {
                  $_ | Out-File (Join-Path $stage 'install.log')
                  foreach ($file in $files) {
                    $backup=Join-Path $stage ($file+'.bak')
                    if (Test-Path -LiteralPath $backup) { [IO.File]::Replace($backup,(Join-Path $PWD $file),$null) }
                  }
                  foreach ($target in $added) { if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Force } }
                  Start-Process -FilePath $app
                  exit 1
                }
                Remove-Item -LiteralPath $stage -Recurse -Force
                """ }
        };
        info.Environment["HAWK_UPDATE_STAGE"] = stage;
        info.Environment["HAWK_UPDATE_FILES"] = string.Join(',', PackageFiles);
        info.Environment["HAWK_UPDATE_PID"] = Environment.ProcessId.ToString();
        Process.Start(info)?.Dispose();
    }
}
