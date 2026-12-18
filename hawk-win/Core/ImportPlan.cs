namespace Hawk.Win.Core;

internal sealed class ImportPlan
{
    public List<(string File, View Target)> Files { get; } = [];
    public HashSet<string> Directories { get; } = [];

    // 先固定快照再建目录，避免将导入过程中创建的副本再次递归收集。
    public static ImportPlan Collect(string[] paths, View destination, bool structured, CancellationToken token)
    {
        var plan = new ImportPlan();
        foreach (var path in paths) Visit(Path.TrimEndingDirectorySeparator(path), destination);
        return plan;

        void Visit(string path, View target)
        {
            token.ThrowIfCancellationRequested();
            var name = Path.GetFileName(path);
            var attributes = File.GetAttributes(path);
            if (name.StartsWith('.') || (attributes & (FileAttributes.Hidden | FileAttributes.System | FileAttributes.ReparsePoint)) != 0) return;
            if (!attributes.HasFlag(FileAttributes.Directory))
            {
                plan.Files.Add((path, target));
                return;
            }
            if (name.Length == 0) throw new IOException("请选择具体的文件夹，不支持导入整块磁盘。");
            if (structured)
            {
                var folder = target.FolderPath == "" ? name : $"{target.FolderPath}/{name}";
                plan.Directories.Add(folder);
                target = new(Scope.Folder, name, folder);
            }
            foreach (var child in Directory.EnumerateFileSystemEntries(path)) Visit(child, target);
        }
    }

    public async Task EnsureFolders(LibrarySession session)
    {
        foreach (var path in Directories.OrderBy(d => d.Count(c => c == '/')))
        {
            var name = Path.GetFileName(path);
            try { await session.Api.Post<Folder>("folder/create", new { name, parent_path = BatchChange.Parent(path) }, session.Token); }
            catch (HawkApi.ExistsException) { /* 已有同名目录，合并导入。 */ }
        }
    }
}
