using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using OrangeHub.Core.Http;
using OrangeHub.Core.Security;

namespace OrangeHub.Core.Auth;

public sealed class DesktopAuthClient
{
    private readonly OrangeHubHttpClient _http;

    public TimeSpan DefaultPollInterval { get; set; } = TimeSpan.FromMilliseconds(1500);

    public DesktopAuthClient(OrangeHubHttpClient http)
    {
        _http = http ?? throw new ArgumentNullException(nameof(http));
    }

    public async Task<DesktopAuthStartResult> StartAsync(string deviceName, CancellationToken ct = default)
    {
        var baseUri = _http.BaseUri ?? throw new InvalidOperationException("请先配置 Mikan Hub 服务器地址");
        var pkce = PkceGenerator.CreateS256();
        var cleanName = string.IsNullOrWhiteSpace(deviceName) ? "Windows 电脑" : deviceName.Trim();

        using var req = _http.CreateRequest(HttpMethod.Post, "/api/desktop/auth/start");
        req.Content = JsonContent.Create(new DesktopAuthStartRequest(
            DeviceName: cleanName,
            Platform: "windows",
            CodeChallenge: pkce.CodeChallenge));

        using var resp = await _http.SendIsolatedAsync(req, ct: ct).ConfigureAwait(false);
        if (!resp.IsSuccessStatusCode)
        {
            throw await ApiException.FromResponseAsync(resp, ct).ConfigureAwait(false);
        }

        var json = await resp.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;

        var pairId = GetString(root, "pairId");
        var authorizeUrl = GetString(root, "authorizeUrl");
        if (string.IsNullOrWhiteSpace(pairId) || string.IsNullOrWhiteSpace(authorizeUrl))
        {
            throw new InvalidOperationException("服务器返回的授权信息不完整（缺少 pairId 或 authorizeUrl）");
        }

        var fullUri = ResolveSafeAuthorizeUri(baseUri, authorizeUrl);
        var expiresAt = ParseExpiresAt(root) ?? DateTimeOffset.UtcNow.AddMinutes(5);

        return new DesktopAuthStartResult(
            PairId: pairId,
            FullAuthorizeUri: fullUri,
            RawAuthorizeUrl: authorizeUrl,
            ExpiresAt: expiresAt,
            CodeVerifier: pkce.CodeVerifier);
    }

    public async Task<DesktopAuthPollResult> PollOnceAsync(DesktopAuthStartResult start, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(start);

        using var req = _http.CreateRequest(HttpMethod.Post, "/api/desktop/auth/poll");
        req.Content = JsonContent.Create(new DesktopAuthPollRequest(
            PairId: start.PairId,
            CodeVerifier: start.CodeVerifier));

        // P1-03: Send poll isolated from existing CookieContainer so re-login NEVER relies on stale cookies
        using var resp = await _http.SendIsolatedAsync(req, ct: ct).ConfigureAwait(false);
        var body = await resp.Content.ReadAsStringAsync(ct).ConfigureAwait(false);

        string? status = null;
        string? message = null;
        string? userName = null;
        int? retryAfterMs = null;

        if (!string.IsNullOrWhiteSpace(body))
        {
            try
            {
                using var doc = JsonDocument.Parse(body);
                if (doc.RootElement.ValueKind == JsonValueKind.Object)
                {
                    var r = doc.RootElement;
                    status = GetString(r, "status");
                    message = GetString(r, "message");
                    retryAfterMs = GetInt(r, "retryAfterMs");
                    userName = ExtractUserDisplayName(r);
                }
            }
            catch (JsonException)
            {
                // Handled below — never implicitly treated as approved
            }
        }

        // Strict 4-state machine: pending | approved | denied | expired
        if (resp.StatusCode == HttpStatusCode.Accepted ||
            string.Equals(status, "pending", StringComparison.OrdinalIgnoreCase))
        {
            return new DesktopAuthPollResult(AuthPollStatus.Pending, Message: message ?? "等待浏览器确认授权…", RetryAfterMs: retryAfterMs);
        }

        if (resp.StatusCode == HttpStatusCode.Forbidden ||
            string.Equals(status, "denied", StringComparison.OrdinalIgnoreCase) ||
            string.Equals(status, "rejected", StringComparison.OrdinalIgnoreCase))
        {
            return new DesktopAuthPollResult(AuthPollStatus.Denied, Message: message ?? "浏览器端已拒绝本次登录授权");
        }

        if (resp.StatusCode == HttpStatusCode.Gone ||
            resp.StatusCode == HttpStatusCode.NotFound ||
            string.Equals(status, "expired", StringComparison.OrdinalIgnoreCase))
        {
            return new DesktopAuthPollResult(AuthPollStatus.Expired, Message: message ?? "登录授权请求已过期，请重试");
        }

        if (resp.IsSuccessStatusCode)
        {
            if (!string.Equals(status, "approved", StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException(
                    $"服务器返回了无法识别的授权状态（status={status ?? "空"}），已拒绝建立登录态，请重试。");
            }

            var baseUri = _http.BaseUri ?? throw new InvalidOperationException("尚未配置 Mikan Hub 服务器地址");
            var freshCookies = ParseResponseSetCookies(resp, baseUri);
            if (freshCookies.Count == 0)
            {
                throw new InvalidOperationException("授权已通过但本次响应未下发新的登录 Set-Cookie，请重试。");
            }

            _http.ReplaceAndPersistSessionCookies(freshCookies, userName);
            return new DesktopAuthPollResult(AuthPollStatus.Approved, UserDisplayName: userName, Message: "登录成功");
        }

        throw new ApiException(resp.StatusCode, status ?? ((int)resp.StatusCode).ToString(),
            message ?? $"轮询登录状态失败 ({(int)resp.StatusCode})", body);
    }

    public async Task<DesktopAuthPollResult> WaitForApprovalAsync(
        DesktopAuthStartResult start,
        Action<DesktopAuthPollResult>? onPollUpdate = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(start);

        while (true)
        {
            ct.ThrowIfCancellationRequested();
            if (DateTimeOffset.UtcNow >= start.ExpiresAt)
            {
                return new DesktopAuthPollResult(AuthPollStatus.Expired, Message: "登录授权请求已超时，请重新发起");
            }

            var result = await PollOnceAsync(start, ct).ConfigureAwait(false);
            onPollUpdate?.Invoke(result);

            if (result.Status != AuthPollStatus.Pending)
            {
                return result;
            }

            var delay = result.RetryAfterMs is > 0
                ? TimeSpan.FromMilliseconds(Math.Clamp(result.RetryAfterMs.Value, 100, 10000))
                : DefaultPollInterval;

            var remaining = start.ExpiresAt - DateTimeOffset.UtcNow;
            if (remaining <= TimeSpan.Zero)
            {
                return new DesktopAuthPollResult(AuthPollStatus.Expired, Message: "登录授权请求已超时，请重新发起");
            }

            if (delay > remaining)
            {
                delay = remaining;
            }

            await Task.Delay(delay, ct).ConfigureAwait(false);
        }
    }

    /// <summary>
    /// Sign-out: the session is made unusable locally first (<see cref="OrangeHubHttpClient.BeginSignOut"/>, which a
    /// caller may already have done), then revoked on the server (best effort), then cleared locally, unless
    /// another session was committed meanwhile. Throws if deleting the local DPAPI file fails so callers never
    /// falsely claim logout succeeded.
    /// </summary>
    /// <remarks>
    /// One sign-out uses one ticket from start to end (review R4-06): pass the ticket of
    /// <see cref="OrangeHubHttpClient.BeginSignOut"/> if the caller started the sign-out; the remote revoke is sent
    /// only while that ticket is still the sign-out in progress.
    /// </remarks>
    public async Task LogoutAsync(SignOutTicket? ticket = null, CancellationToken ct = default)
    {
        ticket ??= _http.BeginSignOut();
        if (_http.BaseUri is not null && ticket.HadSession && _http.IsCurrentSignOut(ticket))
        {
            try
            {
                using var req = _http.CreateRequest(HttpMethod.Post, "/api/desktop/auth/logout");
                using var resp = await _http.SendAsync(req, allowAutoPersistCookies: false, ct: ct).ConfigureAwait(false);
                if (resp.StatusCode == HttpStatusCode.NotFound)
                {
                    using var fallbackReq = _http.CreateRequest(HttpMethod.Post, "/api/auth/logout");
                    using var _ = await _http.SendAsync(fallbackReq, allowAutoPersistCookies: false, ct: ct).ConfigureAwait(false);
                }
            }
            catch
            {
                // Still clear local credentials even if remote revoke is unreachable
            }
        }

        _http.EndSignOut(ticket);
    }

    public static Uri ResolveSafeAuthorizeUri(Uri baseUri, string rawAuthorizeUrl)
    {
        if (!Uri.TryCreate(baseUri, rawAuthorizeUrl, out var resolved))
        {
            throw new InvalidOperationException("服务器返回的 authorizeUrl 格式无效");
        }

        if (resolved.Scheme != Uri.UriSchemeHttp && resolved.Scheme != Uri.UriSchemeHttps)
        {
            throw new InvalidOperationException("拒绝打开非 http(s) 协议的授权链接");
        }

        if (!string.Equals(baseUri.GetLeftPart(UriPartial.Authority),
                resolved.GetLeftPart(UriPartial.Authority),
                StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException("拒绝跳转到非同源授权地址");
        }

        return resolved;
    }

    private static IReadOnlyList<StoredCookie> ParseResponseSetCookies(HttpResponseMessage response, Uri baseUri)
    {
        if (!response.Headers.TryGetValues("Set-Cookie", out var setCookieValues))
        {
            return Array.Empty<StoredCookie>();
        }

        var isolated = new CookieContainer();
        foreach (var header in setCookieValues)
        {
            if (string.IsNullOrWhiteSpace(header)) continue;
            try
            {
                isolated.SetCookies(baseUri, header);
            }
            catch (CookieException)
            {
                // Ignore individual malformed Set-Cookie header
            }
        }

        return CookieSnapshotHelper.ExtractCookies(isolated, baseUri);
    }

    private static DateTimeOffset? ParseExpiresAt(JsonElement root)
    {
        if (!root.TryGetProperty("expiresAt", out var el)) return null;
        if (el.ValueKind == JsonValueKind.Number && el.TryGetInt64(out var rawNum))
        {
            return rawNum > 10_000_000_000L
                ? DateTimeOffset.FromUnixTimeMilliseconds(rawNum)
                : DateTimeOffset.FromUnixTimeSeconds(rawNum);
        }
        if (el.ValueKind == JsonValueKind.String && DateTimeOffset.TryParse(el.GetString(), out var parsed))
        {
            return parsed;
        }
        return null;
    }

    private static string? ExtractUserDisplayName(JsonElement root)
    {
        if (root.TryGetProperty("user", out var userEl) && userEl.ValueKind == JsonValueKind.Object)
        {
            return GetString(userEl, "displayName") ?? GetString(userEl, "name") ?? GetString(userEl, "username");
        }
        return GetString(root, "userDisplayName") ?? GetString(root, "displayName");
    }

    private static string? GetString(JsonElement obj, string prop)
    {
        return obj.TryGetProperty(prop, out var el) && el.ValueKind == JsonValueKind.String
            ? el.GetString()
            : null;
    }

    private static int? GetInt(JsonElement obj, string prop)
    {
        return obj.TryGetProperty(prop, out var el) && el.ValueKind == JsonValueKind.Number && el.TryGetInt32(out var v)
            ? v
            : null;
    }
}
