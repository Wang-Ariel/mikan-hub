using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class WebShellPermissionPolicyTests
{
    private static readonly WebShellNavigationPolicy Nav = new(new Uri("https://hub.example.com/"));

    [Fact]
    public void SameOriginMultipleDownloads_AreAllowed() =>
        Assert.Equal(WebShellPermissionDecision.Allow,
            WebShellPermissionPolicy.Decide(Nav, "MultipleAutomaticDownloads", "https://hub.example.com/?tab=photos"));

    [Theory]
    [InlineData("Notifications")]
    [InlineData("Camera")]
    [InlineData("Microphone")]
    [InlineData("Geolocation")]
    public void OtherSameOriginPermissions_KeepTheWebView2Prompt(string kind) =>
        Assert.Equal(WebShellPermissionDecision.Default, WebShellPermissionPolicy.Decide(Nav, kind, "https://hub.example.com/family"));

    [Theory]
    [InlineData("https://evil.example/")]
    [InlineData("http://hub.example.com/")]
    [InlineData("about:blank")]
    [InlineData(null)]
    public void OtherOrigins_AreDenied(string? uri) =>
        Assert.Equal(WebShellPermissionDecision.Deny, WebShellPermissionPolicy.Decide(Nav, "MultipleAutomaticDownloads", uri));
}
