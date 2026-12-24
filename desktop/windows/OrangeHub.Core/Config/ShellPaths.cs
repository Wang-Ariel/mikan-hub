using System.IO;

namespace OrangeHub.Core.Config;

/// <summary>
/// Pure helpers for user-facing folder labels and for detecting Explorer integrations
/// (SendTo shortcut / HKCU context menu) that still point at a previous executable,
/// e.g. OrangeHub.exe after the rename to MikanHub.exe.
/// </summary>
public static class ShellPaths
{
    /// <summary>
    /// Short label for a folder: "下载\MikanHub" when it lives directly under the user's
    /// Downloads folder, otherwise the full path (custom or legacy locations stay accurate).
    /// </summary>
    public static string DescribeDirectory(string? directory, string? userProfile = null)
    {
        if (string.IsNullOrWhiteSpace(directory)) return string.Empty;
        var full = Path.GetFullPath(directory.Trim()).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var profile = string.IsNullOrWhiteSpace(userProfile)
            ? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
            : userProfile;
        if (!string.IsNullOrWhiteSpace(profile))
        {
            var downloads = Path.GetFullPath(Path.Combine(profile, "Downloads"));
            var parent = Path.GetDirectoryName(full);
            if (parent is not null && string.Equals(parent, downloads, StringComparison.OrdinalIgnoreCase))
            {
                return "下载\\" + Path.GetFileName(full);
            }
        }
        return full;
    }

    /// <summary>Executable path from a registry shell command such as <c>"C:\x\OrangeHub.exe" --send "%1"</c>.</summary>
    public static string? ExtractExecutablePath(string? command)
    {
        if (string.IsNullOrWhiteSpace(command)) return null;
        var trimmed = command.Trim();
        if (trimmed.StartsWith('"'))
        {
            var end = trimmed.IndexOf('"', 1);
            return end > 1 ? trimmed.Substring(1, end - 1) : null;
        }
        var space = trimmed.IndexOf(' ');
        return space > 0 ? trimmed.Substring(0, space) : trimmed;
    }

    /// <summary>Executable name before the Orange Hub -> Mikan Hub rename.</summary>
    public const string LegacyExecutableName = "OrangeHub.exe";

    /// <summary>
    /// True when an existing registration should be re-pointed at the running executable automatically:
    /// it targets another path AND that target is the pre-rename OrangeHub.exe or no longer exists.
    /// A different, still-present install (portable / test build) is left alone.
    /// </summary>
    public static bool ShouldMigrate(string? registeredExecutable, string currentExecutable, Func<string, bool>? fileExists = null)
    {
        if (!NeedsRefresh(registeredExecutable, currentExecutable)) return false;
        var registered = registeredExecutable!.Trim();
        if (string.Equals(Path.GetFileName(registered), LegacyExecutableName, StringComparison.OrdinalIgnoreCase)) return true;
        return !(fileExists ?? File.Exists)(registered);
    }

    /// <summary>True when an existing registration targets a different executable than the running one.</summary>
    public static bool NeedsRefresh(string? registeredExecutable, string currentExecutable)
    {
        if (string.IsNullOrWhiteSpace(registeredExecutable)) return false;
        try
        {
            return !string.Equals(
                Path.GetFullPath(registeredExecutable.Trim()),
                Path.GetFullPath(currentExecutable),
                StringComparison.OrdinalIgnoreCase);
        }
        catch (Exception ex) when (ex is ArgumentException or NotSupportedException or PathTooLongException)
        {
            return true;
        }
    }
}
