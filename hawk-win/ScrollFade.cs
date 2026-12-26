using System.Windows;
using System.Windows.Controls.Primitives;
using System.Windows.Media.Animation;

namespace Hawk.Win;

internal static class ScrollFade
{
    public static readonly DependencyProperty EnabledProperty = DependencyProperty.RegisterAttached(
        "Enabled", typeof(bool), typeof(ScrollFade), new PropertyMetadata(false, Changed));

    public static bool GetEnabled(ScrollBar bar) => (bool)bar.GetValue(EnabledProperty);
    public static void SetEnabled(ScrollBar bar, bool value) => bar.SetValue(EnabledProperty, value);

    private static void Changed(DependencyObject sender, DependencyPropertyChangedEventArgs e)
    {
        var bar = (ScrollBar)sender;
        if ((bool)e.NewValue)
        {
            bar.ValueChanged += Scrolled;
            if (bar.IsLoaded) Show(bar);
        }
        else
        {
            bar.ValueChanged -= Scrolled;
            bar.BeginAnimation(UIElement.OpacityProperty, null);
        }
    }

    private static void Scrolled(object sender, RoutedPropertyChangedEventArgs<double> e) => Show((ScrollBar)sender);

    private static void Show(ScrollBar bar)
    {
        // 新滚动替换上一段动画。结束后回到样式的透明状态，不改变布局或命中区域。
        var fade = new DoubleAnimationUsingKeyFrames { FillBehavior = FillBehavior.Stop };
        fade.KeyFrames.Add(new DiscreteDoubleKeyFrame(1, TimeSpan.Zero));
        fade.KeyFrames.Add(new DiscreteDoubleKeyFrame(1, TimeSpan.FromMilliseconds(800)));
        if (SystemParameters.ClientAreaAnimation)
            fade.KeyFrames.Add(new LinearDoubleKeyFrame(0, TimeSpan.FromMilliseconds(980)));
        bar.BeginAnimation(UIElement.OpacityProperty, fade);
    }
}
