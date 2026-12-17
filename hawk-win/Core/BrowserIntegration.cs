using System.ComponentModel;
using System.Net;
using System.Security.Cryptography;
using System.Text;

namespace Hawk.Win.Core;

// 一份不可变的路由快照绑定一个会话。插件永远只拿到摘要和显示名。
internal sealed record BrowserTarget(LibrarySession Session, string Id, string Label)
{
    public static BrowserTarget From(LibrarySession session, string? libraryName)
    {
        var peer = session.Peer;
        var identity = session.Local ? "local:" + session.Root : "lan:" + peer!.PeerId;
        var label = peer != null
            ? $"{peer.Name}（{libraryName ?? peer.LibraryName}）"
            : libraryName ?? Path.GetFileName(Path.TrimEndingDirectorySeparator(session.Root!));
        var id = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(identity)));
        return new(session, id, string.IsNullOrWhiteSpace(label) ? "本地素材库" : label);
    }
}

// 生命周期跟随桌面窗口，切换素材库只替换目标，关闭到托盘仍继续监听。
internal sealed class BrowserIntegration(TimeProvider? time = null) : INotifyPropertyChanged, IDisposable
{
    private volatile BrowserTarget? target;
    private BrowserListener? listener;
    private string? error;
    public event PropertyChangedEventHandler? PropertyChanged;
    public int? Port => listener?.Port;
    public string Status => error ?? (Port == null ? "已停用" : $"{target?.Label ?? "等待素材库"}  ·  127.0.0.1:{Port}");
    public bool Failed => error != null;

    public void SetTarget(LibrarySession? session, string? libraryName = null)
    {
        var next = session == null ? null : BrowserTarget.From(session, libraryName);
        if (next == target) return;
        target = next;
        PropertyChanged?.Invoke(this, new(nameof(Status)));
    }

    // 刷新名称不能让已断线或已经切走的会话重新成为目标。
    public void UpdateLabel(LibrarySession session, string libraryName)
    {
        if (target?.Session == session) SetTarget(session, libraryName);
    }

    public void SetEnabled(bool enabled)
    {
        error = null;
        if (!enabled)
        {
            listener?.Dispose();
            listener = null;
        }
        else if (listener == null)
        {
            for (int port = 27401; port <= 27410; port++)
            {
                if (target?.Session is { Local: true } local && local.Address.Port == port) continue;
                try
                {
                    listener = new BrowserListener(port, () => target, time ?? TimeProvider.System);
                    break;
                }
                catch (HttpListenerException) { } // 端口已被其他程序占用或保留。
            }
            if (listener == null) error = "本机插件端口 27401–27410 均不可用";
        }
        PropertyChanged?.Invoke(this, new(null));
    }

    public void Dispose()
    {
        SetEnabled(false);
        target = null;
    }
}
