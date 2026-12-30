using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;
using Hawk.Win.Core;
using Xunit;

namespace Hawk.Win.Tests;

// 在 STA 中用真实导航行做命中测试，再通过正式拖放处理器写入临时库。不移动系统鼠标。
internal static class DragSmoke
{
    internal static async Task Run()
    {
        var directory = Directory.CreateTempSubdirectory("hawk-drag-test-");
        var root = directory.CreateSubdirectory("library");
        var window = new Window { Width = 1100, Height = 700, ShowActivated = false, ShowInTaskbar = false, Opacity = 0 };
        try
        {
            using var session = LibrarySession.OpenLocal(root.FullName, directory.FullName);
            await session.Ready(_ => { });
            var api = session.Api;
            var token = session.Token;
            var file = Path.Combine(AppContext.BaseDirectory, "source.png");
            foreach (var name in new[] { "a", "b" }) await api.Post<ImportResult>("item/add", new { path = file, name }, token);
            await api.Post<Folder>("folder/create", new { name = "目标" }, token);
            await api.Post("category/create", new { name = "参考" }, token);
            await api.Post("tag/create", new { name = "风景" }, token);
            using var integration = new BrowserIntegration();
            var view = new LibraryView(session, new Preferences(), integration);
            window.Content = view;
            window.Show();
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(12));
            async Task Ready()
            {
                while (view.GridView.Items.Length != 2 || !view.IsEnabled || view.Busy.IsVisible) await Task.Delay(40, timeout.Token);
                view.UpdateLayout();
            }
            await Ready();
            const DragDropEffects allowed = DragDropEffects.Copy;
            foreach (var (row, label) in new[] { (6, "目标"), (8, "参考"), (10, "风景") })
            {
                view.GridView.Select(0);
                view.GridView.Select(1, ModifierKeys.Control);
                var selection = view.GridView.Selection;
                Assert.Equal(2, selection.Length);
                var item = Assert.IsType<ListBoxItem>(view.Navigation.ItemContainerGenerator.ContainerFromIndex(row));
                Assert.Contains(label, item.DataContext.ToString());
                var point = item.TranslatePoint(new Point(80, 14), view.Navigation);
                var data = view.DragData(selection);
                Assert.Equal(selection.Select(a => Path.GetFullPath(a.Path, root.FullName)), Assert.IsType<string[]>(data.GetData(DataFormats.FileDrop)));
                const DragDropEffects effect = DragDropEffects.Copy;
                Assert.Equal(DragDropEffects.None, view.DragAt(new Point(-5, -5), allowed, selection, data, false));
                Assert.Equal(effect, view.DragAt(point, allowed, selection, data, false));
                Assert.Equal("drop", item.Tag);
                Assert.Equal(effect, view.DragAt(point, allowed, selection, data, true));
                Assert.Null(item.Tag);
                await Ready();
                Assert.Equal(2, Directory.GetFiles(Path.Combine(root.FullName, "目标")).Length);
            }
            var detail = await api.DetailAsync(view.GridView.Items[0].Key, token);
            Assert.Equal(["参考"], detail.Categories);
            Assert.Equal(["风景"], detail.Tags);
        }
        finally { window.Close(); directory.Delete(true); }
    }
}
