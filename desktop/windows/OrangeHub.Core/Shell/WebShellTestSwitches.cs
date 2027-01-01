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

    /// <summary>"dark" or "light": force the main window theme instead of following Windows.</summary>
    public const string ThemeVariable = "MIKANHUB_TEST_THEME";

    /// <summary>"1": start WebView2 from a missing runtime folder to exercise the unavailable-runtime dialog.</summary>
    public const string SimulateRuntimeUnavailableVariable = "MIKANHUB_TEST_WEBVIEW2_UNAVAILABLE";

    public static WebShellTestSwitches None { get; } = new();

    public bool ExternalBrowserLogOnly { get; init; }

    public WebShellThemePreference Theme { get; init; } = WebShellThemePreference.System;

    public bool SimulateRuntimeUnavailable { get; init; }

    /// <summary>Accept `--e2e` hook commands from a second instance (MIKANHUB_TEST_E2E_HOOKS=1).</summary>
    public bool E2eHooks { get; init; }

    public IReadOnlyList<string> Warnings { get; init; } = Array.Empty<string>();

    public bool AnyEnabled =>
        ExternalBrowserLogOnly || Theme != WebShellThemePreference.System || SimulateRuntimeUnavailable || E2eHooks;

    public static WebShellTestSwitches Parse(Func<string, string?> getEnvironmentVariable, bool isIsolatedDataDirectory)
    {
        ArgumentNullException.ThrowIfNull(getEnvironmentVariable);
        var warnings = new List<string>();
        var externalBrowser = Read(getEnvironmentVariable, ExternalBrowserVariable);
        var theme = Read(getEnvironmentVariable, ThemeVariable);
        var unavailable = Read(getEnvironmentVariable, SimulateRuntimeUnavailableVariable);
        var hooks = Read(getEnvironmentVariable, WebShellE2eCommand.HooksVariable);
        var requested = externalBrowser is not null || theme is not null || unavailable is not null || hooks is not null;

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

        var themePreference = WebShellThemePreference.System;
        if (theme is not null)
        {
            if (string.Equals(theme, "dark", StringComparison.OrdinalIgnoreCase))
            {
                themePreference = WebShellThemePreference.Dark;
            }
            else if (string.Equals(theme, "light", StringComparison.OrdinalIgnoreCase))
            {
                themePreference = WebShellThemePreference.Light;
            }
            else
            {
                warnings.Add($"{ThemeVariable}: unsupported value ignored (use \"dark\" or \"light\").");
            }
        }

        var simulateUnavailable = false;
        if (unavailable is not null)
        {
            if (unavailable == "1")
            {
                simulateUnavailable = true;
            }
            else
            {
                warnings.Add($"{SimulateRuntimeUnavailableVariable}: unsupported value ignored (use \"1\").");
            }
        }

        var e2eHooks = false;
        if (hooks is not null)
        {
            if (hooks == "1")
            {
                e2eHooks = true;
            }
            else
            {
                warnings.Add($"{WebShellE2eCommand.HooksVariable}: unsupported value ignored (use \"1\").");
            }
        }

        return new WebShellTestSwitches
        {
            ExternalBrowserLogOnly = logOnly,
            Theme = themePreference,
            SimulateRuntimeUnavailable = simulateUnavailable,
            E2eHooks = e2eHooks,
            Warnings = warnings,
        };
    }

    public override string ToString() =>
        $"externalBrowser={(ExternalBrowserLogOnly ? "log" : "open")}, theme={Theme}, simulateRuntimeUnavailable={SimulateRuntimeUnavailable}, e2eHooks={E2eHooks}";

    private static string? Read(Func<string, string?> getEnvironmentVariable, string name)
    {
        var value = getEnvironmentVariable(name);
        return string.IsNullOrWhiteSpace(value) ? null : value.Trim();
    }
}
