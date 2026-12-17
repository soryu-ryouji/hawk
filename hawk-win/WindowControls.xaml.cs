using System.Windows;
using System.Windows.Controls;

namespace Hawk.Win;

public partial class WindowControls : UserControl
{
    public WindowControls() => InitializeComponent();
    private void Minimize(object sender, RoutedEventArgs e) => SystemCommands.MinimizeWindow(Window.GetWindow(this));
    private void Toggle(object sender, RoutedEventArgs e)
    {
        var window = Window.GetWindow(this);
        if (window.WindowState == WindowState.Maximized) SystemCommands.RestoreWindow(window);
        else SystemCommands.MaximizeWindow(window);
    }
    private void Dismiss(object sender, RoutedEventArgs e) => SystemCommands.CloseWindow(Window.GetWindow(this));
}
