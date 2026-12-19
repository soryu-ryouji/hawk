using System.IO;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using Hawk.Win.Core;
using Xunit;

namespace Hawk.Win.Tests;

public class VideoTests
{
    private static readonly JsonSerializerOptions Json = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    [Fact]
    public void AssetAndDetailReadVideoMetadataAndFormatDuration()
    {
        var asset = JsonSerializer.Deserialize<Asset>("""
            {
              "id": "abc123", "path": "clips/demo.mp4", "width": 1920, "height": 1080,
              "star": 0, "size": 10240, "resource_kind": "video",
              "media": {
                "status": "ready", "duration_ms": 3723000, "mime_type": "video/mp4",
                "video_codec": "h264", "audio_codec": "aac", "has_audio": true
              }
            }
            """, Json);
        Assert.NotNull(asset);
        Assert.True(asset.IsVideo);
        Assert.False(asset.IsImage);
        Assert.Equal("视频 · 1:02:03", asset.Caption);
        Assert.Equal("1920 × 1080", asset.Dimensions);
        Assert.Equal("ready", asset.Media!.Status);
        Assert.Equal("h264", asset.Media.VideoCodec);
        Assert.True(asset.Media.HasAudio);

        var detail = JsonSerializer.Deserialize<Detail>("""
            {
              "id": "abc123", "path": "clips/demo.mp4", "name": "demo", "ext": "mp4",
              "tags": [], "categories": [], "annotation": null, "url": null, "star": 0,
              "palette": [], "modification_time": 0, "resource_kind": "video",
              "media": { "status": "ready", "duration_ms": 65000, "has_audio": false }
            }
            """, Json);
        Assert.NotNull(detail);
        Assert.Equal("video", detail.ResourceKind);
        Assert.Equal(65000, detail.Media!.DurationMs);
        Assert.False(detail.Media.HasAudio);
        var shorter = asset with { Media = detail.Media };
        Assert.Equal("视频 · 01:05", shorter.Caption);
        Assert.Equal("00:00", Asset.FormatDuration(-1));
    }

    [Fact]
    public async Task PlaybackCreatesScopedSessionAndDeletesEscapedTicket()
    {
        var requests = new List<CapturedRequest>();
        using var api = new HawkApi(new Uri("http://localhost:27375"), new StubHandler(async (request, token) =>
        {
            requests.Add(await CapturedRequest.Read(request, token));
            if (request.Method == HttpMethod.Post)
                return JsonResponse("""
                    {"status":"success","data":{"url":"item/file?id=abc123&path=clips%2Fdemo.mp4&playback=ticket%2Fwith%20space&unlock=lock-ticket","expires_at":1712345678901}}
                    """);
            return JsonResponse("""{"status":"success","data":{}}""");
        }));
        api.Authorize("long-term-secret");

        var playback = await api.StartPlayback(new("abc123", "clips/demo.mp4"), CancellationToken.None);
        Assert.Equal("ticket/with space", playback.Ticket);
        Assert.Equal(1712345678901, playback.ExpiresAt);
        Assert.StartsWith("http://localhost:27375/api/v1/item/file?", playback.Url.OriginalString);
        Assert.Contains("unlock=lock-ticket", playback.Url.Query);
        Assert.DoesNotContain("long-term-secret", playback.Url.OriginalString);

        await api.DeletePlayback(playback.Ticket, CancellationToken.None);
        Assert.Equal(2, requests.Count);
        Assert.Equal("http://localhost:27375/api/v1/item/playback", requests[0].Uri);
        Assert.Equal("Bearer long-term-secret", requests[0].Authorization);
        using var body = JsonDocument.Parse(requests[0].Body!);
        Assert.Equal("abc123", body.RootElement.GetProperty("id").GetString());
        Assert.Equal("clips/demo.mp4", body.RootElement.GetProperty("path").GetString());
        Assert.Equal(HttpMethod.Delete, requests[1].Method);
        Assert.Equal("http://localhost:27375/api/v1/item/playback/ticket%2Fwith%20space", requests[1].Uri);
    }

    [Fact]
    public async Task PlaybackRejectsResponseWithoutTicket()
    {
        using var api = new HawkApi(new Uri("http://localhost:27375"), new StubHandler((_, _) =>
            Task.FromResult(JsonResponse("""{"status":"success","data":{"url":"item/file?id=abc123","expires_at":1}}"""))));
        await Assert.ThrowsAsync<InvalidDataException>(() => api.StartPlayback(new("abc123", "demo.mp4"), CancellationToken.None));
    }

    [Fact]
    public async Task DownloadUsesItemLocationAndStreamsBytes()
    {
        var expected = Enumerable.Range(0, 8192).Select(i => (byte)i).ToArray();
        CapturedRequest? captured = null;
        using var api = new HawkApi(new Uri("http://localhost:27375"), new StubHandler(async (request, token) =>
        {
            captured = await CapturedRequest.Read(request, token);
            return new HttpResponseMessage(HttpStatusCode.OK) { Content = new ByteArrayContent(expected) };
        }));
        using var target = new MemoryStream();
        await api.Download(new("hash value", "folder/video #1.mp4"), target, CancellationToken.None);
        Assert.Equal(expected, target.ToArray());
        Assert.NotNull(captured);
        Assert.Equal(HttpMethod.Get, captured.Method);
        Assert.Equal("http://localhost:27375/api/v1/item/file?id=hash%20value&path=folder%2Fvideo%20%231.mp4", captured.Uri);
    }

    private static HttpResponseMessage JsonResponse(string json) => new(HttpStatusCode.OK)
    {
        Content = new StringContent(json, Encoding.UTF8, "application/json"),
    };

    private sealed record CapturedRequest(HttpMethod Method, string Uri, string? Body, string? Authorization)
    {
        public static async Task<CapturedRequest> Read(HttpRequestMessage request, CancellationToken token) => new(
            request.Method,
            request.RequestUri!.OriginalString,
            request.Content == null ? null : await request.Content.ReadAsStringAsync(token),
            request.Headers.Authorization?.ToString());
    }

    private sealed class StubHandler(Func<HttpRequestMessage, CancellationToken, Task<HttpResponseMessage>> respond) : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken) =>
            respond(request, cancellationToken);
    }
}
