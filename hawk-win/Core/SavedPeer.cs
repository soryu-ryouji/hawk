using System.Security.Cryptography;
using System.Text;

namespace Hawk.Win.Core;

// 设备 ID 与固定地址共同绑定密钥。发现广播只用于展示，不决定自动重连的目标。
internal sealed record SavedPeer(string Id, string Label, string Address, byte[] ProtectedKey)
{
    private static byte[] Entropy(string id, string address) => Encoding.UTF8.GetBytes($"hawk-win\0{id}\0{address}");

    internal static SavedPeer Create(PeerInfo info, Uri endpoint, string key)
    {
        var address = $"http://{endpoint.Host}:{endpoint.Port}";
        var bytes = Encoding.UTF8.GetBytes(key);
        try
        {
            var encrypted = ProtectedData.Protect(bytes, Entropy(info.PeerId, address), DataProtectionScope.CurrentUser);
            return new(info.PeerId, $"{info.Name} · {info.LibraryName}", address, encrypted);
        }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }

    internal LibrarySession Connect() => ConnectAt(Address);

    internal LibrarySession ConnectAt(string address)
    {
        var bytes = ProtectedData.Unprotect(ProtectedKey, Entropy(Id, Address), DataProtectionScope.CurrentUser);
        try { return LibrarySession.Connect(address, Encoding.UTF8.GetString(bytes), Id); }
        finally { CryptographicOperations.ZeroMemory(bytes); }
    }
}
