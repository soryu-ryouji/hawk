using System.Windows;
using System.Windows.Controls;
using System.Windows.Input;

namespace Hawk.Win;

public partial class DialogHost : UserControl
{
    private Control initialFocus;
    internal Func<bool>? CanClose { get; set; }
    internal void FocusOn(Control target) => initialFocus = target;
    internal void Close() => Dismissed?.Invoke();
    internal event Action? Dismissed;

    internal DialogHost(SettingsDialog settings)
    {
        InitializeComponent();
        Heading.Text = "设置";
        Frame.MaxWidth = 720;
        SizeChanged += (_, _) => Frame.Height = Math.Min(570, ActualHeight * .86);
        Body.Content = settings;
        initialFocus = settings.Search;
    }

    internal DialogHost(string title, string message, string action, Action<string> confirm, bool input = false)
    {
        InitializeComponent();
        Heading.Text = title;
        Message.Text = message;
        AcceptButton.Content = action;
        AcceptButton.IsEnabled = !input;
        NameInput.Visibility = input ? Visibility.Visible : Visibility.Collapsed;
        initialFocus = input ? NameInput : CancelButton;
        AcceptButton.Click += (_, _) => confirm(NameInput.Text.Trim());
    }

    private void OnOpen(object sender, RoutedEventArgs e) => initialFocus.Focus();
    private void Validate(object sender, TextChangedEventArgs e) => AcceptButton.IsEnabled = !string.IsNullOrWhiteSpace(NameInput.Text);
    private void Dismiss(object sender, RoutedEventArgs e)
    {
        if (sender == AcceptButton || CanClose?.Invoke() != false) Close();
    }

    private void OnKey(object sender, KeyEventArgs e)
    {
        if (e.Key == Key.Escape) { e.Handled = true; Dismiss(sender, e); }
        if (e.Key == Key.Enter && NameInput.IsKeyboardFocused && AcceptButton.IsEnabled)
        {
            e.Handled = true;
            AcceptButton.RaiseEvent(new RoutedEventArgs(Button.ClickEvent));
        }
    }

    private void MaskDown(object sender, MouseButtonEventArgs e) => Mouse.Capture((IInputElement)sender);
    private void MaskUp(object sender, MouseButtonEventArgs e)
    {
        if (Mouse.Captured != sender) return;
        Mouse.Capture(null);
        if (!new Rect(Frame.RenderSize).Contains(e.GetPosition(Frame))) Dismiss(sender, e);
    }
}
