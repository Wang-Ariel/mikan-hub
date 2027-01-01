using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class WebShellDeviceIdentityTests
{
    private const string DeviceId = "0123456789abcdef0123456789abcdef";

    [Fact]
    public void Script_SeedsDropDeviceId_OnServerOriginOnly()
    {
        var script = WebShellDeviceIdentity.BuildDocumentScript(new Uri("https://hub.example.com/"), DeviceId);
        Assert.NotNull(script);
        Assert.Contains("location.origin!==\"https://hub.example.com\"", script);
        Assert.Contains("\"orangeDrop.deviceId\"", script);
        Assert.Contains($"\"{DeviceId}\"", script);
    }

    [Theory]
    [InlineData("https://hub.example.com/", "https://hub.example.com")]
    [InlineData("https://HUB.Example.com:443/x", "https://hub.example.com")]
    [InlineData("http://127.0.0.1:8080/", "http://127.0.0.1:8080")]
    [InlineData("http://mikanhub.local/", "http://mikanhub.local")]
    public void Origin_MatchesLocationOrigin(string server, string expected) =>
        Assert.Equal(expected, WebShellDeviceIdentity.WebOrigin(new Uri(server)));

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("short")]
    [InlineData("0123456789abcdef\";alert(1);//")]
    [InlineData("0123456789abcdef 0123")]
    public void InvalidDeviceId_GivesNoScript(string? deviceId) =>
        Assert.Null(WebShellDeviceIdentity.BuildDocumentScript(new Uri("https://hub.example.com/"), deviceId));
}
