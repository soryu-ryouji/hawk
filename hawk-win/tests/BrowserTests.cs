using System.Text.Json;
using Hawk.Win.Core;
using Xunit;

namespace Hawk.Win.Tests;

public class BrowserTests
{
    private static Asset Item(string path, int width = 100, int height = 100) => new("same", path, width, height, 0, 1024);

    [Fact]
    public void SelectionTracksEachLocationThroughSortAndRangeChanges()
    {
        var model = new Selection();
        var items = new[] { Item("a"), Item("b"), Item("c") };
        model.Reset(items, false);
        model.Select(0);
        model.Select(2, extend: true);
        Assert.Equal(3, model.Selected.Length);
        model.Select(1, extend: true);
        model.Select(0, toggle: true);
        Assert.Equal("b", Assert.Single(model.Selected).Path);
        model.Reset([items[1], items[0]], true);
        Assert.Equal(0, model.Cursor);
        Assert.Equal("b", Assert.Single(model.Selected).Path);
        model.Reset(items, false);
        Assert.Empty(model.Selected);
    }

    [Fact]
    public void LayoutMatchesAppGreedyRowsAndDoesNotOverflow()
    {
        var items = new[] { Item("a"), Item("b"), Item("c", 0, 0), Item("d", 8000, 100), Item("e") };
        var rows = RowLayout.Build(items, 500, 160);
        Assert.Equal(3, rows.Count);
        Assert.Equal(3, rows[0].Length);
        Assert.Equal(160, rows[^1][0].Height);
        Assert.Equal(items, rows.SelectMany(r => r).Select(t => t.Item));
        foreach (var row in rows)
            Assert.True(row.Sum(t => t.Width) + (row.Length - 1) * 10 <= 500);
    }

    [Fact]
    public void GlobalExclusionsApplyOnlyOutsideSearchAndSpecificViews()
    {
        var hidden = new Hidden(["private"], [], []);
        var query = new Query(new View(Scope.Root, "根目录素材"), "", "name", true, new(Star: 4));
        var json = JsonSerializer.SerializeToElement(query.Body(hidden));
        Assert.True(json.GetProperty("folders_exact").GetBoolean());
        Assert.Equal("", json.GetProperty("folders")[0].GetString());
        Assert.Equal("private", json.GetProperty("exclude_folders")[0].GetString());
        var search = JsonSerializer.SerializeToElement((query with { Search = "蓝色  风景" }).Body(hidden));
        Assert.Equal(2, search.GetProperty("keywords").GetArrayLength());
        Assert.Equal(JsonValueKind.Null, search.GetProperty("exclude_folders").ValueKind);
        var tag = JsonSerializer.SerializeToElement((query with { View = new(Scope.Tag, "树", "树") }).Body(hidden));
        Assert.Equal("树", tag.GetProperty("tags")[0].GetString());
        Assert.Equal(JsonValueKind.Null, tag.GetProperty("exclude_folders").ValueKind);
    }

    [Theory]
    [InlineData("192.168.0.8", 27375)]
    [InlineData("http://example.local:29200/", 29200)]
    [InlineData("host:80", 80)]
    public void PeerPort(string text, int port) => Assert.Equal(port, LibrarySession.PeerAddress(text).Port);

    [Theory]
    [InlineData("https://example.org")]
    [InlineData("http://key@example.org")]
    [InlineData("10.1.2.3/api?key=secret")]
    [InlineData("")]
    public void RejectInvalidAddress(string text) => Assert.Throws<ArgumentException>(() => LibrarySession.PeerAddress(text));

    [Fact]
    public void FiltersCountGroupsAndKeepSearchAndOrderOnReset()
    {
        var filters = new ItemFilters(0, new(MinWidth: 1200, MaxHeight: 2400), "#8899AA", "png");
        Assert.Equal(4, filters.Count);
        Assert.Equal(3, (filters with { Size = null }).Count);
        Assert.Equal(filters, filters with { Size = new(MinWidth: 1200, MaxHeight: 2400) });

        var query = new Query(new View(Scope.All, "全部素材"), "日落", "name", true, filters);
        var hidden = new Hidden([], [], []);
        var options = new JsonSerializerOptions { PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower };
        var body = JsonSerializer.SerializeToElement(query.Body(hidden, includeFilterCounts: true), options);
        Assert.True(body.GetProperty("include_filter_counts").GetBoolean());
        Assert.Equal("png", body.GetProperty("ext").GetString());
        Assert.Equal(0, body.GetProperty("star").GetInt32());
        Assert.Equal("#8899AA", body.GetProperty("color").GetString());
        Assert.Equal(1200, body.GetProperty("min_width").GetInt32());
        Assert.Equal(2400, body.GetProperty("max_height").GetInt32());
        var reset = JsonSerializer.SerializeToElement((query with { Filters = new() }).Body(hidden), options);
        Assert.Equal(JsonValueKind.Null, reset.GetProperty("star").ValueKind);
        Assert.Equal(JsonValueKind.Null, reset.GetProperty("ext").ValueKind);
        Assert.Equal(JsonValueKind.Null, reset.GetProperty("color").ValueKind);
        Assert.Equal(JsonValueKind.Null, reset.GetProperty("min_width").ValueKind);
        Assert.Equal("日落", reset.GetProperty("keywords")[0].GetString());
        Assert.Equal("name", reset.GetProperty("order_by").GetString());
    }

    [Fact]
    public void PinnedFiltersFollowNavigationAndCountsUseEachLocation()
    {
        var counts = FilterCounts.From([Item("a.PNG"), Item("b.png") with { Star = 2 }, Item("c.jpg")]);
        Assert.Equal([2, 0, 1, 0, 0, 0], counts.Stars);
        Assert.Equal(2, counts.Extensions["png"]);
        Assert.Equal(1, counts.Extensions["jpg"]);
        using var session = LibrarySession.Connect("localhost", "test");
        var state = new LibraryBrowser(session) { FiltersPinned = true, Filters = new(0, Ext: "png") };
        state.Go(new(Scope.Tag, "蓝", "蓝"));
        state.Step(-1);
        Assert.Equal(new ItemFilters(0, Ext: "png"), state.Filters);
        state.FiltersPinned = false;
        state.Step(1);
        Assert.Equal(0, state.Filters.Count);
    }

    [Fact]
    public void HistoryTruncatesForwardNavigation()
    {
        using var session = LibrarySession.Connect("localhost", "test");
        var state = new LibraryBrowser(session);
        state.Go(new(Scope.Trash, "回收站"));
        state.Filters = new(Star: 3);
        state.Step(-1);
        Assert.Equal(0, state.Filters.Count);
        Assert.True(state.CanForward);
        state.Go(new(Scope.Tag, "蓝", "蓝"));
        Assert.False(state.CanForward);
        Assert.True(state.CanBack);
    }
}
