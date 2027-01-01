using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using Hawk.Win.Core;
using Microsoft.Win32;

namespace Hawk.Win;

public partial class LibraryView
{
    private async void CopyImage(Asset asset)
    {
        if (!asset.IsImage) return;
        try
        {
            var image = await session.Images.Load(ImageKey.Original(asset.Key), session.Token);
            session.Token.ThrowIfCancellationRequested();
            Clipboard.SetImage(image);
            ShowMessage("已复制图片");
        }
        catch (Exception error) { ShowMessage(error.Message, true); }
    }

    private async void Export(Asset asset)
    {
        var picker = new SaveFileDialog { FileName = asset.FileName, Title = asset.IsVideo ? "视频另存为" : asset.IsImage ? "图片另存为" : "素材另存为" };
        if (picker.ShowDialog(Window.GetWindow(this)) != true) return;
        try
        {
            await session.Api.Export(asset, picker.FileName, session.Token);
            ShowMessage(asset.IsVideo ? "已保存视频" : asset.IsImage ? "已保存图片" : "已保存素材");
        }
        catch (Exception error) { ShowMessage(error.Message, true); }
    }

    private void RefreshThumbnail(Asset asset)
    {
        if (!ConfirmDiscard()) return;
        Write(async () =>
        {
            await session.Api.Post("item/refresh_thumbnail", new { asset.Id }, session.Token);
            session.Api.Cache?.RemoveThumbnail(asset.Id);
            session.Images.Clear();
            GridView.SetHeight(settings.TileHeight);
            return "已提交缩略图刷新";
        });
    }

    private async void EditImage(Asset asset)
    {
        if (!asset.IsImage || !session.CanEdit || view.Trash || !Images.Editable(asset.Path) || !ConfirmDiscard()) return;
        var angle = 0;
        byte[]? bytes = null;
        var image = new Image { Height = Math.Clamp(ActualHeight - 360, 120, 480), Stretch = Stretch.Uniform };
        var dialog = new DialogHost("编辑图片 · " + asset.FileName, "保存将重新编码并替换当前位置的原文件。", "保存", _ => Write(async () =>
        {
            var rotated = await Task.Run(() => Images.Rotate(bytes!, asset.Path, angle), session.Token);
            var updated = await session.Api.Replace(asset.Key, rotated, session.Token);
            session.Images.Clear();
            follow = new(updated.Id, updated.Path);
            return "已保存图片";
        }));
        dialog.Frame.MaxWidth = 760;
        dialog.AcceptButton.IsEnabled = false;
        dialog.CanClose = () => angle == 0 || MessageBox.Show(Window.GetWindow(this), "放弃本次旋转？", "编辑图片", MessageBoxButton.YesNo) == MessageBoxResult.Yes;
        dialog.Extra.Children.Add(image);
        var bar = new StackPanel { Orientation = Orientation.Horizontal, HorizontalAlignment = HorizontalAlignment.Center };
        dialog.Extra.Children.Add(bar);
        foreach (var step in new[] { -90, 90, 0 })
        {
            var button = new Button { Content = step == 0 ? "重置" : step > 0 ? "向右旋转" : "向左旋转", Margin = new Thickness(4) };
            button.Click += (_, _) =>
            {
                angle = step == 0 ? 0 : (angle + step + 360) % 360;
                image.LayoutTransform = new RotateTransform(angle);
                image.Width = angle % 180 == 0 ? double.NaN : image.Height;
                dialog.AcceptButton.IsEnabled = angle != 0 && bytes != null;
            };
            bar.Children.Add(button);
        }
        bar.IsEnabled = false;
        OpenDialog(dialog);
        using var loading = CancellationTokenSource.CreateLinkedTokenSource(session.Token);
        void Cancel() => loading.Cancel();
        dialog.Dismissed += Cancel;
        try
        {
            bytes = await session.Api.OriginalBytes(asset.Key, loading.Token);
            image.Source = await Task.Run(() => Images.Decode(bytes), loading.Token);
            bar.IsEnabled = true;
        }
        catch (Exception error) { if (!loading.IsCancellationRequested) dialog.Message.Text = error.Message; }
        finally { dialog.Dismissed -= Cancel; }
    }
}
