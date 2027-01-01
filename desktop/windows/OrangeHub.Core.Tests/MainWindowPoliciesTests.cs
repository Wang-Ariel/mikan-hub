using OrangeHub.Core.Shell;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class MainWindowPoliciesTests
{
    [Fact]
    public void UserClose_HidesToTray()
    {
        Assert.Equal(MainWindowCloseAction.HideToTray, MainWindowClosePolicy.Decide(MainWindowCloseTrigger.UserClosing, exitRequested: false));
    }

    [Fact]
    public void TrayExit_ReallyCloses()
    {
        Assert.Equal(MainWindowCloseAction.Close, MainWindowClosePolicy.Decide(MainWindowCloseTrigger.UserClosing, exitRequested: true));
    }

    [Theory]
    [InlineData(MainWindowCloseTrigger.ApplicationExit)]
    [InlineData(MainWindowCloseTrigger.WindowsShutDown)]
    [InlineData(MainWindowCloseTrigger.TaskManagerClosing)]
    [InlineData(MainWindowCloseTrigger.Other)]
    public void SystemCloses_AreNeverBlocked(MainWindowCloseTrigger trigger)
    {
        Assert.Equal(MainWindowCloseAction.Close, MainWindowClosePolicy.Decide(trigger, exitRequested: false));
    }

    [Theory]
    [InlineData(WebShellThemePreference.System, 0, WebShellTheme.Dark)]
    [InlineData(WebShellThemePreference.System, 1, WebShellTheme.Light)]
    [InlineData(WebShellThemePreference.System, null, WebShellTheme.Light)]
    [InlineData(WebShellThemePreference.Dark, 1, WebShellTheme.Dark)]
    [InlineData(WebShellThemePreference.Light, 0, WebShellTheme.Light)]
    public void Theme_FollowsSystemUnlessForced(WebShellThemePreference preference, int? appsUseLightTheme, WebShellTheme expected)
    {
        Assert.Equal(expected, WebShellThemePolicy.Resolve(preference, appsUseLightTheme));
    }
}
