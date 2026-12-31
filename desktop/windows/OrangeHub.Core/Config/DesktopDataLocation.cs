using System.Security.Cryptography;
using System.Text;

namespace OrangeHub.Core.Config;

/// <summary>
/// Resolves the desktop data directory. MIKANHUB_DESKTOP_DATA_DIR (test/portable only, unset by default)
/// isolates config, session, WebView2 data, logs and the single-instance names from the default install.
/// </summary>
public sealed record DesktopDataLocation(string DataDirectory, bool IsIsolated)
{
    public const string OverrideVariable = "MIKANHUB_DESKTOP_DATA_DIR";

    public string WebViewUserDataFolder => Path.Combine(DataDirectory, "WebView2");

    public string LogsDirectory => Path.Combine(DataDirectory, "logs");

    /// <summary>Suffix for mutex/pipe names; empty for the default location so existing names stay unchanged.</summary>
    public string InstanceNameSuffix
    {
        get
        {
            if (!IsIsolated) return string.Empty;
            var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(Path.GetFullPath(DataDirectory).ToUpperInvariant()));
            return "." + Convert.ToHexString(bytes, 0, 8);
        }
    }

    public static DesktopDataLocation Resolve(string? overrideValue, string defaultDirectory)
    {
        if (string.IsNullOrWhiteSpace(overrideValue))
        {
            return new DesktopDataLocation(defaultDirectory, false);
        }

        if (!Path.IsPathFullyQualified(overrideValue))
        {
            throw new ArgumentException($"{OverrideVariable} must be an absolute path.", nameof(overrideValue));
        }

        return new DesktopDataLocation(Path.GetFullPath(overrideValue), true);
    }

    public static DesktopDataLocation FromEnvironment()
        => Resolve(Environment.GetEnvironmentVariable(OverrideVariable), JsonConfigStore.GetDefaultDataDirectory());
}
