using System.Net;
using System.Net.Http.Headers;
using System.Text.Json;
using Microsoft.AspNetCore.WebUtilities;

namespace Hawk.Win.Core;

internal static class BrowserUpload
{
    private const long MaxMetadata = 1L << 20;

    public static async Task<string> FolderName(HttpListenerRequest request, CancellationToken token)
    {
        if (request.ContentLength64 is <= 0 or > 8192 ||
            !MediaTypeHeaderValue.TryParse(request.ContentType, out var type) ||
            !string.Equals(type.MediaType, "application/json", StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException();

        using var json = await JsonDocument.ParseAsync(request.InputStream, cancellationToken: token);
        var root = json.RootElement;
        if (root.ValueKind != JsonValueKind.Object || root.EnumerateObject().Count() != 1 ||
            !root.TryGetProperty("name", out var name) || name.ValueKind != JsonValueKind.String)
            throw new InvalidDataException();
        return name.GetString()!;
    }

    public static async Task ReadItem(HttpListenerRequest request, MultipartFormDataContent upload, CancellationToken token)
    {
        if (request.ContentLength64 <= 0 ||
            !MediaTypeHeaderValue.TryParse(request.ContentType, out var type) ||
            !string.Equals(type.MediaType, "multipart/form-data", StringComparison.OrdinalIgnoreCase))
            throw new InvalidDataException();
        var boundary = type.Parameters.FirstOrDefault(p => p.Name.Equals("boundary", StringComparison.OrdinalIgnoreCase))?.Value?.Trim('"');
        if (string.IsNullOrEmpty(boundary) || boundary.Length > 128) throw new InvalidDataException();

        var reader = new MultipartReader(boundary, request.InputStream, 64 * 1024);
        var fields = new HashSet<string>();
        var remaining = MaxMetadata;
        while (await reader.ReadNextSectionAsync(token) is { } part)
        {
            if (!ContentDispositionHeaderValue.TryParse(part.ContentDisposition, out var header) ||
                !header.DispositionType.Equals("form-data", StringComparison.OrdinalIgnoreCase)) throw new InvalidDataException();
            var name = header.Name?.Trim('"');
            var isFile = header.FileName != null || header.FileNameStar != null;
            if (name is not ("file" or "folder_path" or "website") || isFile != (name == "file") || !fields.Add(name))
                throw new InvalidDataException();

            // 接收完整表单后再决定投递目标。超过阈值的内容落临时文件，随 multipart 一起释放。
            var buffer = new FileBufferingReadStream(part.Body, 128 * 1024);
            var content = new StreamContent(buffer);
            if (isFile)
            {
                upload.Add(content, "file", "blob");
                await buffer.CopyToAsync(Stream.Null, token);
                if (buffer.Length == 0) throw new InvalidDataException();
            }
            else
            {
                upload.Add(content, name);
                try { await buffer.DrainAsync(remaining, token); }
                catch (InvalidDataException e) when (buffer.Length > remaining)
                {
                    throw new HttpRequestException("表单文本字段合计超过 1 MiB", e, HttpStatusCode.RequestEntityTooLarge);
                }
                remaining -= buffer.Length;
            }
            buffer.Position = 0;
        }
        if (!fields.Contains("file")) throw new InvalidDataException();
    }
}
