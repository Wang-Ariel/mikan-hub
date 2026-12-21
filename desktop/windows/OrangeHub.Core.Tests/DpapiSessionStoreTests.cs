using System.Text;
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

        var loaded = store.Load();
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
        Assert.Null(store.Load());
    }

    [Fact]
    public void DpapiLoad_CorruptedOrTamperedCiphertext_ReturnsNullSafely()
    {
        var store = new DpapiSessionStore(_tempDir);
        File.WriteAllBytes(store.FilePath, new byte[] { 1, 2, 3, 4, 5, 6, 7, 8, 9 });
        Assert.Null(store.Load());
    }

    public void Dispose()
    {
        try { Directory.Delete(_tempDir, true); } catch { }
    }
}
