using System.IO;
using Hawk.Win.Core;
using Microsoft.Win32;
using Xunit;

namespace Hawk.Win.Tests;

public class LoginItemTests
{
    [Fact]
    public void LoginItemTracksOnlyThisAppAndHonorsWindowsChanges()
    {
        // 在临时子树下模拟 HKCU，避免读写真实启动项。
        var key = @"Software\hawk-win-test-" + Guid.NewGuid().ToString("N");
        try
        {
            using var user = Registry.CurrentUser.CreateSubKey(key);
            var item = new LoginItem(user, @"C:\工具 目录\hawk.exe");
            Assert.False(item.Enabled);
            item.Enabled = true;
            using var run = user.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", writable: true)!;
            Assert.Equal("\"C:\\工具 目录\\hawk.exe\"", run.GetValue("hawk-win"));
            run.SetValue("hawk-app", "other.exe");
            Assert.True(item.Enabled);
            var moved = new LoginItem(user, @"D:\hawk.exe");
            Assert.False(moved.Enabled);
            moved.Enabled = false;
            Assert.True(item.Enabled);

            using var approved = user.CreateSubKey(@"Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run");
            var state = new byte[12];
            state[0] = 3;
            approved.SetValue("hawk-win", state);
            Assert.False(item.Enabled);
            Assert.Equal(state, approved.GetValue("hawk-win"));
            item.Enabled = true;
            Assert.True(item.Enabled);
            item.Enabled = false;
            Assert.False(item.Enabled);
            Assert.Null(run.GetValue("hawk-win"));
            Assert.Equal("other.exe", run.GetValue("hawk-app"));

            var tooLong = new LoginItem(user, @"C:\" + new string('a', 250) + @"\hawk.exe");
            Assert.Throws<IOException>(() => tooLong.Enabled = true);
            Assert.Null(run.GetValue("hawk-win"));
        }
        finally { Registry.CurrentUser.DeleteSubKeyTree(key, throwOnMissingSubKey: false); }
    }
}
