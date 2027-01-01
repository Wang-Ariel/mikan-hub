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

    [Theory]
    [InlineData("dark", WebShellThemePreference.Dark)]
    [InlineData("Light", WebShellThemePreference.Light)]
    public void Theme_CanBeForced(string value, WebShellThemePreference expected)
    {
        var s = WebShellTestSwitches.Parse(Env((WebShellTestSwitches.ThemeVariable, value)), isIsolatedDataDirectory: true);
        Assert.Equal(expected, s.Theme);
        Assert.True(s.AnyEnabled);
    }

    [Fact]
    public void Theme_IsIgnored_WithoutIsolatedDataDirectory()
    {
        var s = WebShellTestSwitches.Parse(Env((WebShellTestSwitches.ThemeVariable, "dark")), isIsolatedDataDirectory: false);
        Assert.Equal(WebShellThemePreference.System, s.Theme);
        Assert.Single(s.Warnings);
    }

    [Fact]
    public void RuntimeUnavailableSimulation_NeedsValueOneAndIsolation()
    {
        var on = WebShellTestSwitches.Parse(Env((WebShellTestSwitches.SimulateRuntimeUnavailableVariable, "1")), isIsolatedDataDirectory: true);
        Assert.True(on.SimulateRuntimeUnavailable);

        var wrong = WebShellTestSwitches.Parse(Env((WebShellTestSwitches.SimulateRuntimeUnavailableVariable, "yes")), isIsolatedDataDirectory: true);
        Assert.False(wrong.SimulateRuntimeUnavailable);
        Assert.Single(wrong.Warnings);

        var notIsolated = WebShellTestSwitches.Parse(Env((WebShellTestSwitches.SimulateRuntimeUnavailableVariable, "1")), isIsolatedDataDirectory: false);
        Assert.False(notIsolated.SimulateRuntimeUnavailable);
    }

    [Fact]
    public void E2eHooks_NeedValueOneAndIsolation()
    {
        Assert.True(WebShellTestSwitches.Parse(Env((WebShellE2eCommand.HooksVariable, "1")), isIsolatedDataDirectory: true).E2eHooks);
        Assert.False(WebShellTestSwitches.Parse(Env((WebShellE2eCommand.HooksVariable, "true")), isIsolatedDataDirectory: true).E2eHooks);
        Assert.False(WebShellTestSwitches.Parse(Env((WebShellE2eCommand.HooksVariable, "1")), isIsolatedDataDirectory: false).E2eHooks);
    }

    [Fact]
    public void UnknownValue_IsIgnored_WithWarning()
    {
        var s = WebShellTestSwitches.Parse(Env((WebShellTestSwitches.ExternalBrowserVariable, "on")), isIsolatedDataDirectory: true);
        Assert.False(s.ExternalBrowserLogOnly);
        Assert.Single(s.Warnings);
    }
}
