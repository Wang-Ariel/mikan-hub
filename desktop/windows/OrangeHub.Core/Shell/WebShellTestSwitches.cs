namespace OrangeHub.Core.Shell;

/// <summary>
/// Test-only switches for desktop E2E runs. All are off by default and are honoured only when the app runs
/// with an isolated data directory (MIKANHUB_DESKTOP_DATA_DIR); otherwise they are ignored and reported in
/// <see cref="Warnings"/> so a stray variable can never change a normal installation.
/// </summary>
public sealed record WebShellTestSwitches
{
    /// <summary>"log": write cross-origin links to the log instead of opening the system browser.</summary>
    public const string ExternalBrowserVariable = "MIKANHUB_TEST_EXTERNAL_BROWSER";

    public static WebShellTestSwitches None { get; } = new();

    public bool ExternalBrowserLogOnly { get; init; }

    public IReadOnlyList<string> Warnings { get; init; } = Array.Empty<string>();

    public bool AnyEnabled => ExternalBrowserLogOnly;

    public static WebShellTestSwitches Parse(Func<string, string?> getEnvironmentVariable, bool isIsolatedDataDirectory)
    {
        ArgumentNullException.ThrowIfNull(getEnvironmentVariable);
        var warnings = new List<string>();
        var externalBrowser = Read(getEnvironmentVariable, ExternalBrowserVariable);
        var requested = externalBrowser is not null;

        if (requested && !isIsolatedDataDirectory)
        {
            warnings.Add("Test switches are ignored: they need an isolated data directory (MIKANHUB_DESKTOP_DATA_DIR).");
            return new WebShellTestSwitches { Warnings = warnings };
        }

        var logOnly = false;
        if (externalBrowser is not null)
        {
            if (string.Equals(externalBrowser, "log", StringComparison.OrdinalIgnoreCase))
            {
                logOnly = true;
            }
            else
            {
                warnings.Add($"{ExternalBrowserVariable}: unsupported value ignored (use \"log\").");
            }
        }

        return new WebShellTestSwitches { ExternalBrowserLogOnly = logOnly, Warnings = warnings };
    }

    private static string? Read(Func<string, string?> getEnvironmentVariable, string name)
    {
        var value = getEnvironmentVariable(name);
        return string.IsNullOrWhiteSpace(value) ? null : value.Trim();
    }
}
