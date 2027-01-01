using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class WebShellTestSwitchesTests
{
    private static Func<string, string?> Env(params (string Name, string Value)[] vars) =>
        name => vars.FirstOrDefault(v => v.Name == name).Value;

    [Fact]
    public void NothingSet_IsAllOff()
    {
        var s = WebShellTestSwitches.Parse(Env(), isIsolatedDataDirectory: true);
        Assert.False(s.AnyEnabled);
        Assert.Empty(s.Warnings);
    }

    [Fact]
    public void ExternalBrowserLog_IsHonoured_InIsolatedDataDirectory()
    {
        var s = WebShellTestSwitches.Parse(Env((WebShellTestSwitches.ExternalBrowserVariable, " LOG ")), isIsolatedDataDirectory: true);
        Assert.True(s.ExternalBrowserLogOnly);
        Assert.Empty(s.Warnings);
    }

    [Fact]
    public void Switches_AreIgnored_WithoutIsolatedDataDirectory()
    {
        var s = WebShellTestSwitches.Parse(Env((WebShellTestSwitches.ExternalBrowserVariable, "log")), isIsolatedDataDirectory: false);
        Assert.False(s.AnyEnabled);
        Assert.Single(s.Warnings);
    }

    [Fact]
    public void UnknownValue_IsIgnored_WithWarning()
    {
        var s = WebShellTestSwitches.Parse(Env((WebShellTestSwitches.ExternalBrowserVariable, "on")), isIsolatedDataDirectory: true);
        Assert.False(s.ExternalBrowserLogOnly);
        Assert.Single(s.Warnings);
    }
}
