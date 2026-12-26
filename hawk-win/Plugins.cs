using System.Text.Json;
using System.Windows;
using System.Windows.Controls;
using Hawk.Win.Core;
using Microsoft.Win32;

namespace Hawk.Win;

public partial class SettingsDialog
{
    private async void LoadPlugins()
    {
        await plugins.Start();
        if (plugins.Error != null) Notify(plugins.Error, true);
        ShowPlugins();
    }

    private void ShowPlugins()
    {
        PluginList.Children.Clear();
        McpSecret.Visibility = Visibility.Collapsed;
        McpSecret.Clear();
        foreach (var plugin in plugins.Installed)
        {
            var toggle = Option(plugin.Enabled ? "停用" : "启用", () => ManagePlugin("toggle", new { id = plugin.Id, enabled = !plugin.Enabled }));
            var row = Row(plugin.Name, toggle);
            PluginList.Children.Add(row);
            if (plugin.Id is not ("mcp" or "organize"))
            {
                var remove = Option("移除", () => { if (Confirm($"移除「{plugin.Name}」？")) ManagePlugin("remove", plugin.Id); });
                DockPanel.SetDock(remove, Dock.Right);
                row.Children.Insert(0, remove);
            }
            var detail = plugin.Error ?? plugin.Status ?? plugin.Description;
            if (!string.IsNullOrWhiteSpace(detail) && detail != plugin.Name)
                PluginList.Children.Add(new TextBlock { Text = detail, Style = (Style)FindResource("Hint") });
            if (!plugin.Enabled) continue;
            if (plugin.Id == "mcp") PluginList.Children.Add(Option("显示 / 隐藏连接配置", () =>
            {
                var show = McpSecret.Visibility != Visibility.Visible;
                McpSecret.Text = show ? JsonSerializer.Serialize(new { mcpServers = new { hawk = new { url = "http://127.0.0.1:27411/mcp", headers = new { Authorization = "Bearer " + plugins.McpSecret } } } }) : "";
                McpSecret.Visibility = show ? Visibility.Visible : Visibility.Collapsed;
            }));
            foreach (var cmd in plugin.Commands ?? [])
                if (cmd.Scope == "library") PluginList.Children.Add(Option(cmd.Title, async () =>
                {
                    try { Notify((await plugins.Run(plugin.Id, cmd.Id)).ToString()); Changed?.Invoke(); }
                    catch (Exception error) { Notify(error.Message, true); }
                }));
        }
    }

    private async void ManagePlugin(string op, object data)
    {
        Plugins.IsEnabled = false;
        Feedback.Visibility = Visibility.Collapsed;
        try { await plugins.Manage(op, data); }
        catch (Exception error) { Notify(error.Message, true); }
        finally { Plugins.IsEnabled = true; ShowPlugins(); }
    }

    private void InstallPlugin(object sender, RoutedEventArgs e)
    {
        var picker = new OpenFileDialog { Filter = "Hawk 脚本|*.hawk.js" };
        if (picker.ShowDialog(Window.GetWindow(this)) != true) return;
        try
        {
            if (new FileInfo(picker.FileName).Length > 512 * 1024) throw new IOException("脚本不能超过 512 KB");
            ManagePlugin("install", File.ReadAllText(picker.FileName));
        }
        catch (Exception error) { Notify(error.Message, true); }
    }

    private async void SaveVision(object sender, RoutedEventArgs e)
    {
        try
        {
            await plugins.SaveVision(VisionUrl.Text.Trim(), VisionModel.Text.Trim(), ModelKey.Password);
            ModelKey.Clear();
            Notify("已保存视觉模型设置");
        }
        catch (Exception error) { Notify(error.Message, true); }
    }

    private async void ReadModels(object sender, RoutedEventArgs e)
    {
        try
        {
            VisionModel.ItemsSource = await plugins.Models(VisionUrl.Text.Trim(), ModelKey.Password);
            VisionModel.IsDropDownOpen = true;
        }
        catch (Exception error) { Notify(error.Message, true); }
    }
}

public partial class LibraryView
{
    private async void RunCommand(PluginInfo plugin, PluginCommand command, Asset[] selected, string? term = null)
    {
        if (writing || !ConfirmDiscard()) return;
        var scope = view.Scope;
        var filter = new Dictionary<string, object>();
        if (scope is Scope.Folder or Scope.Root) filter["folders"] = new[] { view.FolderPath };
        if (scope == Scope.Root) filter["folders_exact"] = true;
        if (scope == Scope.Untagged) filter["without_tags"] = true;
        if (scope == Scope.Uncategorized) filter["without_categories"] = true;
        if (scope is Scope.Category or Scope.Tag) filter[scope == Scope.Tag ? "tags" : "categories"] = new[] { view.Value };
        GridView.Focus();
        writing = true;
        LayoutRoot.IsEnabled = false;
        ShowMessage($"{plugin.Name} · 正在执行…");
        try
        {
            var result = await plugins.Run(plugin.Id, command.Id, selected.Length == 0 ? null : BatchChange.Unique(selected), term, term == null ? null : filter);
            session.Token.ThrowIfCancellationRequested();
            if (command.Scope == "search")
            {
                browser.Search = "";
                browser.Ranked = result.Deserialize<string[]>()!;
                Search.Text = term;
                Reload(false);
                ShowMessage($"{plugin.Name} · {browser.Ranked.Length} 个结果");
            }
            else if (command.Scope == "suggest")
            {
                var suggestion = result.Deserialize<MetadataSuggestion>(JsonSerializerOptions.Web)!;
                Review(selected[0], suggestion);
                ShowMessage("请核对建议后应用");
            }
            else { ShowMessage(result.ToString() is { Length: > 0 } output ? output : "命令已完成"); Reload(true, true); }
        }
        catch (Exception error) { if (!session.Token.IsCancellationRequested) ShowMessage(error.Message, true); }
        finally { writing = false; LayoutRoot.IsEnabled = true; }
    }

    private void Review(Asset asset, MetadataSuggestion suggestion)
    {
        var values = new[] { suggestion.Description, string.Join("、", suggestion.Tags), suggestion.Category, suggestion.Name };
        var labels = new[] { "追加备注", "追加标签", "追加分类", "重命名" };
        var fields = values.Select((v, i) => new CheckBox
        {
            IsChecked = i != 3 && v != "", Margin = new Thickness(0, 6, 0, 0), Foreground = Foreground,
            Content = new TextBlock { Text = $"{labels[i]}：{v}", TextWrapping = TextWrapping.Wrap, MaxWidth = 340, MaxHeight = 110, ToolTip = v }
        }).ToArray();
        var dialog = new DialogHost("整理建议", asset.Path, "应用选中项", _ => Write(async () =>
        {
            if (!fields.Any(f => f.IsChecked == true)) return "未选择更改";
            var next = await session.Api.Post<Detail>("item/update", new
            {
                asset.Id, asset.Path, append_annotation = fields[0].IsChecked == true ? suggestion.Description : null,
                add_tags = fields[1].IsChecked == true ? suggestion.Tags : null,
                add_categories = fields[2].IsChecked == true ? new[] { suggestion.Category } : null,
                name = fields[3].IsChecked == true ? suggestion.Name : null
            }, session.Token);
            follow = new(next.Id, next.Path);
            return "整理建议已应用";
        }));
        for (int i = 0; i < fields.Length; i++) if (values[i] != "") dialog.Extra.Children.Add(fields[i]);
        OpenDialog(dialog);
    }
}
