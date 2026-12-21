using System.Net;
using System.Net.Http;
using System.Text;
using Hawk.Win.Core;
using Xunit;

namespace Hawk.Win.Tests;

public class LockTests
{
    [Fact]
    public async Task OneTicketUnlocksEveryEntryAndAnyRelockClearsIt()
    {
        using var handler = new LockApiHandler();
        using var api = new HawkApi(new Uri("http://localhost:27375"), handler);
        var folder = new Dimension("folder", "私密");
        var category = new Dimension("category", "参考");
        var tag = new Dimension("tag", "风景");

        Assert.False(api.HasUnlockTicket);
        Assert.False(api.Unlocked(folder));
        Assert.True(await api.Unlock(folder, "口令", CancellationToken.None));
        Assert.True(api.HasUnlockTicket);
        Assert.True(api.Unlocked(folder));
        Assert.True(api.Unlocked(category));
        Assert.True(api.Unlocked(tag));
        await api.Get<LibraryInfo>("library/info", CancellationToken.None);
        Assert.Equal("ticket-1", handler.Requests[^1].Unlock);

        // 从另一个入口解锁会替换唯一票据，后续请求只带这一份。
        Assert.True(await api.Unlock(tag, "口令", CancellationToken.None));
        await api.Get<LibraryInfo>("library/info", CancellationToken.None);
        Assert.Equal("ticket-2", handler.Requests[^1].Unlock);
        Assert.True(api.Unlocked(folder));

        api.Relock(folder);
        Assert.False(api.HasUnlockTicket);
        Assert.False(api.Unlocked(folder));
        Assert.False(api.Unlocked(category));
        Assert.False(api.Unlocked(tag));
        await api.Get<LibraryInfo>("library/info", CancellationToken.None);
        Assert.Null(handler.Requests[^1].Unlock);

        Assert.True(await api.Unlock(category, "口令", CancellationToken.None));
        Assert.True(api.Unlocked(folder));
        api.Relock();
        Assert.False(api.HasUnlockTicket);
        Assert.False(api.Unlocked(tag));
    }

    [Fact]
    public async Task RelockDiscardsPendingUnlock()
    {
        using var handler = new LockApiHandler { Gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously) };
        using var api = new HawkApi(new Uri("http://localhost:27375"), handler);
        var pending = api.Unlock(new Dimension("folder", "私密"), "口令", CancellationToken.None);
        while (handler.Requests.Count == 0) await Task.Delay(10);
        api.Relock(new Dimension("tag", "风景"));
        handler.Gate.SetResult();
        Assert.False(await pending);
        Assert.False(api.HasUnlockTicket);
        Assert.False(api.Unlocked(new Dimension("folder", "私密")));
    }

    private sealed record CapturedRequest(string Path, string? Unlock);

    private sealed class LockApiHandler : HttpMessageHandler
    {
        private int grants;
        public List<CapturedRequest> Requests { get; } = [];
        public TaskCompletionSource? Gate { get; init; }

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var unlock = request.Headers.TryGetValues("X-Hawk-Unlock", out var values) ? string.Join(",", values) : null;
            Requests.Add(new(request.RequestUri!.AbsolutePath, unlock));
            if (request.RequestUri.AbsolutePath.EndsWith("/lock/unlock", StringComparison.Ordinal))
            {
                if (Gate != null) await Gate.Task.WaitAsync(cancellationToken);
                var ticket = "ticket-" + Interlocked.Increment(ref grants);
                return Json("{\"status\":\"success\",\"data\":{\"unlock_token\":\"" + ticket + "\"}}");
            }
            return Json("""{"status":"success","data":{"name":"素材库","path":"D:\\素材"}}""");
        }

        private static HttpResponseMessage Json(string json) => new(HttpStatusCode.OK)
        {
            Content = new StringContent(json, Encoding.UTF8, "application/json"),
        };
    }
}
