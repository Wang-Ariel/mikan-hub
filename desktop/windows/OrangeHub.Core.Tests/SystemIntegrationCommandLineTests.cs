using OrangeHub.Core.Config;
using Xunit;

namespace OrangeHub.Core.Tests;

public sealed class SystemIntegrationCommandLineTests
{
    private static readonly DesktopDataLocation Default = new(@"C:\Data\MikanHub", IsIsolated: false);
    private static readonly DesktopDataLocation Isolated = new(@"D:\e2e\data", IsIsolated: true);

    private sealed class CountingActions : ISystemIntegrationActions
    {
        public int Registers { get; private set; }
        public int Unregisters { get; private set; }
        public Exception? Error { get; set; }

        public void RegisterSendTo()
        {
            if (Error is { } e) throw e;
            Registers++;
        }

        public void UnregisterSendTo()
        {
            if (Error is { } e) throw e;
            Unregisters++;
        }
    }

    [Theory]
    [InlineData("--register-sendto")]
    [InlineData("--UNREGISTER-SENDTO")]
    public void IsolatedDataDirectory_RefusesBothCommands_WithoutAnyWrite(string command)
    {
        var actions = new CountingActions();
        var result = SystemIntegrationCommandLine.Run(new[] { command }, Isolated, actions);
        Assert.Equal(SystemIntegrationCommandStatus.Refused, result.Status);
        Assert.Equal(2, result.ExitCode);
        Assert.Contains(DesktopDataLocation.OverrideVariable, result.Message);
        Assert.Equal((0, 0), (actions.Registers, actions.Unregisters));
    }

    [Fact]
    public void DefaultDataDirectory_RunsTheCommand()
    {
        var actions = new CountingActions();
        Assert.Equal(SystemIntegrationCommandStatus.Done, SystemIntegrationCommandLine.Run(new[] { "--register-sendto" }, Default, actions).Status);
        Assert.Equal(SystemIntegrationCommandStatus.Done, SystemIntegrationCommandLine.Run(new[] { "--unregister-sendto" }, Default, actions).Status);
        Assert.Equal((1, 1), (actions.Registers, actions.Unregisters));
    }

    [Theory]
    [InlineData("--send", "--register-sendto")]
    [InlineData("--register-sendto", "--unregister-sendto")]
    [InlineData("--open", "/", "--unregister-sendto")]
    [InlineData("--e2e", "state", "--register-sendto")]
    public void CommandAmongOtherArguments_IsRefused_WithoutAnyWrite(params string[] args)
    {
        var actions = new CountingActions();
        var result = SystemIntegrationCommandLine.Run(args, Default, actions);
        Assert.Equal(SystemIntegrationCommandStatus.Refused, result.Status);
        Assert.Equal((0, 0), (actions.Registers, actions.Unregisters));
    }

    [Theory]
    [InlineData]
    [InlineData("--open", "/photos")]
    [InlineData("--send", @"C:\docs\a.txt")]
    [InlineData("--register-sendtox")]
    public void OtherCommandLines_AreNotSystemIntegration(params string[] args)
    {
        var actions = new CountingActions();
        Assert.Equal(SystemIntegrationCommandStatus.NotACommand, SystemIntegrationCommandLine.Run(args, Default, actions).Status);
        Assert.Equal((0, 0), (actions.Registers, actions.Unregisters));
    }

    [Fact]
    public void Failure_IsReported_NotSwallowed()
    {
        var actions = new CountingActions { Error = new UnauthorizedAccessException("denied") };
        var result = SystemIntegrationCommandLine.Run(new[] { "--register-sendto" }, Default, actions);
        Assert.Equal(SystemIntegrationCommandStatus.Failed, result.Status);
        Assert.Equal(1, result.ExitCode);
        Assert.Contains("denied", result.Message);
    }
}
