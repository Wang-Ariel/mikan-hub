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
        Assert.True(WebShellE2eCommand.TryParse(new[] { "click", "120", "48.5" }, out var click2));
        Assert.Equal("120,48.5", click2!.Argument);
        Assert.True(WebShellE2eCommand.TryParse(new[] { "capture-web", "page.png" }, out var capture));
        Assert.Equal(WebShellE2eAction.CaptureWeb, capture!.Action);
        Assert.True(WebShellE2eCommand.TryParse(new[] { "login-click" }, out var login));
        Assert.Equal(new WebShellE2eCommand(WebShellE2eAction.LoginClick, null, null), login);
        Assert.True(WebShellE2eCommand.TryParse(new[] { "picker-click", "客厅 PC" }, out var picker));
        Assert.Equal(new WebShellE2eCommand(WebShellE2eAction.PickerClick, null, "客厅 PC"), picker);
    }

    [Fact]
    public void BadLoginAndPickerClicks_AreRejected()
    {
        Assert.False(WebShellE2eCommand.TryParse(new[] { "login-click", "x" }, out _));
        Assert.False(WebShellE2eCommand.TryParse(new[] { "picker-click" }, out _));
        Assert.False(WebShellE2eCommand.TryParse(new[] { "picker-click", " " }, out _));
        Assert.False(WebShellE2eCommand.TryParse(new[] { "picker-click", new string('x', 101) }, out _));
        Assert.False(WebShellE2eCommand.TryParse(new[] { "picker-click", "a", "b" }, out _));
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
    [InlineData("tray-click", "注册「发送到 → 小橘传书」快捷方式")]
    [InlineData("tray-click", "注册文件右键菜单「通过小橘传书发送」")]
    [InlineData("tray-click", "登录 / 切换服务器…")]
    [InlineData("tray-click", "anything")]
    public void InvalidCommands_AreRejected(string action, string arg)
    {
        Assert.False(WebShellE2eCommand.TryParse(new[] { action, arg }, out var command));
        Assert.Null(command);
    }

    [Theory]
    [InlineData("-1", "5")]
    [InlineData("x", "5")]
    [InlineData("1e9", "5")]
    public void BadClickCoordinates_AreRejected(string x, string y) =>
        Assert.False(WebShellE2eCommand.TryParse(new[] { "click", x, y }, out _));

    [Fact]
    public void EmptyArgs_AreRejected() => Assert.False(WebShellE2eCommand.TryParse(Array.Empty<string>(), out _));
}
