using System.Text;
using System.Text.Json;
using OrangeHub.Core.Auth;
using OrangeHub.Core.Http;
using OrangeHub.Core.Security;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class PkceAndAuthTests : IDisposable
{
    private readonly string _tempDir;

    public PkceAndAuthTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "OrangeHubTests-Auth-" + Path.GetRandomFileName());
        Directory.CreateDirectory(_tempDir);
    }

    [Fact]
    public void PkceGenerator_ProducesValidRfc7636S256Pair()
    {
        var pair = PkceGenerator.CreateS256();
        Assert.Equal(43, pair.CodeVerifier.Length);
        Assert.DoesNotContain("=", pair.CodeVerifier);
        Assert.DoesNotContain("+", pair.CodeVerifier);
        Assert.DoesNotContain("/", pair.CodeVerifier);

        var recomputed = PkceGenerator.ComputeS256Challenge(pair.CodeVerifier);
        Assert.Equal(pair.CodeChallenge, recomputed);
    }

    [Fact]
    public async Task BrowserPkceAuthFlow_StartPollSetCookiePersistAndLogout_EndToEnd()
    {
        string? capturedChallenge = null;
        string? capturedPairId = null;
        int pollCount = 0;
        bool logoutCalled = false;

        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            if (req.Method == "POST" && req.Path == "/api/desktop/auth/start")
            {
                using var doc = JsonDocument.Parse(req.BodyText);
                Assert.Equal("windows", doc.RootElement.GetProperty("platform").GetString());
                Assert.Equal("Study-PC", doc.RootElement.GetProperty("deviceName").GetString());
                capturedChallenge = doc.RootElement.GetProperty("codeChallenge").GetString();
                capturedPairId = "pair-test-0001";

                var expiresAt = DateTimeOffset.UtcNow.AddMinutes(5).ToUnixTimeMilliseconds();
                await ctx.WriteJsonAsync(200, "OK", JsonSerializer.Serialize(new
                {
                    pairId = capturedPairId,
                    authorizeUrl = $"/desktop-auth?pairId={capturedPairId}",
                    expiresAt
                }));
                return;
            }

            if (req.Method == "POST" && req.Path == "/api/desktop/auth/poll")
            {
                using var doc = JsonDocument.Parse(req.BodyText);
                var pairId = doc.RootElement.GetProperty("pairId").GetString();
                var verifier = doc.RootElement.GetProperty("codeVerifier").GetString();
                Assert.Equal(capturedPairId, pairId);
                Assert.Equal(capturedChallenge, PkceGenerator.ComputeS256Challenge(verifier!));

                pollCount++;
                if (pollCount == 1)
                {
                    await ctx.WriteJsonAsync(202, "Accepted", JsonSerializer.Serialize(new
                    {
                        status = "pending",
                        retryAfterMs = 100
                    }));
                    return;
                }

                await ctx.WriteJsonAsync(200, "OK", JsonSerializer.Serialize(new
                {
                    status = "approved",
                    user = new { id = "u-1", displayName = "测试家人" }
                }), new[]
                {
                    ("Set-Cookie", "oh_session=mock-session-value-xyz; Path=/; HttpOnly; SameSite=Lax")
                });
                return;
            }

            if (req.Method == "POST" && req.Path == "/api/desktop/auth/logout")
            {
                var cookie = req.GetHeader("Cookie");
                Assert.NotNull(cookie);
                Assert.Contains("oh_session=mock-session-value-xyz", cookie);
                logoutCalled = true;
                await ctx.WriteJsonAsync(200, "OK", "{\"ok\":true}");
                return;
            }

            await ctx.WriteJsonAsync(404, "Not Found", "{\"error\":\"not_found\"}");
        });

        var store = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(store, server.BaseUrl);
        var auth = new DesktopAuthClient(http)
        {
            DefaultPollInterval = TimeSpan.FromMilliseconds(50)
        };

        var start = await auth.StartAsync("Study-PC");
        Assert.Equal("pair-test-0001", start.PairId);
        Assert.Equal($"{server.BaseUrl}/desktop-auth?pairId=pair-test-0001", start.FullAuthorizeUri.ToString());

        var result = await auth.WaitForApprovalAsync(start);
        Assert.Equal(AuthPollStatus.Approved, result.Status);
        Assert.Equal("测试家人", result.UserDisplayName);
        Assert.Equal(2, pollCount);
        Assert.True(http.HasSessionCookies);
        Assert.True(File.Exists(store.FilePath));

        // Verify raw DPAPI file on disk does NOT contain plaintext session cookie
        var rawDiskText = Encoding.UTF8.GetString(File.ReadAllBytes(store.FilePath));
        Assert.DoesNotContain("mock-session-value-xyz", rawDiskText);

        // Reload in a fresh HttpClient to verify DPAPI restoration
        using var freshHttp = new OrangeHubHttpClient(store, server.BaseUrl);
        Assert.True(freshHttp.HasSessionCookies);
        Assert.Equal("测试家人", freshHttp.UserDisplayName);

        // Logout revokes server-side and deletes local DPAPI store
        var freshAuth = new DesktopAuthClient(freshHttp);
        await freshAuth.LogoutAsync();
        Assert.True(logoutCalled);
        Assert.False(freshHttp.HasSessionCookies);
        Assert.False(File.Exists(store.FilePath));
    }

    [Fact]
    public void ResolveSafeAuthorizeUri_BlocksCrossOriginAndUnsafeSchemes()
    {
        var baseUri = new Uri("https://orangehub.example.com/");

        var ok = DesktopAuthClient.ResolveSafeAuthorizeUri(baseUri, "/desktop-auth?pairId=abc");
        Assert.Equal("https://orangehub.example.com/desktop-auth?pairId=abc", ok.ToString());

        Assert.Throws<InvalidOperationException>(() =>
            DesktopAuthClient.ResolveSafeAuthorizeUri(baseUri, "https://evil.example.net/steal"));
        Assert.Throws<InvalidOperationException>(() =>
            DesktopAuthClient.ResolveSafeAuthorizeUri(baseUri, "javascript:alert(1)"));
        Assert.Throws<InvalidOperationException>(() =>
            DesktopAuthClient.ResolveSafeAuthorizeUri(baseUri, "file:///C:/Windows/win.ini"));
    }

    [Fact]
    public async Task PollOnce_HandlesDeniedAndExpiredCleanly()
    {
        var mode = "denied";
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            if (req.Path == "/api/desktop/auth/start")
            {
                await ctx.WriteJsonAsync(200, "OK", JsonSerializer.Serialize(new
                {
                    pairId = "pair-err",
                    authorizeUrl = "/desktop-auth?pairId=pair-err",
                    expiresAt = DateTimeOffset.UtcNow.AddMinutes(5).ToUnixTimeMilliseconds()
                }));
                return;
            }

            if (req.Path == "/api/desktop/auth/poll")
            {
                if (mode == "denied")
                {
                    await ctx.WriteJsonAsync(403, "Forbidden", "{\"status\":\"denied\",\"message\":\"用户拒绝授权\"}");
                }
                else
                {
                    await ctx.WriteJsonAsync(410, "Gone", "{\"status\":\"expired\",\"message\":\"已过期\"}");
                }
                return;
            }

            await ctx.WriteJsonAsync(404, "Not Found", "{}");
        });

        var store = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(store, server.BaseUrl);
        var auth = new DesktopAuthClient(http);
        var start = await auth.StartAsync("Win-PC");

        var denied = await auth.PollOnceAsync(start);
        Assert.Equal(AuthPollStatus.Denied, denied.Status);

        mode = "expired";
        var expired = await auth.PollOnceAsync(start);
        Assert.Equal(AuthPollStatus.Expired, expired.Status);
    }

    [Fact]
    public async Task PollOnce_StrictFourStateMachine_RejectsUnknownStatusAndNeverPersistsCookiesPrematurely()
    {
        var responseMode = "pending_with_cookie";
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            if (req.Path == "/api/desktop/auth/start")
            {
                await ctx.WriteJsonAsync(200, "OK", JsonSerializer.Serialize(new
                {
                    pairId = "pair-strict",
                    authorizeUrl = "/desktop-auth?pairId=pair-strict",
                    expiresAt = DateTimeOffset.UtcNow.AddMinutes(5).ToUnixTimeMilliseconds()
                }));
                return;
            }

            if (req.Path == "/api/desktop/auth/poll")
            {
                if (responseMode == "pending_with_cookie")
                {
                    await ctx.WriteJsonAsync(202, "Accepted", "{\"status\":\"pending\"}",
                        new[] { ("Set-Cookie", "oh_session=premature-cookie; Path=/; HttpOnly") });
                    return;
                }

                if (responseMode == "unknown_status")
                {
                    await ctx.WriteJsonAsync(200, "OK", "{\"status\":\"queued\"}",
                        new[] { ("Set-Cookie", "oh_session=unapproved-cookie; Path=/; HttpOnly") });
                    return;
                }

                if (responseMode == "missing_status")
                {
                    await ctx.WriteJsonAsync(200, "OK", "{\"ok\":true}",
                        new[] { ("Set-Cookie", "oh_session=missing-status-cookie; Path=/; HttpOnly") });
                    return;
                }
            }

            await ctx.WriteJsonAsync(404, "Not Found", "{}");
        });

        var store = new DpapiSessionStore(_tempDir);
        using var http = new OrangeHubHttpClient(store, server.BaseUrl);
        var auth = new DesktopAuthClient(http);
        var start = await auth.StartAsync("Win-PC");

        // 1. 202 pending even with Set-Cookie MUST NOT persist DPAPI or mark authenticated
        var pending = await auth.PollOnceAsync(start);
        Assert.Equal(AuthPollStatus.Pending, pending.Status);
        Assert.False(http.HasSessionCookies);
        Assert.False(File.Exists(store.FilePath));

        // 2. 200 OK with unknown status MUST throw and MUST NOT persist DPAPI
        responseMode = "unknown_status";
        await Assert.ThrowsAsync<InvalidOperationException>(() => auth.PollOnceAsync(start));
        Assert.False(http.HasSessionCookies);
        Assert.False(File.Exists(store.FilePath));

        // 3. 200 OK without explicit status == "approved" MUST throw and MUST NOT persist DPAPI
        responseMode = "missing_status";
        await Assert.ThrowsAsync<InvalidOperationException>(() => auth.PollOnceAsync(start));
        Assert.False(http.HasSessionCookies);
        Assert.False(File.Exists(store.FilePath));
    }

    [Fact]
    public async Task PollOnce_ReloginWithExistingSessionCookie_RejectsApprovedWithoutFreshSetCookie()
    {
        var includeFreshCookie = false;
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            if (req.Path == "/api/desktop/auth/start")
            {
                await ctx.WriteJsonAsync(200, "OK", JsonSerializer.Serialize(new
                {
                    pairId = "pair-relogin",
                    authorizeUrl = "/desktop-auth?pairId=pair-relogin",
                    expiresAt = DateTimeOffset.UtcNow.AddMinutes(5).ToUnixTimeMilliseconds()
                }));
                return;
            }

            if (req.Path == "/api/desktop/auth/poll")
            {
                var headers = includeFreshCookie
                    ? new[] { ("Set-Cookie", "oh_session=brand-new-cookie-v2; Path=/; HttpOnly") }
                    : null;
                await ctx.WriteJsonAsync(200, "OK", "{\"status\":\"approved\",\"user\":{\"displayName\":\"新账号\"}}", headers);
                return;
            }

            await ctx.WriteJsonAsync(404, "Not Found", "{}");
        });

        var store = new DpapiSessionStore(_tempDir);
        // Pre-seed an existing logged-in session with an old cookie
        store.Save(new StoredSession(
            ServerUrl: server.BaseUrl,
            Cookies: new[] { new StoredCookie("oh_session", "stale-old-cookie-v1", "127.0.0.1", "/", null, false, true) },
            UserDisplayName: "旧账号",
            SavedAtUtc: DateTimeOffset.UtcNow));

        using var http = new OrangeHubHttpClient(store, server.BaseUrl);
        Assert.True(http.HasSessionCookies);
        Assert.Equal("stale-old-cookie-v1", Assert.Single(http.GetCurrentCookiesSnapshot()).Value);

        var auth = new DesktopAuthClient(http);
        var start = await auth.StartAsync("Win-PC");

        // P1-03: approved WITHOUT fresh Set-Cookie MUST throw instead of accepting stale old cookie!
        await Assert.ThrowsAsync<InvalidOperationException>(() => auth.PollOnceAsync(start));
        Assert.Equal("stale-old-cookie-v1", Assert.Single(http.GetCurrentCookiesSnapshot()).Value);

        // Once server issues fresh Set-Cookie, re-login replaces old cookie cleanly
        includeFreshCookie = true;
        var ok = await auth.PollOnceAsync(start);
        Assert.Equal(AuthPollStatus.Approved, ok.Status);
        Assert.Equal("brand-new-cookie-v2", Assert.Single(http.GetCurrentCookiesSnapshot()).Value);
        Assert.Equal("新账号", http.UserDisplayName);
    }

    [Fact]
    public async Task AccountSwitch_WhenDpapiSaveThrows_LeavesOldInMemorySessionCompletelyUntouched()
    {
        await using var server = new MockOrangeHubServer(async (req, ctx, _) =>
        {
            if (req.Path == "/api/desktop/auth/start")
            {
                await ctx.WriteJsonAsync(200, "OK", JsonSerializer.Serialize(new
                {
                    pairId = "pair-atomic-switch",
                    authorizeUrl = "/desktop-auth?pairId=pair-atomic-switch",
                    expiresAt = DateTimeOffset.UtcNow.AddMinutes(5).ToUnixTimeMilliseconds()
                }));
                return;
            }
            if (req.Path == "/api/desktop/auth/poll")
            {
                await ctx.WriteJsonAsync(200, "OK",
                    "{\"status\":\"approved\",\"user\":{\"displayName\":\"新账号\"}}",
                    new[] { ("Set-Cookie", "oh_session=new-account-cookie; Path=/; HttpOnly") });
                return;
            }
            await ctx.WriteJsonAsync(404, "Not Found", "{}");
        });

        var oldSession = new StoredSession(
            ServerUrl: server.BaseUrl,
            Cookies: new[] { new StoredCookie("oh_session", "old-account-cookie", "127.0.0.1", "/", null, false, true) },
            UserDisplayName: "旧账号",
            SavedAtUtc: DateTimeOffset.UtcNow);

        var failingStore = new SaveThrowingSessionStore(oldSession);
        using var http = new OrangeHubHttpClient(failingStore, server.BaseUrl);
        Assert.True(http.HasSessionCookies);
        Assert.Equal("old-account-cookie", Assert.Single(http.GetCurrentCookiesSnapshot()).Value);
        Assert.Equal("旧账号", http.UserDisplayName);

        var auth = new DesktopAuthClient(http);
        var start = await auth.StartAsync("Win-PC");

        // Save throws -> active in-memory session MUST stay completely untouched!
        await Assert.ThrowsAsync<IOException>(() => auth.PollOnceAsync(start));
        Assert.True(http.HasSessionCookies);
        Assert.Equal("old-account-cookie", Assert.Single(http.GetCurrentCookiesSnapshot()).Value);
        Assert.Equal("旧账号", http.UserDisplayName);
    }

    private sealed class SaveThrowingSessionStore : ISessionStore
    {
        private readonly StoredSession _initial;
        public SaveThrowingSessionStore(StoredSession initial) => _initial = initial;
        public StoredSession? Load() => _initial;
        public SessionLoadResult LoadDetailed() => new(SessionLoadStatus.Loaded, _initial);
        public void Save(StoredSession session) => throw new IOException("模拟 DPAPI 落盘失败");
        public void Clear() { }
    }

    public void Dispose()
    {
        try { Directory.Delete(_tempDir, true); } catch { }
    }
}
