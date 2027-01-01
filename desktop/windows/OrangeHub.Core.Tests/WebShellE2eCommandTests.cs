using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class WebShellE2eCommandTests
{
    [Fact]
    public void ValidCommands_Parse()
    {
        Assert.True(WebShellE2eCommand.TryParse(new[] { "tray-click", "打开 Mikan Hub" }, out var click));
        Assert.Equal(new WebShellE2eCommand(WebShellE2eAction.TrayClick, null, "打开 Mikan Hub"), click);

        Assert.True(WebShellE2eCommand.TryParse(new[] { "state", "after-close.json" }, out var state));
        Assert.Equal(WebShellE2eAction.State, state!.Action);
        Assert.Equal("after-close.json", state.OutputName);

        Assert.True(WebShellE2eCommand.TryParse(new[] { "eval", "tabs.json", "document.title" }, out var eval));
        Assert.Equal("document.title", eval!.Argument);

        Assert.True(WebShellE2eCommand.TryParse(new[] { "tray-doubleclick" }, out _));
        Assert.True(WebShellE2eCommand.TryParse(new[] { "tray-menu-show" }, out _));
        Assert.True(WebShellE2eCommand.TryParse(new[] { "tray-menu-hide" }, out _));
        Assert.True(WebShellE2eCommand.TryParse(new[] { "capture-web", "page.png" }, out var capture));
        Assert.Equal(WebShellE2eAction.CaptureWeb, capture!.Action);
    }

    [Theory]
    [InlineData("state", "..\\..\\evil.json")]
    [InlineData("state", "C:\\x.json")]
    [InlineData("state", "a/b.json")]
    [InlineData("state", "..")]
    [InlineData("state", "")]
    [InlineData("eval", "x.json")]
    [InlineData("tray-click", "")]
    [InlineData("capture-web", "page.json")]
    [InlineData("capture-web", "..\\page.png")]
    [InlineData("unknown", "x")]
    public void InvalidCommands_AreRejected(string action, string arg)
    {
        Assert.False(WebShellE2eCommand.TryParse(new[] { action, arg }, out var command));
        Assert.Null(command);
    }

    [Fact]
    public void EmptyArgs_AreRejected() => Assert.False(WebShellE2eCommand.TryParse(Array.Empty<string>(), out _));
}
