using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class WebShellNavigationPolicyTests
{
    private static readonly WebShellNavigationPolicy Policy = new(new Uri("https://hub.example.com/"));

    [Theory]
    [InlineData("https://hub.example.com/")]
    [InlineData("https://hub.example.com/family?x=1#y")]
    [InlineData("https://HUB.Example.COM/home")]
    [InlineData("https://hub.example.com:443/home")]
    [InlineData("https://hub.example.com/dropbox")]
    [InlineData("https://hub.example.com/drop/manifest.webmanifest")]
    public void SameOrigin_StaysInShell(string url) =>
        Assert.Equal(WebShellNavigationAction.AllowInShell, Policy.Evaluate(url));

    [Theory]
    [InlineData("http://hub.example.com/")]
    [InlineData("https://hub.example.com:8443/")]
    [InlineData("https://other.example.com/")]
    [InlineData("https://sub.hub.example.com/")]
    [InlineData("https://hub.example.com.evil.example/")]
    [InlineData("https://user:pw@hub.example.com/")]
    [InlineData("https://hub.example.com./home")]
    public void CrossOrigin_GoesToSystemBrowser(string url) =>
        Assert.Equal(WebShellNavigationAction.OpenInSystemBrowser, Policy.Evaluate(url));

    [Theory]
    [InlineData("javascript:alert(1)")]
    [InlineData("file:///C:/Windows/win.ini")]
    [InlineData("data:text/html,<b>x</b>")]
    [InlineData("blob:https://other.example.com/abc")]
    [InlineData("ms-settings:privacy")]
    [InlineData("not a url")]
    [InlineData("")]
    [InlineData(null)]
    public void NonHttp_IsBlocked(string? url) =>
        Assert.Equal(WebShellNavigationAction.Block, Policy.Evaluate(url));

    [Fact]
    public void AboutBlank_OnlyAllowedAsInitialPage()
    {
        Assert.Equal(WebShellNavigationAction.AllowInShell, Policy.Evaluate("about:blank", isInitialNavigation: true));
        Assert.Equal(WebShellNavigationAction.Block, Policy.Evaluate("about:blank"));
        Assert.Equal(WebShellNavigationAction.Block, Policy.EvaluateNewWindow("about:blank"));
    }

    [Theory]
    [InlineData("about:blank", false, WebShellNavigationAction.AllowInShell)]
    [InlineData("about:srcdoc", false, WebShellNavigationAction.AllowInShell)]
    [InlineData("https://hub.example.com/a/site/", false, WebShellNavigationAction.AllowInShell)]
    [InlineData("https://ads.example.org/frame", false, WebShellNavigationAction.Block)]
    [InlineData("https://example.org/link", true, WebShellNavigationAction.OpenInSystemBrowser)]
    [InlineData("javascript:alert(1)", true, WebShellNavigationAction.Block)]
    [InlineData("file:///C:/x", true, WebShellNavigationAction.Block)]
    public void Frames_StayOrBlock_AndOnlyUserClicksLeave(string url, bool userInitiated, WebShellNavigationAction expected) =>
        Assert.Equal(expected, Policy.EvaluateFrame(url, userInitiated));

    [Theory]
    [InlineData("https://hub.example.com/drop")]
    [InlineData("https://hub.example.com/drop/")]
    [InlineData("https://hub.example.com/DROP?x=1")]
    [InlineData("https://hub.example.com/drop#send")]
    public void DropPage_OpensTheNativeSendWindow(string url)
    {
        Assert.Equal(WebShellNavigationAction.OpenNativeDrop, Policy.Evaluate(url));
        Assert.Equal(WebShellNavigationAction.OpenNativeDrop, Policy.EvaluateNewWindow(url));
        Assert.Equal(WebShellNavigationAction.Block, Policy.EvaluateFrame(url, isUserInitiated: true));
    }

    [Fact]
    public void OtherServersDropPage_IsJustCrossOrigin() =>
        Assert.Equal(WebShellNavigationAction.OpenInSystemBrowser, Policy.Evaluate("https://other.example.com/drop"));

    [Theory]
    [InlineData("https://hub.example.com:8443/api/x", true)]
    [InlineData("http://hub.example.com/api/x", true)]
    [InlineData("https://hub.example.com/api/x", false)]
    [InlineData("https://other.example.com:8443/", false)]
    [InlineData("https://hub.example.com.:443/", false)]
    public void SameHostOtherOrigin_IsDetected(string url, bool expected) =>
        Assert.Equal(expected, Policy.IsSameHostOtherOrigin(url));

    [Fact]
    public void NewWindow_UsesSamePolicy()
    {
        Assert.Equal(WebShellNavigationAction.AllowInShell, Policy.EvaluateNewWindow("https://hub.example.com/x"));
        Assert.Equal(WebShellNavigationAction.OpenInSystemBrowser, Policy.EvaluateNewWindow("https://example.org/"));
        Assert.Equal(WebShellNavigationAction.Block, Policy.EvaluateNewWindow("javascript:void(0)"));
    }

    [Fact]
    public void DefaultPort_IsNormalized_ForHttpServer()
    {
        var p = new WebShellNavigationPolicy(new Uri("http://mikanhub.local:80/"));
        Assert.Equal(WebShellNavigationAction.AllowInShell, p.Evaluate("http://mikanhub.local/a"));
        Assert.Equal(WebShellNavigationAction.OpenInSystemBrowser, p.Evaluate("https://mikanhub.local/a"));
    }

    [Fact]
    public void IdnHost_ComparedInPunycode()
    {
        var p = new WebShellNavigationPolicy(new Uri("https://xn--bcher-kva.example/"));
        Assert.Equal(WebShellNavigationAction.AllowInShell, p.Evaluate("https://bücher.example/"));
    }

    [Fact]
    public void NonHttpServer_IsRejected() =>
        Assert.Throws<ArgumentException>(() => new WebShellNavigationPolicy(new Uri("file:///C:/x")));
}
