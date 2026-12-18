using System.Text.RegularExpressions;

namespace Hawk.Win.Core;

internal static class CacheStorage
{
    public static string Default => Path.Combine(Preferences.DirectoryPath, "cache");
    public static void Validate(string root, string current, string target)
    {
        static bool Inside(string path, string parent)
        {
            var relative = Path.GetRelativePath(parent, path);
            return !Path.IsPathRooted(relative) && relative != ".." && !relative.StartsWith(@"..\", StringComparison.Ordinal);
        }
        if (Inside(target, root)) throw new IOException("缓存目录不能位于素材库内。");
        if (Inside(target, current) || Inside(current, target)) throw new IOException("两个缓存目录不能相同或互相包含。");
        if (Directory.Exists(target) && Directory.EnumerateFileSystemEntries(target).Any()) throw new IOException("请选择空目录。");
    }

    // 缓存父目录可能包含其他应用的数据。只处理 daemon 命名的缩略图，不跟随链接。
    public static List<string> Copy(string source, string target)
    {
        Directory.CreateDirectory(target);
        var copied = new List<string>();
        if (!Directory.Exists(source)) return copied;
        var options = new EnumerationOptions { AttributesToSkip = FileAttributes.ReparsePoint, IgnoreInaccessible = false };
        try
        {
            foreach (var folder in Directory.EnumerateDirectories(source, "*", options))
            {
                if (!Regex.IsMatch(Path.GetFileName(folder), "_[a-f0-9]{16}$")) continue;
                foreach (var thumbs in Directory.EnumerateDirectories(folder, "thumbnails", options))
                foreach (var size in Directory.EnumerateDirectories(thumbs, "*", options))
                {
                    if (Path.GetFileName(size) is not ("512" or "1024")) continue;
                    var destination = Directory.CreateDirectory(Path.Combine(target, Path.GetRelativePath(source, size)));
                    foreach (var image in Directory.EnumerateFiles(size, "*.webp", options))
                    {
                        if (!Regex.IsMatch(Path.GetFileNameWithoutExtension(image), "^[a-f0-9]{64}$")) continue;
                        File.Copy(image, Path.Combine(destination.FullName, Path.GetFileName(image)));
                        copied.Add(image);
                    }
                }
            }
            return copied;
        }
        catch
        {
            foreach (var image in copied) File.Delete(Path.Combine(target, Path.GetRelativePath(source, image)));
            throw;
        }
    }

    public static void RemoveOriginals(List<string> copied)
    {
        foreach (var image in copied) File.Delete(image);
        var dirs = copied.Select(Path.GetDirectoryName).Distinct().ToArray();
        for (var level = 0; level < 3; level++)
        {
            foreach (var path in dirs)
                if (!Directory.EnumerateFileSystemEntries(path!).Any()) Directory.Delete(path!);
            dirs = dirs.Select(p => Path.GetDirectoryName(p)).Distinct().ToArray();
        }
    }
}
