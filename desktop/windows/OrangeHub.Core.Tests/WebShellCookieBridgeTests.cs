using OrangeHub.Core.Security;
using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class WebShellCookieBridgeTests
{
    private const string Sid = "access_token";
    private static readonly DateTimeOffset Now = new(2027, 1, 1, 0, 0, 0, TimeSpan.Zero);
    private static readonly WebShellCookieBridge Https = new(new Uri("https://hub.mikanhub.local/"));

    private static StoredCookie C(string name, string value = "v", string domain = "hub.mikanhub.local",
        string path = "/", DateTimeOffset? exp = null, bool secure = false) =>
        new(name, value, domain, path, exp, secure, true);

    private static WebShellCookieDescriptor W(StoredCookie c) =>
        new(c.Name, c.Value, c.Domain, c.Path, c.ExpiresUtc, c.Secure, c.HttpOnly, WebShellCookieSameSite.Lax);

    [Fact]
    public void SameOriginSessionCookie_IsMappedWithLaxDefault()
    {
        var result = Https.ToWebViewCookies(new[] { C(Sid, exp: Now.AddDays(1), secure: true) }, Now);
        var d = Assert.Single(result);
        Assert.Equal(Sid, d.Name);
        Assert.Equal("hub.mikanhub.local", d.Domain);
        Assert.Equal(WebShellCookieSameSite.Lax, d.SameSite);
        Assert.True(d.Secure);
        Assert.True(d.HttpOnly);
    }

    [Theory]
    [InlineData("tracker.example.com")]
    [InlineData(".example.com")]
    [InlineData("other.mikanhub.local")]
    [InlineData("sub.hub.mikanhub.local")]
    [InlineData(".mikanhub.local")]
    [InlineData(".hub.mikanhub.local")]
    [InlineData("hub.mikanhub.local.")]
    public void OnlyHostOnlyCookiesOfTheServerHost_AreInjected(string domain)
    {
        Assert.Empty(Https.ToWebViewCookies(new[] { C(Sid, domain: domain) }, Now));
    }

    [Theory]
    [InlineData("sid")]
    [InlineData("family_ui")]
    [InlineData("family_auth_flow")]
    public void AuxiliaryCookies_NeverCrossTheBridge(string name)
    {
        Assert.Empty(Https.ToWebViewCookies(new[] { C(name) }, Now));
    }

    [Fact]
    public void RefreshToken_IsASessionCookie()
    {
        Assert.Single(Https.ToWebViewCookies(new[] { C("refresh_token", path: "/") }, Now));
    }

    [Fact]
    public void SecureCookieOnHttpBase_IsDropped()
    {
        var http = new WebShellCookieBridge(new Uri("http://hub.mikanhub.local:8080/"));
        Assert.Empty(http.ToWebViewCookies(new[] { C(Sid, secure: true) }, Now));
        Assert.Single(http.ToWebViewCookies(new[] { C(Sid) }, Now));
    }

    [Fact]
    public void TrailingDotServer_OnlyAcceptsItsOwnHostSpelling()
    {
        var dotted = new WebShellCookieBridge(new Uri("https://hub.mikanhub.local./"));
        Assert.Empty(dotted.ToWebViewCookies(new[] { C(Sid) }, Now));
        Assert.Single(dotted.ToWebViewCookies(new[] { C(Sid, domain: "hub.mikanhub.local.") }, Now));
    }

    [Fact]
    public void ExpiredCookie_IsDropped()
    {
        Assert.Empty(Https.ToWebViewCookies(new[] { C(Sid, exp: Now.AddSeconds(-1)) }, Now));
    }

    [Fact]
    public void PathOutsideBaseScope_IsDropped()
    {
        var scoped = new WebShellCookieBridge(new Uri("https://hub.mikanhub.local/app/"));
        Assert.Empty(scoped.ToWebViewCookies(new[] { C(Sid, path: "/other") }, Now));
        Assert.Single(scoped.ToWebViewCookies(new[] { C(Sid, path: "/") }, Now));
        Assert.Single(scoped.ToWebViewCookies(new[] { C(Sid, path: "/app/api") }, Now));
    }

    // ---- per-cookie plan (review W07, R2-04) ----

    private static Dictionary<WebShellCookieKey, WebShellCookieSides> Agreed(params StoredCookie[] cookies) =>
        Https.InitialSnapshot(cookies);

    private static WebShellSyncPlan Plan(StoredCookie[] tray, StoredCookie[] web, Dictionary<WebShellCookieKey, WebShellCookieSides> snapshot) =>
        Https.Plan(tray, web.Select(W).ToArray(), snapshot, Now);

    private static string? Resolved(WebShellSyncPlan plan, string name = Sid) =>
        plan.Resolved.Single(r => r.Key.Name == name).Value?.Value;

    [Fact]
    public void Unchanged_PlansNothing()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var plan = Plan(new[] { a }, new[] { a }, Agreed(a));
        Assert.False(plan.PersistToTray);
        Assert.Empty(plan.WebUpdates);
        Assert.Empty(plan.Conflicts);
        Assert.False(plan.WebSignedOut);
    }

    [Fact]
    public void PageRenewal_IsPersisted_InTrayDomainForm_WithoutThirdPartyCookies()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var renewed = a with { Domain = ".hub.mikanhub.local", Value = "C", ExpiresUtc = Now.AddDays(30) };
        var plan = Plan(new[] { a }, new[] { renewed, C("ad", domain: "tracker.example.com") }, Agreed(a));
        Assert.True(plan.PersistToTray);
        var persisted = Assert.Single(plan.TrayCookies);
        Assert.Equal("C", persisted.Value);
        Assert.Equal("hub.mikanhub.local", persisted.Domain);
        Assert.Equal(Now.AddDays(30), persisted.ExpiresUtc);
        Assert.Empty(plan.WebUpdates);
    }

    [Fact]
    public void TrayRotation_IsPushedToThePage_NotRolledBack()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var plan = Plan(new[] { a with { Value = "B" } }, new[] { a }, Agreed(a));
        Assert.False(plan.PersistToTray);
        Assert.Equal("B", Assert.Single(plan.WebUpdates).Value!.Value);
        Assert.Equal("B", Resolved(plan));
    }

    [Fact]
    public void ExpiryOnlyRotationByTray_IsPushed()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var plan = Plan(new[] { a with { ExpiresUtc = Now.AddDays(30) } }, new[] { a }, Agreed(a));
        Assert.Single(plan.WebUpdates);
        Assert.False(plan.PersistToTray);
    }

    [Fact]
    public void BothSidesChangedTheSameCookie_IsAConflictForThatCookie_TrayWins()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var plan = Plan(new[] { a with { Value = "B" } }, new[] { a with { Value = "C" } }, Agreed(a));
        Assert.Equal(Sid, Assert.Single(plan.Conflicts).Name);
        Assert.False(plan.PersistToTray);
        var update = Assert.Single(plan.WebUpdates);
        Assert.Equal("B", update.Value!.Value);
        Assert.Equal("C", update.Current!.Value);
    }

    [Fact]
    public void BothSidesChangedToTheSameValue_IsNotAConflict()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var b = a with { Value = "B" };
        var plan = Plan(new[] { b }, new[] { b }, Agreed(a));
        Assert.Empty(plan.Conflicts);
        Assert.Empty(plan.WebUpdates);
        Assert.False(plan.PersistToTray);
    }

    [Fact]
    public void MixedConflictAndPageRenewal_AreResolvedPerCookie()
    {
        // R2-04: tray access A->B; page access A->C and refresh R->S.
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var r = C("refresh_token", "R", exp: Now.AddDays(1));
        var plan = Plan(
            new[] { a with { Value = "B" }, r },
            new[] { a with { Value = "C" }, r with { Value = "S" } },
            Agreed(a, r));

        Assert.Equal(Sid, Assert.Single(plan.Conflicts).Name);
        Assert.Equal("B", Resolved(plan));
        Assert.Equal("S", Resolved(plan, "refresh_token"));
        Assert.True(plan.PersistToTray);
        Assert.Equal(new[] { "B", "S" }, plan.TrayCookies.Select(c => c.Value).OrderBy(v => v));
        Assert.Equal("B", Assert.Single(plan.WebUpdates).Value!.Value);
    }

    [Fact]
    public void NeitherSideChangedButTheyDiffer_TheTrayIsPushedAgain()
    {
        // A push that failed earlier: the snapshot records what each side actually holds.
        var b = C(Sid, "B", exp: Now.AddDays(1));
        var c = b with { Value = "C" };
        var snapshot = new Dictionary<WebShellCookieKey, WebShellCookieSides> { [new(Sid, "/")] = new(b, c) };
        var plan = Plan(new[] { b }, new[] { c }, snapshot);
        Assert.Empty(plan.Conflicts);
        Assert.False(plan.PersistToTray);
        Assert.Equal("B", Assert.Single(plan.WebUpdates).Value!.Value);
    }

    [Fact]
    public void AllSessionCookiesGoneFromThePage_IsASignOut()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        Assert.True(Plan(new[] { a }, Array.Empty<StoredCookie>(), Agreed(a)).WebSignedOut);
    }

    [Fact]
    public void ExpiredOrOtherHostSessionCookieInThePage_CountsAsGone()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        Assert.True(Plan(new[] { a }, new[] { C(Sid, exp: Now.AddSeconds(-5)) }, Agreed(a)).WebSignedOut);
        Assert.True(Plan(new[] { a }, new[] { C(Sid, domain: "evil.example.com") }, Agreed(a)).WebSignedOut);
        Assert.True(Plan(new[] { a }, new[] { C(Sid, domain: ".mikanhub.local") }, Agreed(a)).WebSignedOut);
    }

    [Fact]
    public void OnePageCookieDeleted_IsPersistedAsARemoval()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var r = C("refresh_token", "R", exp: Now.AddDays(1));
        var plan = Plan(new[] { a, r }, new[] { a }, Agreed(a, r));
        Assert.False(plan.WebSignedOut);
        Assert.True(plan.PersistToTray);
        Assert.Equal(Sid, Assert.Single(plan.TrayCookies).Name);
    }

    [Fact]
    public void CookieNewInTray_IsPushed_NotTakenAsSignOut()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var r = C("refresh_token", "R", exp: Now.AddDays(1));
        var plan = Plan(new[] { a, r }, new[] { a }, Agreed(a));
        Assert.False(plan.WebSignedOut);
        Assert.False(plan.PersistToTray);
        Assert.Equal("refresh_token", Assert.Single(plan.WebUpdates).Key.Name);
    }

    [Fact]
    public void InjectedHostOnlyCookie_ReadBackAsDotDomain_OrWithSubSecondDrift_IsUnchanged()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var plan = Plan(new[] { a }, new[] { a with { Domain = ".hub.mikanhub.local", ExpiresUtc = Now.AddDays(1).AddMilliseconds(400) } }, Agreed(a));
        Assert.False(plan.PersistToTray);
        Assert.Empty(plan.WebUpdates);
    }

    [Fact]
    public void AuxiliaryAndThirdPartyWebCookies_NeverTakePart()
    {
        var a = C(Sid, "A", exp: Now.AddDays(1));
        var plan = Plan(new[] { a }, new[] { a, C("family_ui", "2"), C("ad", domain: "tracker.example.com") }, Agreed(a));
        Assert.False(plan.PersistToTray);
        Assert.Empty(plan.WebUpdates);
        Assert.Single(plan.Resolved);
    }

    [Fact]
    public void CookiesOutsideOrigin_AreSelectedForDeletion()
    {
        var own = W(C(Sid, exp: Now.AddDays(1)));
        var parent = W(C("pref", domain: ".mikanhub.local"));
        var tracker = W(C("ad", domain: ".tracker.example.com"));
        var other = W(C("x", domain: "other.mikanhub.local"));
        var expired = W(C("old", exp: Now.AddMinutes(-1)));
        var selected = Https.SelectCookiesOutsideOrigin(new[] { own, parent, tracker, other, expired }, Now);
        Assert.Equal(new[] { "ad", "x", "old" }, selected.Select(c => c.Name).ToArray());
    }

    [Fact]
    public void NonHttpBase_IsRejected()
    {
        Assert.Throws<ArgumentException>(() => new WebShellCookieBridge(new Uri("file:///c:/x")));
    }
}
