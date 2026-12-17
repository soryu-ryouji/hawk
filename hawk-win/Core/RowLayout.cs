using System.ComponentModel;

namespace Hawk.Win.Core;

internal sealed class Tile(Asset item, int index, int row, double width, double height) : INotifyPropertyChanged
{
    public Asset Item { get; } = item;
    public int Index { get; } = index;
    public int Row { get; } = row;
    public double Width { get; } = width;
    public double Height { get; } = height;
    public bool Selected
    {
        get;
        set
        {
            if (field == value) return;
            field = value;
            PropertyChanged?.Invoke(this, new(nameof(Selected)));
        }
    }
    public event PropertyChangedEventHandler? PropertyChanged;
}

internal static class RowLayout
{
    // 与 hawk-app 的 layoutRows 同步。标题两行、尺寸一行共 54，行间距 10。
    public const int RowExtra = 64;
    private const int Gap = 10;
    private static double Ratio(Asset item) => item.Width > 0 && item.Height > 0 ? (double)item.Width / item.Height : 1;

    public static List<Tile[]> Build(Asset[] items, double width, double target)
    {
        List<Tile[]> rows = [];
        for (var start = 0; start < items.Length;)
        {
            var end = start;
            double sum = 0;
            while (end < items.Length)
            {
                var next = Ratio(items[end]);
                if (end > start && (Math.Max((sum + next) * target, end - start + 1) + (end - start) * Gap > width)) break;
                sum += next;
                end++;
            }
            var row = new Tile[end - start];
            var available = Math.Floor(width - (row.Length - 1) * Gap);
            var height = Math.Max(1, Math.Floor(Math.Min(available / sum, end == items.Length ? target : target * 1.75)));
            for (int i = start; i < end; i++)
            {
                var cell = Math.Clamp(Math.Round(height * Ratio(items[i])), 1, available - (end - i - 1));
                row[i - start] = new Tile(items[i], i, rows.Count, cell, height);
                available -= cell;
            }
            rows.Add(row);
            start = end;
        }
        return rows;
    }
}
