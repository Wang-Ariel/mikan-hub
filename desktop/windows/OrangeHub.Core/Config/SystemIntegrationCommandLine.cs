namespace OrangeHub.Core.Config;

/// <summary>The Windows user-level integration changes a command line may ask for.</summary>
public interface ISystemIntegrationActions
{
    void RegisterSendTo();

    void UnregisterSendTo();
}

public enum SystemIntegrationCommandStatus
{
    /// <summary>The command line holds no system integration command; start normally.</summary>
    NotACommand,

    Done,

    /// <summary>Refused before anything was changed (misplaced command or isolated data directory).</summary>
    Refused,

    Failed,
}

public sealed record SystemIntegrationCommandResult(SystemIntegrationCommandStatus Status, string? Message = null)
{
    public int ExitCode => Status switch
    {
        SystemIntegrationCommandStatus.Refused => 2,
        SystemIntegrationCommandStatus.Failed => 1,
        _ => 0,
    };
}

/// <summary>
/// Command-line system integration (--register-sendto, --unregister-sendto). Only these allowlisted commands
/// exist, and only as the sole argument; anywhere else they are refused rather than guessed at. They run only
/// for the default data directory: a run with an isolated data directory (tests, portable) never changes the
/// user's real Send To folder, like the tray does not.
/// </summary>
public static class SystemIntegrationCommandLine
{
    public const string RegisterSendTo = "--register-sendto";
    public const string UnregisterSendTo = "--unregister-sendto";

    private static readonly string[] Allowlist = { RegisterSendTo, UnregisterSendTo };

    /// <summary>True when <paramref name="args"/> mentions a system integration command at all.</summary>
    public static bool Mentions(IReadOnlyList<string> args) =>
        args.Any(a => Allowlist.Contains(a, StringComparer.OrdinalIgnoreCase));

    /// <summary>
    /// Runs the command in <paramref name="args"/>, if any, after the data directory has been resolved.
    /// Exceptions of the actions are reported in the result, never swallowed.
    /// </summary>
    public static SystemIntegrationCommandResult Run(
        IReadOnlyList<string> args,
        DesktopDataLocation dataLocation,
        ISystemIntegrationActions actions)
    {
        ArgumentNullException.ThrowIfNull(args);
        ArgumentNullException.ThrowIfNull(dataLocation);
        ArgumentNullException.ThrowIfNull(actions);
        if (!Mentions(args))
        {
            return new SystemIntegrationCommandResult(SystemIntegrationCommandStatus.NotACommand);
        }

        if (args.Count != 1)
        {
            return new SystemIntegrationCommandResult(
                SystemIntegrationCommandStatus.Refused,
                $"{RegisterSendTo} 和 {UnregisterSendTo} 只能单独使用，不能与其他参数一起出现。未做任何更改。");
        }

        if (dataLocation.IsIsolated)
        {
            return new SystemIntegrationCommandResult(
                SystemIntegrationCommandStatus.Refused,
                $"当前使用隔离数据目录（{DesktopDataLocation.OverrideVariable}），不会修改本机的「发送到」集成。未做任何更改。");
        }

        try
        {
            if (string.Equals(args[0], RegisterSendTo, StringComparison.OrdinalIgnoreCase))
            {
                actions.RegisterSendTo();
                return new SystemIntegrationCommandResult(SystemIntegrationCommandStatus.Done, "已添加「发送到 → 小橘传书」。");
            }

            actions.UnregisterSendTo();
            return new SystemIntegrationCommandResult(SystemIntegrationCommandStatus.Done, "已移除「发送到 → 小橘传书」。");
        }
        catch (Exception ex)
        {
            return new SystemIntegrationCommandResult(SystemIntegrationCommandStatus.Failed, $"修改「发送到」集成失败：{ex.Message}");
        }
    }
}
