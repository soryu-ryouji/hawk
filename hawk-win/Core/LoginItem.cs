using Microsoft.Win32;

namespace Hawk.Win.Core;

internal sealed class LoginItem(RegistryKey user, string executable)
{
    private const string Name = "hawk-win";
    private const string Run = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string Approved = @"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run";
    private readonly string command = $"\"{executable}\"";

    // dotnet.exe 等宿主进程不能直接用作启动项。
    public static LoginItem? Current { get; } = Environment.ProcessPath is { } path &&
        Path.GetFileName(path).Equals("hawk.exe", StringComparison.OrdinalIgnoreCase) ? new(Registry.CurrentUser, path) : null;

    private bool Matches(RegistryKey? run) => command.Equals(run?.GetValue(Name) as string, StringComparison.OrdinalIgnoreCase);

    private bool DisabledByWindows()
    {
        // 任务管理器禁用启动应用时保留 Run 项，另记禁用状态。
        using var approved = user.OpenSubKey(Approved);
        return approved?.GetValue(Name) is byte[] state && state is [3 or 7, ..];
    }

    public bool Enabled
    {
        get
        {
            using var run = user.OpenSubKey(Run);
            return Matches(run) && !DisabledByWindows();
        }
        set
        {
            if (!value)
            {
                using var run = user.OpenSubKey(Run, writable: true);
                if (Matches(run)) run!.DeleteValue(Name, throwOnMissingValue: false);
                return;
            }
            if (command.Length > 260) throw new IOException("程序路径过长，请将 hawk 移到较短的路径。");
            using var key = user.CreateSubKey(Run);
            key.SetValue(Name, command);
            // 只有用户主动开启时才撤销本项的禁用标记。
            if (DisabledByWindows())
            {
                using var approved = user.OpenSubKey(Approved, writable: true);
                approved?.DeleteValue(Name, throwOnMissingValue: false);
            }
        }
    }
}
