using System.Windows;

namespace Hawk.Win;

public partial class App : Application
{
    private EventWaitHandle? activation;
    private RegisteredWaitHandle? listener;

    protected override void OnStartup(StartupEventArgs e)
    {
        // 命名事件同时承担单实例判断与唤醒，窗口隐藏后也能接收二次启动请求。
        activation = new EventWaitHandle(false, EventResetMode.AutoReset, "hawk-win.activate",
            new NamedWaitHandleOptions { CurrentSessionOnly = true, CurrentUserOnly = true }, out var first);
        if (!first)
        {
            activation.Set();
            Shutdown();
            return;
        }

        base.OnStartup(e);
        var window = new MainWindow();
        MainWindow = window;
        window.Show();
        listener = ThreadPool.RegisterWaitForSingleObject(activation,
            (_, _) => Dispatcher.InvokeAsync(window.RestoreWindow), null, Timeout.Infinite, false);
    }

    protected override void OnExit(ExitEventArgs e)
    {
        listener?.Unregister(null);
        activation?.Dispose();
        base.OnExit(e);
    }
}
