using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Win32.SafeHandles;

namespace OrangeHub.Core.Config;

/// <summary>
/// Resolves the desktop data directory. MIKANHUB_DESKTOP_DATA_DIR (test/portable only, unset by default)
/// isolates config, session, WebView2 data, logs and the single-instance names from the default install.
/// An override that is, or lies inside, the default data directory (also through a different spelling,
/// case, trailing separator, 8.3 name, junction or symbolic link) is rejected: it would share the real
/// config and DPAPI session while test switches and hooks are enabled.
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

    public static DesktopDataLocation Resolve(string? overrideValue, string defaultDirectory, Func<string, string>? canonicalize = null)
    {
        if (string.IsNullOrWhiteSpace(overrideValue))
        {
            return new DesktopDataLocation(defaultDirectory, false);
        }

        if (!Path.IsPathFullyQualified(overrideValue))
        {
            throw new ArgumentException($"{OverrideVariable} must be an absolute path.", nameof(overrideValue));
        }

        canonicalize ??= CanonicalPath;
        var overridePath = canonicalize(overrideValue);
        var defaultPath = canonicalize(defaultDirectory);
        if (IsSameOrInside(overridePath, defaultPath))
        {
            throw new ArgumentException(
                $"{OverrideVariable} must not point to the default data directory or a folder inside it.",
                nameof(overrideValue));
        }

        return new DesktopDataLocation(Path.GetFullPath(overrideValue), true);
    }

    public static DesktopDataLocation FromEnvironment()
        => Resolve(Environment.GetEnvironmentVariable(OverrideVariable), JsonConfigStore.GetDefaultDataDirectory());

    internal static bool IsSameOrInside(string path, string root)
    {
        var p = TrimSeparators(path);
        var r = TrimSeparators(root);
        return string.Equals(p, r, StringComparison.OrdinalIgnoreCase)
            || p.StartsWith(r + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);
    }

    private static string TrimSeparators(string path) =>
        Path.TrimEndingDirectorySeparator(path.Replace(Path.AltDirectorySeparatorChar, Path.DirectorySeparatorChar));

    /// <summary>
    /// The full path with links resolved: the deepest existing ancestor is opened and asked for its final
    /// path (junctions, symbolic links, 8.3 names, case), then the missing tail is appended.
    /// </summary>
    public static string CanonicalPath(string path)
    {
        var full = TrimSeparators(Path.GetFullPath(path));
        var tail = new Stack<string>();
        var current = full;
        while (!Directory.Exists(current))
        {
            var parent = Path.GetDirectoryName(current);
            if (string.IsNullOrEmpty(parent))
            {
                return full;
            }

            tail.Push(Path.GetFileName(current));
            current = parent;
        }

        var resolved = FinalPath(current) ?? current;
        while (tail.Count > 0)
        {
            resolved = Path.Combine(resolved, tail.Pop());
        }

        return TrimSeparators(resolved);
    }

    private static string? FinalPath(string directory)
    {
        using var handle = CreateFileW(directory, 0, FileShareAll, IntPtr.Zero, OpenExisting, FileFlagBackupSemantics, IntPtr.Zero);
        if (handle.IsInvalid)
        {
            return null;
        }

        var buffer = new StringBuilder(1024);
        var length = GetFinalPathNameByHandleW(handle, buffer, buffer.Capacity, 0);
        if (length == 0 || length >= buffer.Capacity)
        {
            throw new Win32Exception(Marshal.GetLastWin32Error(), $"Cannot resolve the final path of {directory}.");
        }

        var result = buffer.ToString();
        if (result.StartsWith(@"\\?\UNC\", StringComparison.Ordinal))
        {
            return @"\\" + result[8..];
        }

        return result.StartsWith(@"\\?\", StringComparison.Ordinal) ? result[4..] : result;
    }

    private const uint FileShareAll = 0x1 | 0x2 | 0x4;
    private const uint OpenExisting = 3;
    private const uint FileFlagBackupSemantics = 0x02000000;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(
        string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, int length, uint flags);
}
