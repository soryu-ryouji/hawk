using System.IO.Compression;
using System.Security.Cryptography;

namespace Hawk.Win.Core;

internal static class ClientAssets
{
    public static readonly Lazy<string> Web = new(() => Extract("web"));
    public static readonly Lazy<string> Plugins = new(() => Extract("plugins"));

    // 不向局域网网站目录放置插件、运行时、用户配置或密钥。
    private static string Extract(string name)
    {
        using var stream = typeof(ClientAssets).Assembly.GetManifestResourceStream(name + ".zip")!;
        var hash = Convert.ToHexStringLower(SHA256.HashData(stream));
        var root = Directory.CreateDirectory(Path.Combine(Preferences.DirectoryPath, "assets")).FullName;
        var path = Path.Combine(root, name + "-" + hash);
        if (Directory.Exists(path)) return path;
        var stage = Path.Combine(root, Guid.NewGuid().ToString("N"));
        try
        {
            stream.Position = 0;
            ZipFile.ExtractToDirectory(stream, stage);
            try { Directory.Move(stage, path); }
            catch (IOException) when (Directory.Exists(path)) { }
            return path;
        }
        finally { if (Directory.Exists(stage)) Directory.Delete(stage, true); }
    }
}
