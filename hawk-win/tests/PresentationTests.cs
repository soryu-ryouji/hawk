using System.IO;
using System.Windows.Threading;
using System.Windows.Media.Imaging;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;
using System.Windows.Shell;
using Hawk.Win.Core;
using Xunit;

namespace Hawk.Win.Tests;

public class PresentationTests
{
    // STA 加载真实 BAML。启动重连使用临时库和环回地址，不展示窗口或读取用户配置。
    [Fact]
    public async Task ShellAndWorkspaceUseCustomChromeAndAppDimensions()
    {
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var thread = new Thread(() =>
        {
            try
            {
                var app = new Application();
                app.Resources.MergedDictionaries.Add(new ResourceDictionary { Source = new Uri("/hawk;component/Theme.xaml", UriKind.Relative) });
                var shell = new MainWindow(new Preferences());
                Assert.Equal(WindowStyle.None, shell.WindowStyle);
                Assert.NotNull(shell.Icon);
                using var icon = Application.GetResourceStream(new Uri("/hawk;component/icon.ico", UriKind.Relative)).Stream;
                var frames = new IconBitmapDecoder(icon, BitmapCreateOptions.None, BitmapCacheOption.OnLoad).Frames;
                Assert.Equal([16, 24, 32, 48, 64, 128, 256], frames.Select(frame => frame.PixelWidth).Order());
                Assert.False(WindowChrome.GetWindowChrome(shell).UseAeroCaptionButtons);
                Assert.Equal(960, shell.MinWidth);
                using var peer = LibrarySession.Connect("localhost", "test");
                var settings = new Preferences();
                using var integration = new BrowserIntegration();
                var view = new LibraryView(peer, settings, integration);
                view.Measure(new Size(1440, 900));
                view.Arrange(new Rect(0, 0, 1440, 900));
                view.UpdateLayout();
                Assert.Equal(220, view.LeftColumn.ActualWidth);
                Assert.Equal(280, view.RightColumn.ActualWidth);
                Assert.Equal(940, view.GridView.ActualWidth);
                Assert.Equal(40, view.GridView.TranslatePoint(new Point(), view).Y);
                Assert.Equal(160, view.Zoom.Value);
                Assert.IsAssignableFrom<Geometry>(view.Sort.Content);
                Assert.True(WindowChrome.GetIsHitTestVisibleInChrome(view.Sort));
                var chrome = Assert.Single(view.LayoutRoot.Children.OfType<WindowControls>());
                Assert.Equal(126, chrome.ActualWidth);
                Assert.Equal(40, chrome.ActualHeight);
                Assert.Equal(1314, chrome.TranslatePoint(new Point(), view).X);
                Assert.True(WindowChrome.GetIsHitTestVisibleInChrome(chrome));
                Assert.True(view.Sort.ActualWidth > 0);
                Assert.True(view.Sort.TranslatePoint(new Point(), view).X < 1160);
                Assert.Equal(Color.FromRgb(0x1E, 0x1E, 0x1E), Assert.IsType<SolidColorBrush>(view.LayoutRoot.Background).Color);
                Assert.Equal(Color.FromRgb(0x9D, 0x9D, 0x9D), Assert.IsType<SolidColorBrush>(view.Sort.Foreground).Color);
                view.GridView.Show([new Asset("1", "sample.png", 512, 512, 0, 1024)], false);
                Assert.Equal("视图概览", view.InspectorHead.Text);
                Assert.StartsWith("1", view.Editor.Totals.Text);
                view.Measure(new Size(960, 600));
                view.Arrange(new Rect(0, 0, 960, 600));
                view.UpdateLayout();
                Assert.True(view.GridView.ActualWidth >= 500);
                Assert.True(view.SearchBox.ActualWidth >= 110);
                Assert.Equal(Visibility.Collapsed, view.ZoomGroup.Visibility);
                VerifyFilters(peer, integration);
                VerifyNavigationAndScrollbars(peer, integration);
                VerifySettings(peer);
                VerifyPrompt();
                VerifyBackgroundWindow();
                VerifyPreview(peer);
                var check = app.Dispatcher.InvokeAsync(async () =>
                {
                    await VerifyScrollFade();
                    await VerifyThumbnailRecovery();
                    await VerifyStartupConnection();
                    await VerifyBackgroundLocks();
                    await DragSmoke.Run();
                }).Task.Unwrap();
                var frame = new DispatcherFrame();
                check.GetAwaiter().OnCompleted(() => frame.Continue = false);
                Dispatcher.PushFrame(frame);
                check.GetAwaiter().GetResult();
                done.SetResult();
            }
            catch (Exception e) { done.SetException(e); }
        });
        thread.SetApartmentState(ApartmentState.STA);
        thread.Start();
        await done.Task.WaitAsync(TimeSpan.FromSeconds(45));
    }

    private static void Layout(FrameworkElement element, int width, int height)
    {
        element.Measure(new Size(width, height));
        element.Arrange(new Rect(0, 0, width, height));
        element.UpdateLayout();
    }

    private static void VerifyPreview(LibrarySession peer)
    {
        var preview = new PreviewOverlay(peer, [], 0);
        Assert.True(WindowChrome.GetIsHitTestVisibleInChrome(preview));
        Assert.Null(preview.FocusVisualStyle);
        preview.Counter.Text = "123 / 10000";
        preview.Position.Text = preview.Duration.Text = "1:02:03";
        foreach (var (width, height) in new[] { (960, 600), (1440, 900) })
        {
            preview.Viewport.Visibility = Visibility.Visible;
            preview.VideoSurface.Visibility = Visibility.Collapsed;
            Layout(preview, width, height);
            Assert.Equal(height, preview.Viewport.ActualHeight);
            Assert.Equal(Visibility.Collapsed, preview.VideoControls.Visibility);
            Assert.InRange(preview.NavigationBar.TranslatePoint(new Point(), preview).Y, height - 48, height - 32);

            preview.Viewport.Visibility = Visibility.Collapsed;
            preview.VideoSurface.Visibility = Visibility.Visible;
            Layout(preview, width, height);
            Assert.Equal(height, preview.VideoSurface.ActualHeight);
            Assert.InRange(preview.NavigationBar.TranslatePoint(new Point(), preview).Y, 0, 16);
            Assert.InRange(preview.VideoControls.ActualHeight, 28, 40);
            Assert.InRange(preview.VideoControls.TranslatePoint(new Point(), preview).Y, height - 56, height - 28);
            Assert.True(preview.Seek.ActualWidth > 240);
        }
    }

    private static IEnumerable<T> Descendants<T>(DependencyObject root) where T : DependencyObject
    {
        for (var i = 0; i < VisualTreeHelper.GetChildrenCount(root); i++)
        {
            var child = VisualTreeHelper.GetChild(root, i);
            if (child is T match) yield return match;
            foreach (var nested in Descendants<T>(child)) yield return nested;
        }
    }

    private static void VerifyFilters(LibrarySession peer, BrowserIntegration integration)
    {
        var settings = new Preferences { FilterBarVisible = true };
        var view = new LibraryView(peer, settings, integration);
        Layout(view, 1440, 900);
        Assert.Equal(Visibility.Visible, view.Filters.Visibility);
        Assert.Equal(Visibility.Collapsed, view.FilterBadge.Visibility);
        Assert.Equal(Visibility.Collapsed, view.ResetFilterButton.Visibility);
        view.GridView.Show([new Asset("1", "sample.png", 512, 512, 0, 1024)], false);
        view.RenderFilters(new(0, new(4320), "#8899AA", "webp"));
        Layout(view, 960, 600);
        Assert.Equal("4", view.FilterCount.Text);
        Assert.Equal(Visibility.Visible, view.ClearRatingButton.Visibility);
        Assert.Equal(Visibility.Visible, view.ClearFormatButton.Visibility);
        Assert.Equal(Visibility.Visible, view.ClearSizeButton.Visibility);
        Assert.Equal(Visibility.Visible, view.ColorFilter.Visibility);
        Assert.Equal(Visibility.Collapsed, view.ColorValue.Visibility);
        Assert.True(view.ColorFilter.TranslatePoint(new Point(view.ColorFilter.ActualWidth, 0), view.Filters).X
            <= view.PinFiltersButton.TranslatePoint(new Point(), view.Filters).X);
        Assert.Null(LayoutInformation.GetLayoutClip(view.ColorFilter));
        view.FilterToggle.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Layout(view, 960, 600);
        Assert.False(settings.FilterBarVisible);
        Assert.Equal(Visibility.Collapsed, view.Filters.Visibility);
        Assert.Equal(Visibility.Visible, view.FilterBadge.Visibility);
        Assert.Equal(40, view.GridView.TranslatePoint(new Point(), view).Y);
        view.FilterToggle.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Assert.Equal(Visibility.Visible, view.Filters.Visibility);
        Assert.Equal("4", view.FilterCount.Text);
        Assert.Single(view.GridView.Items);
    }

    private static Button FolderToggle(LibraryView target, string label) =>
        Descendants<Button>(target.Navigation).First(button =>
            button.DataContext is LibraryView.NavRow { Target: { Scope: Scope.Folder } } row && row.Label == label &&
            button.Content is Geometry && button.Visibility == Visibility.Visible);

    private static void VerifyNavigationAndScrollbars(LibrarySession peer, BrowserIntegration integration)
    {
        var settings = new Preferences { ExpandedFolders = new() { ["另一个库"] = ["Coser"] } };
        var view = new LibraryView(peer, settings, integration)
        {
            FontFamily = new FontFamily("Microsoft YaHei"),
            FontSize = 13,
            UseLayoutRounding = true,
        };
        var folders = new[]
        {
            new Folder("Coser", "Coser", 12, [
                new Folder("Coser/Asuka", "Asuka", 5, [
                    new Folder("Coser/Asuka/2024", "2024", 2, [new Folder("Coser/Asuka/2024/一月", "一月", 2, [])])]),
                new Folder("Coser/其他", "其他", 1, []),
            ]),
            new Folder("Camera", "Camera", 3, [new Folder("Camera/Raw", "Raw", 3, [])]),
            new Folder("Empty", "Empty", 0, []),
        };
        var catalog = new Catalog(
            new LibraryInfo("素材库", @"D:\素材"),
            new Folder("", "", 15, [.. folders, .. Enumerable.Range(1, 8).Select(i => new Folder($"目录{i}", $"目录{i}", 0, []))]),
            [new Taxon("分类一", 1)],
            [new Taxon("标签一", 1)],
            new Hidden([], [], []),
            new Dictionary<Scope, int>
            {
                [Scope.All] = 15, [Scope.Root] = 1, [Scope.Uncategorized] = 2, [Scope.Untagged] = 3, [Scope.Trash] = 0,
            },
            new Hidden([], [], []),
            new Dictionary<string, SortOrder>());

        view.BuildNavigation(catalog);
        Layout(view, 1440, 500);
        view.GridView.Show(Enumerable.Range(0, 3000).Select(i => new Asset($"{i}", $"sample-{i}.png", 512, 512, 0, 1024)).ToArray(), false);
        Layout(view, 1440, 500);

        static string[] Labels(LibraryView target) => target.Navigation.Items.Cast<LibraryView.NavRow>().Select(row => row.Label).ToArray();

        // 滚动条轨道必须是 8 DIP；WPF 主题默认的最小宽高会让它膨胀到 16.8 DIP。
        var navigationBar = Assert.Single(Descendants<ScrollBar>(view.Navigation),
            bar => bar.Orientation == Orientation.Vertical && bar.ActualHeight > 0);
        Assert.Equal(8, navigationBar.ActualWidth);
        var navigationThumb = Assert.Single(Descendants<Thumb>(navigationBar));
        Assert.Equal(8, navigationThumb.ActualWidth);
        Assert.Null(LayoutInformation.GetLayoutClip(navigationThumb));
        var galleryBar = Assert.Single(Descendants<ScrollBar>(view.GridView),
            bar => bar.Orientation == Orientation.Vertical && bar.ActualHeight > 0);
        Assert.Equal(8, galleryBar.ActualWidth);
        var galleryThumb = Assert.Single(Descendants<Thumb>(galleryBar));
        Assert.Equal(8, galleryThumb.ActualWidth);
        // 大量素材时 Track 会按系统按钮高度算出 8 DIP 的最短滑块并裁切 Thumb；应用资源必须把它抬到 16 DIP。
        Assert.Equal(16, galleryThumb.ActualHeight);
        Assert.Null(LayoutInformation.GetLayoutClip(galleryThumb));

        var key = "peer:" + peer.Peer?.PeerId;
        Assert.Equal(["Coser", "Camera", "Empty"], Labels(view).Where(label => label is "Coser" or "Camera" or "Empty"));
        Assert.DoesNotContain("Asuka", Labels(view));
        Assert.False(settings.ExpandedFolders.ContainsKey(key));
        Assert.Equal("全部素材", Assert.IsType<LibraryView.NavRow>(view.Navigation.SelectedItem).Label);

        // 筛选忽略折叠并展示祖先链；清空后恢复原来的折叠状态。
        view.Filter.Text = "2024";
        Layout(view, 1440, 500);
        Assert.Equal(["Coser", "Asuka", "2024"], Labels(view).Where(label => label is "Coser" or "Asuka" or "2024" or "Camera" or "Empty" or "其他"));
        view.Filter.Text = "";
        Layout(view, 1440, 500);
        Assert.DoesNotContain("Asuka", Labels(view));
        Assert.False(settings.ExpandedFolders.ContainsKey(key));

        var coser = FolderToggle(view, "Coser");
        Assert.Equal("展开子文件夹", coser.ToolTip);
        coser.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Layout(view, 1440, 500);
        Assert.Contains("Asuka", Labels(view));
        Assert.DoesNotContain("2024", Labels(view));
        Assert.Equal(["Coser"], settings.ExpandedFolders[key]);

        FolderToggle(view, "Asuka").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Layout(view, 1440, 500);
        Assert.Contains("2024", Labels(view));
        Assert.Contains("其他", Labels(view));
        Assert.Equal(["Coser", "Coser/Asuka"], settings.ExpandedFolders[key]);
        FolderToggle(view, "Coser").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Assert.DoesNotContain("Asuka", Labels(view));
        Assert.Equal(["Coser/Asuka"], settings.ExpandedFolders[key]);
        Assert.Equal(["Coser"], settings.ExpandedFolders["另一个库"]);

        var restored = new LibraryView(peer, settings, integration);
        restored.BuildNavigation(catalog);
        Layout(restored, 1440, 500);
        Assert.DoesNotContain("Asuka", Labels(restored));
        FolderToggle(restored, "Coser").RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Assert.Contains("2024", Labels(restored));
        restored.BuildNavigation(catalog with { Locks = new(["Coser"], [], []) });
        Assert.DoesNotContain("Asuka", Labels(restored));
        Assert.False(settings.ExpandedFolders.ContainsKey(key));

        void Toggle(string label, ModifierKeys modifiers) => view.ToggleFolders(
            view.Navigation.Items.Cast<LibraryView.NavRow>().Single(row => row.Label == label), modifiers);
        const ModifierKeys all = ModifierKeys.Control | ModifierKeys.Alt;
        Toggle("Coser", all);
        Assert.Contains("一月", Labels(view));
        Assert.Contains("Raw", Labels(view));
        Toggle("Coser", all);
        Assert.False(settings.ExpandedFolders.ContainsKey(key));
        Toggle("Coser", ModifierKeys.Alt);
        Assert.Contains("2024", Labels(view));
        Assert.DoesNotContain("一月", Labels(view));
        Assert.DoesNotContain("Raw", Labels(view));
        Toggle("Coser", ModifierKeys.Alt);
        Toggle("Coser", ModifierKeys.Control);
        Assert.Contains("Asuka", Labels(view));
        Assert.DoesNotContain("2024", Labels(view));
        Assert.Contains("Raw", Labels(view));
        Toggle("Asuka", ModifierKeys.None);
        view.RenameExpandedFolders("Coser", "Cos");
        view.BuildNavigation(catalog with { Root = new("", "", 15, [
            new Folder("Cos", "Cos", 12, [
                new Folder("Cos/Asuka", "Asuka", 5, [new Folder("Cos/Asuka/2024", "2024", 2, [])])]), folders[1]]) });
        Assert.Equal(["Camera", "Cos", "Cos/Asuka"], settings.ExpandedFolders[key]);
        Assert.Contains("2024", Labels(view));
    }

    private static async Task VerifyScrollFade()
    {
        var scroller = new ScrollViewer
        {
            HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            Content = new Border { Width = 5000, Height = 5000 },
        };
        Layout(scroller, 220, 100);
        var horizontal = Assert.Single(Descendants<ScrollBar>(scroller), bar => bar.Orientation == Orientation.Horizontal);
        var vertical = Assert.Single(Descendants<ScrollBar>(scroller), bar => bar.Orientation == Orientation.Vertical);
        var thumb = Assert.Single(Descendants<Thumb>(horizontal));
        Assert.Equal(8, thumb.ActualHeight);
        Assert.Equal(16, thumb.ActualWidth);
        Assert.Null(LayoutInformation.GetLayoutClip(thumb));
        var idle = SystemParameters.HighContrast ? 1d : 0d;
        Assert.Equal(idle, horizontal.Opacity);
        Assert.True(horizontal.IsHitTestVisible);
        Assert.NotNull(VisualTreeHelper.HitTest(horizontal, new Point(8, 4)));
        Assert.NotNull(VisualTreeHelper.HitTest(horizontal, new Point(120, 4)));

        scroller.ScrollToHorizontalOffset(500);
        Layout(scroller, 220, 100);
        await Task.Delay(100);
        Assert.Equal(1, horizontal.Opacity);
        Assert.Equal(idle, vertical.Opacity);
        scroller.LineDown();
        Layout(scroller, 220, 100);
        await Task.Delay(100);
        Assert.Equal(1, vertical.Opacity);

        await Task.Delay(1100);
        Assert.Equal(idle, horizontal.Opacity);
        Assert.Equal(idle, vertical.Opacity);
        Assert.Equal(8, horizontal.ActualHeight);
        Assert.Equal(8, vertical.ActualWidth);
    }

    private static void VerifySettings(LibrarySession peer)
    {
        var directory = Directory.CreateTempSubdirectory("hawk-win-prefs-");
        try
        {
            var path = Path.Combine(directory.FullName, "settings.json");
            var settings = Preferences.Read(path);
            settings.Remember(directory.FullName);
            using var integration = new BrowserIntegration();
            var view = new LibraryView(peer, settings, integration) { FontFamily = new FontFamily("Microsoft YaHei"), FontSize = 13, UseLayoutRounding = true };
            Layout(view, 1440, 900);
            view.SettingsButton.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            var dialog = Assert.Single(view.Layers.Children.OfType<DialogHost>());
            var panel = Assert.IsType<SettingsDialog>(dialog.Body.Content);
            Assert.False(view.LayoutRoot.IsHitTestVisible);
            Assert.True(WindowChrome.GetIsHitTestVisibleInChrome(dialog));
            Layout(view, 1440, 900);
            Assert.InRange(dialog.Frame.ActualWidth, 719, 721);
            Assert.InRange(dialog.Frame.ActualHeight, 569, 571);
            Assert.Equal(Visibility.Visible, panel.Appearance.Visibility);
            Assert.Equal(Visibility.Collapsed, panel.Sharing.Visibility);
            Assert.Equal(Visibility.Collapsed, panel.Scanning.Visibility);
            Assert.Equal("localhost:27375", panel.Address.Text);
            Assert.Equal(Visibility.Collapsed, panel.UpdateStatus.Visibility);
            panel.UpdateStatus.Text = "已是最新版本";
            panel.UpdateStatus.Visibility = Visibility.Visible;
            panel.Channel.SelectedValue = "off";
            Assert.Equal(Visibility.Collapsed, panel.UpdateStatus.Visibility);
            Assert.False(panel.CheckButton.IsEnabled);
            panel.Channel.SelectedValue = "stable";
            Assert.True(panel.CheckButton.IsEnabled);

            panel.SizePicker.Value = 224;
            panel.InspectorVisible.IsChecked = false;
            panel.HideClose.IsChecked = true;
            settings.SidebarWidth = 254;
            settings.FilterBarVisible = true;
            settings.InspectorWidth = 331;
            settings.ExpandedFolders = new() { [directory.FullName] = ["作品/2024"] };
            Layout(view, 1440, 900);
            Assert.Equal(224, view.Zoom.Value);
            Assert.Equal(0, view.RightColumn.ActualWidth);
            Assert.InRange(view.LeftColumn.ActualWidth, 253, 255);
            // 面板保持打开，泵送 Dispatcher 直到实际防抖计时器写盘。
            var frame = new DispatcherFrame();
            var timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(3) };
            settings.PropertyChanged += (_, e) =>
            {
                if (e.PropertyName == nameof(Preferences.SaveStatus) && settings.SaveStatus == "已自动保存")
                    frame.Continue = false;
            };
            timer.Tick += (_, _) => frame.Continue = false;
            timer.Start();
            Dispatcher.PushFrame(frame);
            timer.Stop();
            var restored = Preferences.Read(path);
            Assert.Equal(224, restored.TileHeight);
            Assert.True(restored.HidePreviewClose);
            Assert.False(restored.Inspector);
            Assert.Equal(254, restored.SidebarWidth);
            Assert.True(restored.FilterBarVisible);
            Assert.Equal(331, restored.InspectorWidth);
            Assert.Equal(["作品/2024"], restored.ExpandedFolders[directory.FullName]);
            Assert.Equal(directory.FullName, restored.LastLibrary);
            Assert.Equal("已自动保存", settings.SaveStatus);
            Layout(view, 960, 600);
            Assert.InRange(dialog.Frame.ActualHeight, 515, 517);
            panel.Search.Text = "局域网";
            Assert.Single(panel.Sections.Items.Cast<object>());
            Assert.Equal(Visibility.Visible, panel.Network.Visibility);
            Layout(view, 960, 600);
            panel.Search.Text = "开机自启动";
            Assert.Single(panel.Sections.Items.Cast<object>());
            Assert.Equal(Visibility.Visible, panel.Appearance.Visibility);
            Assert.Equal("开机自启动", panel.StartAtLogin.Content);
            Assert.Equal(Visibility.Collapsed, panel.StartAtLoginError.Visibility);
            Assert.False(panel.StartAtLogin.IsEnabled); // 测试宿主不能注册为登录项。
            panel.Search.Text = "不存在的设置";
            Assert.Equal(Visibility.Visible, panel.NoResults.Visibility);
            panel.Search.Clear();
            panel.Restore.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            view.Zoom.Value = 144;
            Assert.Equal(144, panel.SizePicker.Value);
            Assert.Equal(CloseAction.Tray, settings.CloseAction);
            Assert.Equal("收起到托盘", panel.CloseLabel.Text);
            settings.CloseAction = CloseAction.Taskbar;
            settings.PanelsVisible = false;
            settings.Collapsed = [Scope.Tag];
            dialog.CloseButton.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            Assert.Empty(view.Layers.Children.OfType<DialogHost>());
            Assert.True(view.LayoutRoot.IsHitTestVisible);
            restored = Preferences.Read(path);
            Assert.Equal(144, restored.TileHeight);
            Assert.Equal(220, restored.SidebarWidth);
            Assert.Equal(280, restored.InspectorWidth);
            Assert.False(restored.PanelsVisible);
            Assert.Equal(CloseAction.Taskbar, restored.CloseAction);
            Assert.Equal([Scope.Tag], restored.Collapsed);
            Assert.Single(directory.GetFiles());
            var reopened = new LibraryView(peer, restored, integration);
            Layout(reopened, 1440, 900);
            Assert.Equal(144, reopened.Zoom.Value);
            Assert.Equal(0, reopened.LeftColumn.ActualWidth);
            Assert.Equal(0, reopened.RightColumn.ActualWidth);

            // 失败时保留最后一次成功的文件，解除写保护后仍可重试。
            string? error = null;
            settings.SaveFailed += message => error = message;
            using (File.Open(path, FileMode.Open, FileAccess.Read, FileShare.Read))
            {
                settings.TileHeight = 200;
                settings.Flush();
                Assert.NotNull(error);
                Assert.Equal(144, Preferences.Read(path).TileHeight);
            }
            settings.Flush();
            Assert.Equal(200, Preferences.Read(path).TileHeight);
            Assert.Single(directory.GetFiles());
        }
        finally { directory.Delete(true); }
    }

    private static async Task VerifyThumbnailRecovery()
    {
        var directory = Directory.CreateTempSubdirectory("hawk-win-thumbnails-");
        var window = new Window { ShowActivated = false, ShowInTaskbar = false, Opacity = 0, Width = 720, Height = 420 };
        try
        {
            var root = directory.CreateSubdirectory("library");
            using var session = LibrarySession.OpenLocal(root.FullName, directory.FullName);
            await session.Ready(_ => { });
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            var token = timeout.Token;
            var item = (await session.Api.Import(Path.Combine(AppContext.BaseDirectory, "source.png"), new(Scope.All, "全部"), true, token)).Item;
            await session.Images.Load(ImageKey.Thumbnail(item.Id), token);
            session.Images.Clear();
            var thumb = Assert.Single(directory.GetFiles(item.Id + ".webp", SearchOption.AllDirectories), f => f.Directory!.Name == "512");
            var valid = File.ReadAllBytes(thumb.FullName);
            File.WriteAllBytes(thumb.FullName, [1, 2, 3]);

            var gallery = new Gallery { Session = session };
            window.Content = gallery;
            window.Show();
            window.UpdateLayout();
            var asset = new Asset(item.Id, item.Path, 512, 512, 0, item.Size);
            gallery.Show([asset], false);
            gallery.Select(0);
            window.UpdateLayout();
            var photo = Assert.Single(Descendants<Image>(gallery), i => i.Name == "Photo");
            while (photo.ToolTip == null) await Task.Delay(20, token);
            Assert.Null(photo.Source);

            // 只恢复 WebP，素材列表中的 ID、路径、尺寸等字段全部不变。
            File.WriteAllBytes(thumb.FullName, valid);
            gallery.Show([asset with { }], true);
            Assert.Null(photo.ToolTip);
            while (photo.Source == null) await Task.Delay(20, token);
            var loaded = photo.Source;
            gallery.Show([asset with { }], true);
            Assert.Same(loaded, photo.Source);
            Assert.Same(asset, Assert.Single(gallery.Selection));
        }
        finally { window.Close(); directory.Delete(true); }
    }

    private static async Task VerifyStartupConnection()
    {
        var directory = Directory.CreateTempSubdirectory("hawk-win-reconnect-");
        try
        {
            var root = Directory.CreateDirectory(Path.Combine(directory.FullName, "library"));
            var config = root.CreateSubdirectory(".hawk");
            File.WriteAllText(Path.Combine(config.FullName, "config.toml"), "[web]\npeer_enabled = true\npeer_port = 34527\n");
            using var local = LibrarySession.OpenLocal(root.FullName, directory.FullName);
            await local.Ready(_ => { });
            var lan = await local.Api.Get<LanSettings>("app/lan", local.Token);
            var key = await local.Api.Post<System.Text.Json.JsonElement>("app/lan/device-keys", new { label = "窗口重连" }, local.Token);
            var file = Path.Combine(directory.FullName, "settings.json");

            static async Task<LibraryView> Connected(MainWindow window)
            {
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(10));
                while (window.Loading.Visibility == Visibility.Visible && window.Welcome.Visibility == Visibility.Visible)
                    await Task.Delay(20, timeout.Token);
                Assert.Empty(window.ErrorMessage.Text);
                return Assert.IsType<LibraryView>(window.Workspace.Content);
            }

            var manual = new MainWindow(Preferences.Read(file));
            manual.Address.Text = $"127.0.0.1:{lan.PeerActivePort}";
            manual.AccessKey.Password = key.GetProperty("access_key").GetString()!;
            Assert.True(manual.KeepConnection.IsChecked);
            manual.ConnectButton.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            var view = await Connected(manual);
            manual.Close();
            await Dispatcher.Yield(DispatcherPriority.Background);
            Assert.Same(view, manual.Workspace.Content);
            manual.ExitApplication();

            var restored = new MainWindow(Preferences.Read(file));
            restored.OpenLast();
            var reopened = await Connected(restored);
            Assert.Equal(Visibility.Visible, reopened.PeerBadge.Visibility);
            Assert.InRange(restored.Integration.Port!.Value, 27401, 27410);
            restored.Close();
            await Dispatcher.Yield(DispatcherPriority.Background);
            using var client = new System.Net.Http.HttpClient(new System.Net.Http.HttpClientHandler { UseProxy = false });
            var status = await client.GetStringAsync($"http://127.0.0.1:{restored.Integration.Port}/integration/v1/status");
            Assert.Contains("target_id", status);
            reopened.SettingsButton.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            var modal = Assert.Single(reopened.Layers.Children.OfType<DialogHost>());
            var panel = Assert.IsType<SettingsDialog>(modal.Body.Content);
            Assert.True(panel.KeepConnection.IsChecked);
            panel.Search.Text = "浏览器";
            Layout(reopened, 1440, 900);
            await Dispatcher.Yield(DispatcherPriority.Background);
            Assert.Equal(Visibility.Visible, panel.Plugins.Visibility);
            Assert.True(panel.BrowserSwitch.IsChecked);
            panel.BrowserSwitch.IsChecked = false;
            Assert.Null(restored.Integration.Port);
            panel.BrowserSwitch.IsChecked = true;
            Assert.InRange(restored.Integration.Port!.Value, 27401, 27410);
            Assert.Contains("127.0.0.1:", restored.Integration.Status);
            panel.BrowserSwitch.IsChecked = false;
            Assert.Null(restored.Integration.Port);
            panel.Search.Text = "局域网";
            panel.KeepConnection.IsChecked = false;
            panel.KeepConnection.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            modal.CloseButton.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            Assert.False(Preferences.Read(file).BrowserEnabled);
            Assert.Empty(Preferences.Read(file).SavedPeers);
            restored.ExitApplication();
        }
        finally { directory.Delete(true); }
    }

    private static async Task VerifyBackgroundLocks()
    {
        var directory = Directory.CreateTempSubdirectory("hawk-win-locks-");
        var prefs = new Preferences { UpdateChannel = "off" };
        var window = new MainWindow(prefs) { ShowActivated = false, ShowInTaskbar = false, Opacity = 0 };
        try
        {
            var root = directory.CreateSubdirectory("library");
            using var session = LibrarySession.OpenLocal(root.FullName, directory.FullName);
            await session.Ready(_ => { });
            var api = session.Api;
            var token = session.Token;
            const string password = "测试口令";
            var item = (await api.Post<ImportResult>("item/add", new
            {
                path = Path.Combine(AppContext.BaseDirectory, "source.png"), folder_path = "公开/私密/内部/深层",
                categories = new[] { "参考" }, tags = new[] { "风景" }
            }, token)).Item;
            await api.Post<Folder>("folder/create", new { name = "存档" }, token);
            await api.Post<Folder>("folder/create", new { name = "副本", parent_path = "存档" }, token);
            Dimension[] locks = [new("folder", "公开/私密"), new("folder", "存档"), new("category", "参考"), new("tag", "风景")];
            foreach (var entry in locks)
                await api.Post("lock/set", new { dimension = entry.DimensionName, entry.Name, password }, token);
            prefs.RememberView(session.Root!, new(Scope.Folder, "内部", "公开/私密/内部"));
            var view = new LibraryView(session, prefs, window.Integration);
            window.Workspace.Content = view;
            window.Welcome.Visibility = Visibility.Collapsed;
            window.Show();
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(12));
            async Task WaitFor(Func<bool> ready)
            {
                while (!ready()) await Task.Delay(20, timeout.Token);
            }
            DialogHost Prompt()
            {
                view.UnlockButton.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                return Assert.Single(view.Layers.Children.OfType<DialogHost>());
            }
            string[] NavLabels() => view.Navigation.Items.Cast<LibraryView.NavRow>().Select(row => row.Label).ToArray();
            LibraryView.NavRow Row(string label) => Assert.Single(view.Navigation.Items.Cast<LibraryView.NavRow>(), row => row.Label == label);
            void Toggle(string label)
            {
                view.UpdateLayout();
                FolderToggle(view, label).RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
            }
            foreach (var action in new[] { CloseAction.Tray, CloseAction.Taskbar })
            {
                prefs.CloseAction = action;
                await WaitFor(() => view.UnlockButton.IsVisible);
                // 恢复上次视图和重锁退回入口都不能重新展开用户收起的父级。
                Assert.Contains("私密", view.Heading.Text);
                Assert.DoesNotContain("私密", NavLabels());
                Assert.Empty(prefs.ExpandedFolders);
                Toggle("公开");
                await WaitFor(() => NavLabels().Contains("私密") && !NavLabels().Contains("内部"));
                var lockedFolder = Row("私密");
                Assert.Equal(lockedFolder, view.Navigation.SelectedItem);
                Assert.DoesNotContain("内部", view.Heading.Text);
                Assert.True(lockedFolder.Locked);
                Assert.False(lockedFolder.HasChildren);
                Assert.Equal(Visibility.Hidden, lockedFolder.ArrowVisible);
                var dialog = Prompt();
                Assert.Single(dialog.Extra.Children.OfType<PasswordBox>()).Password = password;
                dialog.AcceptButton.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                await WaitFor(() => view.GridView.Items.Length == 1);
                var unlockedFolder = Row("私密");
                Assert.False(unlockedFolder.Locked);
                Assert.True(unlockedFolder.HasChildren);
                Assert.Equal(Visibility.Visible, unlockedFolder.ArrowVisible);
                Assert.False(Row("存档").Locked);
                Assert.False(Row("存档").Expanded);
                Assert.DoesNotContain("副本", NavLabels());
                if (action == CloseAction.Tray)
                {
                    Assert.False(unlockedFolder.Expanded);
                    Assert.DoesNotContain("内部", NavLabels());
                    view.Filter.Text = "深层";
                    Assert.Contains("深层", NavLabels());
                    view.Filter.Clear();
                    Assert.DoesNotContain("内部", NavLabels());
                    Toggle("私密");
                    Assert.Contains("内部", NavLabels());
                    Assert.DoesNotContain("深层", NavLabels());
                    Toggle("内部");
                    Assert.Contains("深层", NavLabels());
                    view.Navigation.SelectedItem = Row("深层");
                    await WaitFor(() => !view.Busy.IsVisible && view.GridView.Items.Length == 1);
                    Assert.Equal("公开/私密", prefs.LastViews[session.Root!].Value);
                    Toggle("内部");
                    Toggle("私密");
                    view.RaiseEvent(new KeyEventArgs(Keyboard.PrimaryDevice, PresentationSource.FromVisual(view), 0, Key.F5)
                        { RoutedEvent = Keyboard.PreviewKeyDownEvent });
                    await WaitFor(() => !view.Busy.IsVisible);
                    Assert.DoesNotContain("内部", NavLabels());
                    view.Back.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                    await WaitFor(() => !view.Busy.IsVisible);
                    Assert.DoesNotContain("内部", NavLabels());
                    view.Forward.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
                    await WaitFor(() => !view.Busy.IsVisible && view.GridView.Items.Length == 1);
                    Assert.Equal(Row("深层"), view.Navigation.SelectedItem);
                }
                // 第二次解锁只恢复上次手动展开的分支。
                Assert.Contains("深层", NavLabels());
                Assert.Equal(["公开"], prefs.ExpandedFolders[session.Root!]);
                Toggle("公开");
                Assert.Empty(prefs.ExpandedFolders);
                view.GridView.Select(0);
                view.GridView.OpenPreview();
                Assert.Single(view.LayoutRoot.Children.OfType<PreviewOverlay>());
                window.Close();
                Assert.False(api.HasUnlockTicket);
                Assert.Empty(view.LayoutRoot.Children.OfType<PreviewOverlay>());
                Assert.Empty(view.GridView.Selection);
                Assert.Empty(view.GridView.Items);
                Assert.Null(view.Editor.Photo.Source);
                await WaitFor(() => !NavLabels().Contains("内部"));
                await Dispatcher.Yield(DispatcherPriority.Background);
                window.RestoreWindow();
                await WaitFor(() => view.UnlockButton.IsVisible);
                Assert.Empty(view.GridView.Items);
                await Assert.ThrowsAsync<HawkApi.LockedException>(() => api.DetailAsync(new(item.Id, item.Path), token));
            }
            var pending = api.Unlock(locks[0], password, token);
            window.Close();
            Assert.False(await pending);
            Assert.False(api.HasUnlockTicket);
            window.RestoreWindow();
            var prompt = Prompt();
            Assert.Single(prompt.Extra.Children.OfType<PasswordBox>()).Password = password;
            window.Close();
            Assert.Empty(view.Layers.Children.OfType<DialogHost>());
            await Dispatcher.Yield(DispatcherPriority.Background);
        }
        finally { window.ExitApplication(); directory.Delete(true); }
    }

    private static void VerifyBackgroundWindow()
    {
        var prefs = new Preferences();
        var window = new MainWindow(prefs);
        Assert.True(window.ShowInTaskbar);
        var closed = false;
        window.Closed += (_, _) => closed = true;
        new System.Windows.Interop.WindowInteropHelper(window).EnsureHandle();
        window.Close();
        window.Dispatcher.Invoke(() => { }, DispatcherPriority.Background);
        Assert.False(closed);
        Assert.False(window.IsVisible);
        prefs.CloseAction = CloseAction.Taskbar;
        window.Close();
        window.Dispatcher.Invoke(() => { }, DispatcherPriority.Background);
        Assert.Equal(WindowState.Minimized, window.WindowState);
        Assert.False(closed);
        window.ExitApplication();
        Assert.True(closed);
        var direct = new MainWindow(new Preferences { CloseAction = CloseAction.Exit });
        var exited = false;
        direct.Closed += (_, _) => exited = true;
        direct.Close();
        Assert.True(exited);
    }

    private static void VerifyPrompt()
    {
        string? created = null;
        var prompt = new DialogHost("新建文件夹", "文件夹名称", "创建", name => created = name, input: true);
        Layout(prompt, 960, 600);
        Assert.False(prompt.AcceptButton.IsEnabled);
        prompt.NameInput.Text = "  新素材  ";
        Assert.True(prompt.AcceptButton.IsEnabled);
        Layout(prompt, 960, 600);
        prompt.AcceptButton.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        Assert.Equal("新素材", created);
    }
}
