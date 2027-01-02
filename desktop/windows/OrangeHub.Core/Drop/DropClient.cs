using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using OrangeHub.Core.Config;
using OrangeHub.Core.Http;

namespace OrangeHub.Core.Drop;

public sealed class DropClient
{
    public const long MaxFileBytes = 50L * 1024 * 1024;

    private static readonly Dictionary<string, string> ExtensionMimeMap = new(StringComparer.OrdinalIgnoreCase)
    {
        [".png"] = "image/png",
        [".jpg"] = "image/jpeg",
        [".jpeg"] = "image/jpeg",
        [".gif"] = "image/gif",
        [".webp"] = "image/webp",
        [".bmp"] = "image/bmp",
        [".pdf"] = "application/pdf",
        [".txt"] = "text/plain",
        [".md"] = "text/markdown",
        [".json"] = "application/json",
        [".zip"] = "application/zip",
        [".mp4"] = "video/mp4",
        [".mp3"] = "audio/mpeg",
        [".docx"] = "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        [".xlsx"] = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        [".pptx"] = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
    };

    private readonly OrangeHubHttpClient _http;

    public TimeSpan DownloadIdleReadTimeout { get; set; } = AtomicFileDownloader.DefaultIdleReadTimeout;

    public DropClient(OrangeHubHttpClient http)
    {
        _http = http ?? throw new ArgumentNullException(nameof(http));
    }

    public async Task<DropDevice> RegisterDeviceAsync(string deviceId, string deviceName, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(deviceId))
        {
            throw new ArgumentException("deviceId 不能为空", nameof(deviceId));
        }

        var cleanName = string.IsNullOrWhiteSpace(deviceName) ? "Windows 电脑" : deviceName.Trim();
        using var req = _http.CreateRequest(HttpMethod.Post, "/api/drop/devices/register");
        req.Content = JsonContent.Create(new
        {
            deviceId,
            deviceName = cleanName,
            name = cleanName,
            platform = "windows"
        });

        using var resp = await _http.SendAsync(req, ct: ct).ConfigureAwait(false);
        if (!resp.IsSuccessStatusCode)
        {
            throw await ApiException.FromResponseAsync(resp, ct).ConfigureAwait(false);
        }

        var json = await resp.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        var deviceEl = root.TryGetProperty("device", out var d) && d.ValueKind == JsonValueKind.Object ? d : root;
        return ParseDevice(deviceEl, defaultUserId: null, defaultUserName: null, currentDeviceId: deviceId);
    }

    public async Task<DropDeviceList> GetDevicesAsync(string? currentDeviceId = null, CancellationToken ct = default)
    {
        var path = string.IsNullOrWhiteSpace(currentDeviceId)
            ? "/api/drop/devices"
            : $"/api/drop/devices?device={Uri.EscapeDataString(currentDeviceId)}";

        using var req = _http.CreateRequest(HttpMethod.Get, path);
        using var resp = await _http.SendAsync(req, ct: ct).ConfigureAwait(false);
        if (!resp.IsSuccessStatusCode)
        {
            throw await ApiException.FromResponseAsync(resp, ct).ConfigureAwait(false);
        }

        var json = await resp.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        using var doc = JsonDocument.Parse(json);
        return ParseDeviceList(doc.RootElement, currentDeviceId);
    }

    public async Task<DropItem> SendTextAsync(
        string fromDeviceId,
        DropTarget target,
        string text,
        CancellationToken ct = default)
    {
        ValidateTarget(target);
        if (string.IsNullOrWhiteSpace(text))
        {
            throw new ArgumentException("文字内容不能为空", nameof(text));
        }

        var payload = new Dictionary<string, object?>
        {
            ["fromDeviceId"] = fromDeviceId,
            ["text"] = text
        };
        foreach (var (key, value) in BuildTargetFields(target))
        {
            payload[key] = value;
        }

        using var req = _http.CreateRequest(HttpMethod.Post, "/api/drop/items");
        req.Content = JsonContent.Create(payload);

        using var resp = await _http.SendAsync(req, ct: ct).ConfigureAwait(false);
        if (!resp.IsSuccessStatusCode)
        {
            throw await ApiException.FromResponseAsync(resp, ct).ConfigureAwait(false);
        }

        var json = await resp.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        return ParseItemResponse(json);
    }

    public async Task<DropItem> SendFileAsync(
        string fromDeviceId,
        DropTarget target,
        string filePath,
        CancellationToken ct = default)
    {
        ValidateTarget(target);
        if (string.IsNullOrWhiteSpace(filePath) || !File.Exists(filePath))
        {
            throw new FileNotFoundException("找不到要发送的文件", filePath);
        }

        var info = new FileInfo(filePath);
        if (info.Length <= 0)
        {
            throw new InvalidOperationException("不能发送空文件（0 字节）");
        }
        if (info.Length > MaxFileBytes)
        {
            throw new InvalidOperationException($"文件「{info.Name}」超过 50 MB 上限（当前 {info.Length / (1024.0 * 1024.0):F1} MB）");
        }

        await using var stream = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.Read, 81920, useAsync: true);
        var mime = GuessMimeType(info.Name);
        return await SendStreamAsync(fromDeviceId, target, stream, info.Name, mime, ct).ConfigureAwait(false);
    }

    public async Task<DropItem> SendBytesAsync(
        string fromDeviceId,
        DropTarget target,
        byte[] data,
        string filename,
        string? mimeType = null,
        CancellationToken ct = default)
    {
        ValidateTarget(target);
        ArgumentNullException.ThrowIfNull(data);
        if (data.Length == 0)
        {
            throw new InvalidOperationException("不能发送空内容");
        }
        if (data.Length > MaxFileBytes)
        {
            throw new InvalidOperationException($"内容超过 50 MB 上限（当前 {data.Length / (1024.0 * 1024.0):F1} MB）");
        }

        var safeName = AtomicFileDownloader.SanitizeFilename(filename, "clipboard.png");
        await using var ms = new MemoryStream(data, writable: false);
        return await SendStreamAsync(fromDeviceId, target, ms, safeName, mimeType ?? GuessMimeType(safeName), ct).ConfigureAwait(false);
    }

    public Task<string> DownloadItemFileAsync(
        DropItem item,
        string destinationDirectory,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(item);
        if (string.IsNullOrWhiteSpace(item.Id))
        {
            throw new ArgumentException("无效的条目 ID", nameof(item));
        }

        var relativeUrl = $"/api/drop/items/{Uri.EscapeDataString(item.Id)}/file";
        long? expectedSize = item.Size > 0 ? item.Size : null;
        return AtomicFileDownloader.DownloadToDirectoryAsync(
            _http,
            relativeUrl,
            destinationDirectory,
            item.Filename,
            expectedSize,
            DownloadIdleReadTimeout,
            ct);
    }

    /// <summary>
    /// Single encapsulated routing-field builder for Track A POST /api/drop/items contract:
    /// - Specific device: sends toDeviceId (plus toUserId when present for composite (user_id, device_id) identity)
    /// - Family member (any device): sends toUserId only (no toDeviceId)
    /// </summary>
    internal static IEnumerable<(string Key, string Value)> BuildTargetFields(DropTarget target)
    {
        if (target.Kind == DropTargetKind.Device)
        {
            yield return ("toDeviceId", target.DeviceId!);
            if (!string.IsNullOrWhiteSpace(target.UserId))
            {
                yield return ("toUserId", target.UserId);
            }
        }
        else
        {
            yield return ("toUserId", target.UserId!);
        }
    }

    /// <summary>
    /// The multipart body of POST /api/drop/items. Every part name is a quoted string (<c>name="fromDeviceId"</c>):
    /// family-hub reads only that form (drop-relay.js parsePartHeaders), while MultipartFormDataContent.Add(content,
    /// name) writes an unquoted token, with which the server sees no fields at all and answers 400. The file name
    /// goes as RFC 5987 <c>filename*=utf-8''…</c> (which the server prefers) plus a quoted ASCII fallback.
    /// </summary>
    internal static MultipartFormDataContent BuildUploadForm(
        string fromDeviceId, DropTarget target, Stream contentStream, string filename, string mimeType)
    {
        var form = new MultipartFormDataContent();
        if (!string.IsNullOrWhiteSpace(fromDeviceId))
        {
            AddTextField(form, "fromDeviceId", fromDeviceId);
        }

        foreach (var (key, value) in BuildTargetFields(target))
        {
            AddTextField(form, key, value);
        }

        AddTextField(form, "filename", filename);

        var filePart = new StreamContent(contentStream);
        filePart.Headers.ContentType = MediaTypeHeaderValue.Parse(mimeType);
        filePart.Headers.ContentDisposition = new ContentDispositionHeaderValue("form-data")
        {
            Name = "\"file\"",
            FileName = "\"" + AsciiFileNameFallback(filename) + "\"",
            FileNameStar = filename,
        };
        form.Add(filePart);
        return form;
    }

    private static void AddTextField(MultipartFormDataContent form, string name, string value)
    {
        var part = new StringContent(value, Encoding.UTF8);
        part.Headers.ContentDisposition = new ContentDispositionHeaderValue("form-data") { Name = "\"" + name + "\"" };
        form.Add(part);
    }

    private static string AsciiFileNameFallback(string filename)
    {
        var chars = filename.Select(c => c is >= ' ' and <= '~' and not '"' and not '\\' ? c : '_').ToArray();
        return chars.Length == 0 ? "file" : new string(chars);
    }

    private async Task<DropItem> SendStreamAsync(
        string fromDeviceId,
        DropTarget target,
        Stream contentStream,
        string filename,
        string mimeType,
        CancellationToken ct)
    {
        using var form = BuildUploadForm(fromDeviceId, target, contentStream, filename, mimeType);
        using var req = _http.CreateRequest(HttpMethod.Post, "/api/drop/items");
        req.Content = form;

        using var resp = await _http.SendAsync(req, timeout: _http.TransferTimeout, ct: ct).ConfigureAwait(false);
        if (!resp.IsSuccessStatusCode)
        {
            throw await ApiException.FromResponseAsync(resp, ct).ConfigureAwait(false);
        }

        var json = await resp.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        return ParseItemResponse(json);
    }

    private static void ValidateTarget(DropTarget target)
    {
        ArgumentNullException.ThrowIfNull(target);
        if (target.Kind == DropTargetKind.Device && string.IsNullOrWhiteSpace(target.DeviceId))
        {
            throw new ArgumentException("目标设备 ID 不能为空", nameof(target));
        }
        if (target.Kind == DropTargetKind.FamilyMember && string.IsNullOrWhiteSpace(target.UserId))
        {
            throw new ArgumentException("目标家人 userId 不能为空", nameof(target));
        }
    }

    internal static DropDeviceList ParseDeviceList(JsonElement root, string? fallbackCurrentDeviceId)
    {
        DropUser? me = null;
        if (root.TryGetProperty("me", out var meEl) && meEl.ValueKind == JsonValueKind.Object)
        {
            var id = GetString(meEl, "id") ?? GetString(meEl, "userId") ?? string.Empty;
            var name = GetString(meEl, "displayName") ?? GetString(meEl, "name") ?? string.Empty;
            if (!string.IsNullOrEmpty(id) || !string.IsNullOrEmpty(name))
            {
                me = new DropUser(id, name);
            }
        }

        // P1-01: Prefer frozen contract field "currentDeviceId", falling back to legacy "thisDeviceId"
        var currentDeviceId = GetString(root, "currentDeviceId")
                              ?? GetString(root, "thisDeviceId")
                              ?? fallbackCurrentDeviceId;
        var myDevices = new List<DropDevice>();
        var familyDevices = new List<DropDevice>();
        var familyMembers = new List<FamilyMember>();
        var seenMembers = new HashSet<string>(StringComparer.Ordinal);

        if (TryGetArray(root, "myDevices", out var myArr) || TryGetArray(root, "mine", out myArr))
        {
            foreach (var el in myArr.EnumerateArray())
            {
                if (el.ValueKind == JsonValueKind.Object)
                {
                    myDevices.Add(ParseDevice(el, me?.Id, null, currentDeviceId));
                }
            }
        }

        if (TryGetArray(root, "familyDevices", out var famDevArr))
        {
            foreach (var el in famDevArr.EnumerateArray())
            {
                if (el.ValueKind == JsonValueKind.Object)
                {
                    familyDevices.Add(ParseDevice(el, null, null, null));
                }
            }
        }

        if (TryGetArray(root, "familyMembers", out var famMemArr))
        {
            foreach (var el in famMemArr.EnumerateArray())
            {
                if (el.ValueKind != JsonValueKind.Object) continue;
                var uid = GetString(el, "userId") ?? GetString(el, "id") ?? string.Empty;
                var uname = GetString(el, "displayName") ?? GetString(el, "userName") ?? GetString(el, "name") ?? "家庭成员";
                if (string.IsNullOrWhiteSpace(uid) || !seenMembers.Add(uid)) continue;

                var hasOnline = GetBool(el, "online") ?? GetBool(el, "hasOnlineDevice")
                    ?? familyDevices.Any(d => string.Equals(d.UserId, uid, StringComparison.Ordinal) && d.Online);
                familyMembers.Add(new FamilyMember(uid, uname, hasOnline));
            }
        }

        // Legacy fallback: family: [{ userId, userName, devices: [...] }]
        if (familyDevices.Count == 0 && familyMembers.Count == 0 && TryGetArray(root, "family", out var legacyFam))
        {
            foreach (var f in legacyFam.EnumerateArray())
            {
                if (f.ValueKind != JsonValueKind.Object) continue;
                var uid = GetString(f, "userId") ?? GetString(f, "id") ?? string.Empty;
                var uname = GetString(f, "userName") ?? GetString(f, "displayName") ?? GetString(f, "name") ?? "家庭成员";
                var hasOnline = false;

                if (TryGetArray(f, "devices", out var devs))
                {
                    foreach (var d in devs.EnumerateArray())
                    {
                        if (d.ValueKind != JsonValueKind.Object) continue;
                        var parsed = ParseDevice(d, uid, uname, null);
                        familyDevices.Add(parsed);
                        if (parsed.Online) hasOnline = true;
                    }
                }

                if (!string.IsNullOrWhiteSpace(uid) && seenMembers.Add(uid))
                {
                    familyMembers.Add(new FamilyMember(uid, uname, hasOnline));
                }
            }
        }

        foreach (var fd in familyDevices)
        {
            if (!string.IsNullOrWhiteSpace(fd.UserId) && seenMembers.Add(fd.UserId))
            {
                familyMembers.Add(new FamilyMember(
                    fd.UserId,
                    fd.UserName ?? "家庭成员",
                    familyDevices.Any(d => string.Equals(d.UserId, fd.UserId, StringComparison.Ordinal) && d.Online)));
            }
        }

        return new DropDeviceList(me, currentDeviceId, myDevices, familyDevices, familyMembers);
    }

    internal static DropItem ParseItemResponse(string json)
    {
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        var itemEl = root.TryGetProperty("item", out var inner) && inner.ValueKind == JsonValueKind.Object
            ? inner
            : root;
        return ParseItem(itemEl);
    }

    internal static DropItem ParseItem(JsonElement el)
    {
        string? fromUserId = GetString(el, "fromUserId");
        string? fromUserName = GetString(el, "fromUserName");
        string? fromDeviceId = GetString(el, "fromDeviceId");
        string? fromDeviceName = GetString(el, "fromDeviceName");

        if (el.TryGetProperty("from", out var fromEl) && fromEl.ValueKind == JsonValueKind.Object)
        {
            fromUserId ??= GetString(fromEl, "userId") ?? GetString(fromEl, "id");
            fromUserName ??= GetString(fromEl, "userName") ?? GetString(fromEl, "displayName");
            fromDeviceId ??= GetString(fromEl, "deviceId");
            fromDeviceName ??= GetString(fromEl, "deviceName") ?? GetString(fromEl, "name");
        }

        string? toUserId = GetString(el, "toUserId");
        string? toUserName = GetString(el, "toUserName");
        string? toDeviceId = GetString(el, "toDeviceId");
        string? toDeviceName = GetString(el, "toDeviceName");

        if (el.TryGetProperty("to", out var toEl) && toEl.ValueKind == JsonValueKind.Object)
        {
            toUserId ??= GetString(toEl, "userId") ?? GetString(toEl, "id");
            toUserName ??= GetString(toEl, "userName") ?? GetString(toEl, "displayName");
            toDeviceId ??= GetString(toEl, "deviceId");
            toDeviceName ??= GetString(toEl, "deviceName") ?? GetString(toEl, "name");
        }

        return new DropItem(
            Id: GetString(el, "id") ?? string.Empty,
            Kind: GetString(el, "kind") ?? (GetString(el, "text") is not null ? "text" : "file"),
            Text: GetString(el, "text") ?? GetString(el, "textContent"),
            Filename: GetString(el, "filename") ?? GetString(el, "fileName"),
            MimeType: GetString(el, "mimeType") ?? GetString(el, "mime"),
            Size: GetLong(el, "size") ?? GetLong(el, "sizeBytes") ?? 0,
            FromUserId: fromUserId,
            FromUserName: fromUserName,
            FromDeviceId: fromDeviceId,
            FromDeviceName: fromDeviceName,
            ToUserId: toUserId,
            ToUserName: toUserName,
            ToDeviceId: toDeviceId,
            ToDeviceName: toDeviceName,
            Outgoing: GetBool(el, "outgoing") ?? false,
            Incoming: GetBool(el, "incoming") ?? true,
            ToThisDevice: GetBool(el, "toThisDevice") ?? false,
            CreatedAt: GetLong(el, "createdAt") ?? 0,
            ExpiresAt: GetLong(el, "expiresAt") ?? 0);
    }

    private static DropDevice ParseDevice(JsonElement el, string? defaultUserId, string? defaultUserName, string? currentDeviceId)
    {
        var id = GetString(el, "id") ?? GetString(el, "deviceId") ?? string.Empty;
        var name = GetString(el, "name") ?? GetString(el, "deviceName") ?? GetString(el, "displayName") ?? "未命名设备";
        var platform = GetString(el, "platform") ?? "other";
        var online = GetBool(el, "online") ?? false;
        var isCurrent = GetBool(el, "isCurrent")
                        ?? GetBool(el, "isThis")
                        ?? (!string.IsNullOrEmpty(currentDeviceId) && string.Equals(id, currentDeviceId, StringComparison.Ordinal));
        var lastSeen = GetLong(el, "lastSeenAt") ?? 0;
        var userId = GetString(el, "userId") ?? GetString(el, "ownerUserId") ?? defaultUserId;
        var userName = GetString(el, "userName") ?? GetString(el, "ownerName") ?? GetString(el, "ownerDisplayName") ?? defaultUserName;

        return new DropDevice(id, name, platform, online, isCurrent, lastSeen, userId, userName);
    }

    public static string GuessMimeType(string filename)
    {
        var ext = Path.GetExtension(filename ?? string.Empty);
        return !string.IsNullOrEmpty(ext) && ExtensionMimeMap.TryGetValue(ext, out var mime)
            ? mime
            : "application/octet-stream";
    }

    private static bool TryGetArray(JsonElement obj, string prop, out JsonElement array)
    {
        if (obj.TryGetProperty(prop, out array) && array.ValueKind == JsonValueKind.Array)
        {
            return true;
        }
        array = default;
        return false;
    }

    private static string? GetString(JsonElement obj, string prop)
    {
        return obj.TryGetProperty(prop, out var el) && el.ValueKind == JsonValueKind.String
            ? el.GetString()
            : null;
    }

    private static bool? GetBool(JsonElement obj, string prop)
    {
        if (!obj.TryGetProperty(prop, out var el)) return null;
        return el.ValueKind switch
        {
            JsonValueKind.True => true,
            JsonValueKind.False => false,
            _ => null
        };
    }

    private static long? GetLong(JsonElement obj, string prop)
    {
        return obj.TryGetProperty(prop, out var el) && el.ValueKind == JsonValueKind.Number && el.TryGetInt64(out var v)
            ? v
            : null;
    }
}
