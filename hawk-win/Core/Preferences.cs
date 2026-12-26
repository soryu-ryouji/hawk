using System.ComponentModel;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Windows.Threading;

namespace Hawk.Win.Core;

[JsonConverter(typeof(JsonStringEnumConverter<CloseAction>))]
internal enum CloseAction { Tray, Taskbar, Exit }

internal sealed class Preferences : INotifyPropertyChanged
{
    public static readonly string DirectoryPath = Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "hawk-win");

    private string? file;
    private DispatcherTimer? timer;
    private bool dirty;
    public event PropertyChangedEventHandler? PropertyChanged;
    public event Action<string>? SaveFailed;

    [JsonIgnore] public string SaveStatus { get; private set { field = value; PropertyChanged?.Invoke(this, new(nameof(SaveStatus))); } } = "";

    [JsonInclude] public string? LastPeerId { get; private set; }
    [JsonInclude] public SavedPeer[] SavedPeers { get; private set; } = [];
    [JsonIgnore] public SavedPeer? LastPeer => SavedPeers.FirstOrDefault(peer => peer.Id == LastPeerId);
    [JsonInclude] public string? LastLibrary { get; private set; }
    [JsonInclude] public string[] History { get; private set; } = [];
    public Dictionary<string, View> LastViews { get; set => Set(ref field, value ?? []); } = [];

    public void RememberView(string key, View view)
    {
        if (LastViews.GetValueOrDefault(key) != view) LastViews = new Dictionary<string, View>(LastViews) { [key] = view };
    }
    public double TileHeight { get; set => Set(ref field, Math.Clamp(value, 120, 280)); } = 160;
    public double SidebarWidth { get; set => Set(ref field, Math.Clamp(value, 180, 480)); } = 220;
    public double InspectorWidth { get; set => Set(ref field, Math.Clamp(value, 240, 560)); } = 280;
    public bool Inspector { get; set => Set(ref field, value); } = true;
    public bool PanelsVisible { get; set => Set(ref field, value); } = true;
    public bool FilterBarVisible { get; set => Set(ref field, value); }
    public bool BrowserEnabled { get; set => Set(ref field, value); } = true;
    public string UpdateChannel { get; set => Set(ref field, value is "stable" or "nightly" ? value : "off"); } = "stable";
    public int ApiPort { get; set => Set(ref field, value); }
    public string? CacheParent { get; set => Set(ref field, value); }
    public string[] EnabledPlugins { get; set => Set(ref field, value ?? []); } = [];
    public byte[]? McpKey { get; set => Set(ref field, value); }
    public byte[]? VisionKey { get; set => Set(ref field, value); }
    public string VisionEndpoint { get; set => Set(ref field, value); } = "http://127.0.0.1:11434/v1";
    public string VisionModel { get; set => Set(ref field, value); } = "qwen3-vl:4b";
    public bool HidePreviewClose { get; set => Set(ref field, value); }
    public CloseAction CloseAction { get; set => Set(ref field, value); } = CloseAction.Tray;
    public Scope[] Collapsed { get; set => Set(ref field, value ?? []); } = [];
    public Dictionary<string, string[]> ExpandedFolders { get; set => Set(ref field, value ?? []); } = [];
    public string OrderBy { get; set => Set(ref field, value is "size" or "star" or "name" ? value : "modification_time"); } = "modification_time";
    public bool Ascending { get; set => Set(ref field, value); }

    public static Preferences Read(string? path = null)
    {
        path ??= Path.Combine(DirectoryPath, "settings.json");
        Preferences settings = new();
        try
        {
            if (File.Exists(path) && JsonSerializer.Deserialize<Preferences>(File.ReadAllText(path)) is { History: not null, SavedPeers: not null } saved)
            {
                saved.SavedPeers = saved.SavedPeers.Where(peer => peer is { Id.Length: > 0, Address.Length: > 0, ProtectedKey.Length: > 0 }).ToArray();
                settings = saved;
            }
        }
        catch (Exception e) when (e is JsonException or IOException or UnauthorizedAccessException) { }
        // 读取完再接入保存，反序列化期间的属性赋值不会回写文件。
        settings.file = path;
        return settings;
    }

    private void Set<T>(ref T current, T value, [CallerMemberName] string? property = null)
    {
        if (EqualityComparer<T>.Default.Equals(current, value)) return;
        current = value;
        PropertyChanged?.Invoke(this, new(property));
        if (file == null) return;
        dirty = true;
        SaveStatus = "正在保存…";
        if (timer == null)
        {
            timer = new() { Interval = TimeSpan.FromMilliseconds(250) };
            timer.Tick += (_, _) => Flush();
        }
        timer.Stop();
        timer.Start();
    }

    public void Remember(string? root)
    {
        LastPeerId = null;
        LastLibrary = root;
        if (root != null)
            History = History.Prepend(root).Distinct(StringComparer.OrdinalIgnoreCase).Take(10).ToArray();
        dirty = true;
        Flush();
    }

    public void ForgetLibrary(string path)
    {
        History = History.Where(item => item != path).ToArray();
        dirty = true;
        Flush();
    }

    public void RememberPeer(SavedPeer peer, bool activate = true)
    {
        SavedPeers = [peer, .. SavedPeers.Where(saved => saved.Id != peer.Id)];
        if (activate) { LastPeerId = peer.Id; LastLibrary = null; }
        dirty = true;
        Flush();
    }

    public void ForgetPeer(string id)
    {
        SavedPeers = SavedPeers.Where(saved => saved.Id != id).ToArray();
        if (LastPeerId == id) LastPeerId = null;
        dirty = true;
        Flush();
    }

    public void Flush()
    {
        timer?.Stop();
        if (!dirty || file == null) return;
        var temp = $"{file}.{Environment.ProcessId}.tmp";
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(file)!);
            File.WriteAllText(temp, JsonSerializer.Serialize(this));
            File.Move(temp, file, true);
            dirty = false;
            if (SaveStatus != "") SaveStatus = "已自动保存";
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            SaveStatus = "保存失败";
            SaveFailed?.Invoke(e.Message);
        }
    }
}
