using System.Windows;
using System.Windows.Controls;
using Hawk.Win.Core;
using Microsoft.Win32;

namespace Hawk.Win;

public partial class SettingsDialog
{
    private async void ShowRemoteStorage()
    {
        if (session.Api.Cache is not { } cache) return;
        RemoteStorage.Visibility = Visibility.Visible;
        var options = cache.Settings;
        DiskEnabled.IsChecked = options.Enabled;
        DiskMetadata.IsChecked = options.Metadata;
        DiskImages.IsChecked = options.Images;
        DiskThumbs.IsChecked = options.Thumbnails;
        DiskVideos.IsChecked = options.Videos;
        DiskUploads.IsChecked = options.Uploads;
        DiskLimit.Text = options.LimitGB.ToString();
        DiskPath.Text = cache.Root;
        try { DiskUsage.Text = "已占用 " + Asset.FormatSize(await Task.Run(cache.Usage)); }
        catch (Exception error) { Notify(error.Message, true); }
    }

    private async void SaveRemoteSettings(object sender, RoutedEventArgs e)
    {
        if (session.Api.Cache is not { } cache) return;
        if (!int.TryParse(DiskLimit.Text, out int limit)) { Notify("请输入整数容量。", true); return; }
        try
        {
            var options = new RemoteCache.Options(DiskEnabled.IsChecked == true, limit, cache.Settings.Parent,
                DiskMetadata.IsChecked == true, DiskThumbs.IsChecked == true, DiskImages.IsChecked == true,
                DiskVideos.IsChecked == true, DiskUploads.IsChecked == true);
            await Task.Run(() => cache.Configure(options));
            ShowRemoteStorage();
            Notify("缓存设置已保存");
        }
        catch (Exception error) { Notify(error.Message, true); }
    }

    private async void ChooseRemoteDirectory(object sender, RoutedEventArgs e)
    {
        if (session.Api.Cache is not { } cache) return;
        var picker = new OpenFolderDialog { Title = "选择远程缓存父目录" };
        if (picker.ShowDialog(Window.GetWindow(this)) != true || !Confirm("切换缓存目录？已有缓存和常驻文件仍留在原目录，不会迁移。")) return;
        try
        {
            var options = cache.Settings with { Parent = picker.FolderName };
            await Task.Run(() => cache.Configure(options));
            ShowRemoteStorage();
        }
        catch (Exception error) { Notify(error.Message, true); }
    }

    private async void ClearRemoteCache(object sender, RoutedEventArgs e)
    {
        if (session.Api.Cache is not { } cache || !Confirm("清理当前库在本机的非常驻缓存？远程原件不会删除。")) return;
        try { await Task.Run(() => cache.Trim(true)); ShowRemoteStorage(); }
        catch (Exception error) { Notify(error.Message, true); }
    }

    private void ChangeCache(object sender, RoutedEventArgs e)
    {
        var picker = new OpenFolderDialog { Title = "选择缓存父目录" };
        if (picker.ShowDialog(Window.GetWindow(this)) != true) return;
        Migrate(picker.FolderName);
    }

    internal event Action<string>? MigrateRequested;
    private void ResetCache(object sender, RoutedEventArgs e) => Migrate(CacheStorage.Default);
    private void Migrate(string target)
    {
        try
        {
            CacheStorage.Validate(session.Root!, CachePath.Text, target);
            if (Confirm($"将已缓存的缩略图迁移至「{target}」并重新打开素材库？")) MigrateRequested?.Invoke(target);
        }
        catch (Exception error) { Notify(error.Message, true); }
    }

    private async void Reindex(object sender, RoutedEventArgs e)
    {
        if (!Confirm("重新构建整个素材库的索引？此操作可能耗时较长。")) return;
        try { await session.Api.Post("library/reindex", new { }, session.Token); Notify("已提交索引重建"); Changed?.Invoke(); }
        catch (Exception error) { Notify(error.Message, true); }
    }

    private void ScanDuplicates(object sender, RoutedEventArgs e) => LoadDuplicates(0);

    private async void LoadDuplicates(int offset)
    {
        Scanning.IsEnabled = false;
        Duplicates.Children.Clear();
        const int limit = 10;
        try
        {
            var page = await session.Api.Post<DuplicatePage>("item/duplicates", new { limit, offset }, session.Token);
            if (offset > 0 && page.Groups.Length == 0) { LoadDuplicates(Math.Max(0, offset - limit)); return; }
            var prev = Option("上一页", () => LoadDuplicates(offset - limit));
            prev.IsEnabled = offset > 0;
            var next = Option("下一页", () => LoadDuplicates(offset + limit));
            next.IsEnabled = offset + limit < page.Total;
            Duplicates.Children.Add(Row(page.Total == 0 ? "没有重复图片" : $"{offset + 1}–{offset + page.Groups.Length} / {page.Total} 组", prev, next));
            foreach (var group in page.Groups)
            {
                var panel = new StackPanel { Margin = new Thickness(0, 10, 0, 0) };
                Duplicates.Children.Add(panel);
                var image = new Image { Height = 65, HorizontalAlignment = HorizontalAlignment.Left };
                panel.Children.Add(image);
                PreviewDuplicate(group.Id, image);
                var choices = new Dictionary<CheckBox, Detail>();
                foreach (var entry in group.Entries)
                {
                    var box = new CheckBox { Style = null, Foreground = Foreground, Content = entry.Item.Path, ToolTip = entry.Item.Path, Margin = new Thickness(0, 4, 0, 4) };
                    choices[box] = entry.Item;
                    panel.Children.Add(box);
                }
                panel.Children.Add(Option("将勾选位置移入回收站", async () =>
                {
                    var selected = choices.Where(kv => kv.Key.IsChecked == true).Select(kv => kv.Value).ToArray();
                    if (selected.Length == 0 || selected.Length == choices.Count) { Notify("请勾选要删除的位置，至少保留一份。", true); return; }
                    if (!Confirm($"将选中的 {selected.Length} 个重复位置移入回收站？")) return;
                    Scanning.IsEnabled = false;
                    try
                    {
                        foreach (var item in selected) await session.Api.Post("item/delete", new Location(item.Id, item.Path), session.Token);
                        Notify($"已移入回收站 {selected.Length} 项");
                    }
                    catch (Exception error) { Notify(error.Message, true); }
                    finally { Changed?.Invoke(); LoadDuplicates(offset); }
                }));
            }
        }
        catch (Exception error) { Notify(error.Message, true); }
        finally { Scanning.IsEnabled = true; }
    }

    private async void PreviewDuplicate(string id, Image image)
    {
        try { image.Source = await session.Images.Load(ImageKey.Thumbnail(id), session.Token); }
        catch (Exception error) { image.ToolTip = error.Message; }
    }
}
