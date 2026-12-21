using System.Text;
using OrangeHub.Core.Config;
using OrangeHub.Core.Http;
using OrangeHub.Core.Security;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class DpapiSessionStoreTests : IDisposable
{
    private readonly string _tempDir;

    public DpapiSessionStoreTests()
    {
        _tempDir = Path.Combine(Path.GetTempPath(), "OrangeHubTests-Dpapi-" + Path.GetRandomFileName());
        Directory.CreateDirectory(_tempDir);
    }

    [Fact]
    public void DpapiRoundTrip_EncryptsOnDiskAndRestoresExactCookies()
    {
        var store = new DpapiSessionStore(_tempDir);
        var missing = store.LoadDetailed();
        Assert.Equal(SessionLoadStatus.NotFound, missing.Status);
        Assert.Null(missing.Session);

        var original = new StoredSession(
            ServerUrl: "https://orangehub.example.com",
            Cookies: new[]
            {
                new StoredCookie(
                    Name: "oh_session",
                    Value: "opaque-session-cookie-value-98765",
                    Domain: "orangehub.example.com",
                    Path: "/",
                    ExpiresUtc: DateTimeOffset.UtcNow.AddDays(7),
                    Secure: true,
                    HttpOnly: true)
            },
            UserDisplayName: "家庭成员A",
            SavedAtUtc: DateTimeOffset.UtcNow);

        store.Save(original);
        Assert.True(File.Exists(store.FilePath));

        var rawBytes = File.ReadAllBytes(store.FilePath);
        Assert.DoesNotContain("opaque-session-cookie-value-98765", Encoding.UTF8.GetString(rawBytes));

        var loadedRes = store.LoadDetailed();
        Assert.Equal(SessionLoadStatus.Loaded, loadedRes.Status);
        var loaded = loadedRes.Session;
        Assert.NotNull(loaded);
        Assert.Equal(original.ServerUrl, loaded!.ServerUrl);
        Assert.Equal(original.UserDisplayName, loaded.UserDisplayName);
        var cookie = Assert.Single(loaded.Cookies);
        Assert.Equal("oh_session", cookie.Name);
        Assert.Equal("opaque-session-cookie-value-98765", cookie.Value);
        Assert.True(cookie.HttpOnly);
        Assert.True(cookie.Secure);

        store.Clear();
        Assert.False(File.Exists(store.FilePath));
        Assert.Equal(SessionLoadStatus.NotFound, store.LoadDetailed().Status);
    }

    [Fact]
    public void DpapiLoadDetailed_CorruptedCiphertext_ReportsCorruptedStatusAndError()
    {
        var store = new DpapiSessionStore(_tempDir);
        File.WriteAllBytes(store.FilePath, new byte[] { 1, 2, 3, 4, 5, 6, 7, 8, 9 });

        var res = store.LoadDetailed();
        Assert.Equal(SessionLoadStatus.CorruptedOrUnreadable, res.Status);
        Assert.Null(res.Session);
        Assert.False(string.IsNullOrWhiteSpace(res.ErrorMessage));

        // HttpClient surfaces structured corruption state instead of pretending never logged in
        using var http = new OrangeHubHttpClient(store, "https://orangehub.example.com");
        Assert.False(http.HasSessionCookies);
        Assert.Equal(SessionLoadStatus.CorruptedOrUnreadable, http.LastSessionLoadStatus);
        Assert.False(string.IsNullOrWhiteSpace(http.LastSessionLoadError));
    }

    [Fact]
    public void DpapiClear_WhenFileIsLocked_ThrowsInsteadOfSilentlySwallowing()
    {
        var store = new DpapiSessionStore(_tempDir);
        File.WriteAllBytes(store.FilePath, new byte[] { 10, 20, 30 });

        using var lockStream = new FileStream(store.FilePath, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
        Assert.Throws<IOException>(() => store.Clear());
    }

    [Fact]
    public void JsonConfigStore_CorruptedConfig_ReportsCorruptedAndCreatesBackup()
    {
        var cfgStore = new JsonConfigStore(_tempDir);
        File.WriteAllText(cfgStore.ConfigPath, "{ not-valid-json");

        var result = cfgStore.LoadDetailed();
        Assert.Equal(ConfigLoadStatus.Corrupted, result.Status);
        Assert.False(string.IsNullOrWhiteSpace(result.WarningMessage));
        Assert.True(File.Exists(cfgStore.ConfigPath + ".corrupt"));
    }

    public void Dispose()
    {
        try { Directory.Delete(_tempDir, true); } catch { }
    }
}
