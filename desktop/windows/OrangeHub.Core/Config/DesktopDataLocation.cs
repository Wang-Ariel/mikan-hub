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
/// config and DPAPI session while test switches and hooks are enabled. So is an override whose identity
/// cannot be confirmed (a folder on the path cannot be inspected or resolved): isolation is only claimed
/// when it is proven. <see cref="IdentityPath"/> is the resolved path, used for the instance names.
/// </summary>
public sealed record DesktopDataLocation(string DataDirectory, bool IsIsolated, string? IdentityPath = null)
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
            var identity = IdentityPath ?? Path.GetFullPath(DataDirectory);
            var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(identity.ToUpperInvariant()));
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
        string overridePath, defaultPath;
        try
        {
            overridePath = canonicalize(overrideValue);
            defaultPath = canonicalize(defaultDirectory);
        }
        catch (Exception ex) when (ex is DirectoryIdentityException or IOException or UnauthorizedAccessException or Win32Exception)
        {
            throw new ArgumentException(
                $"无法确认 {OverrideVariable} 指向的目录与正式数据目录相互独立，已拒绝以隔离模式启动：{ex.Message}",
                nameof(overrideValue),
                ex);
        }

        if (IsSameOrInside(overridePath, defaultPath))
        {
            throw new ArgumentException(
                $"{OverrideVariable} must not point to the default data directory or a folder inside it.",
                nameof(overrideValue));
        }

        return new DesktopDataLocation(Path.GetFullPath(overrideValue), true, overridePath);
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
    /// The full path with links resolved: the deepest existing folder is opened and asked for its final path
    /// (junctions, symbolic links, 8.3 names, case), then the missing tail is appended. Only folders that do
    /// not exist may be skipped; a folder on the path that cannot be inspected or resolved, a file on the
    /// path, or a path without any existing folder throws <see cref="DirectoryIdentityException"/>.
    /// </summary>
    public static string CanonicalPath(string path) => CanonicalPath(path, Probe, FinalPath);

    internal static string CanonicalPath(string path, Func<string, PathProbe> probe, Func<string, string> finalPath)
    {
        var full = TrimSeparators(Path.GetFullPath(path));
        var tail = new Stack<string>();
        var current = full;
        while (true)
        {
            var state = probe(current);
            if (state.Kind == PathKind.Directory)
            {
                break;
            }

            if (state.Kind == PathKind.NotADirectory)
            {
                throw new DirectoryIdentityException($"{current} 是文件而不是文件夹。");
            }

            if (state.Kind == PathKind.Inaccessible)
            {
                throw new DirectoryIdentityException($"无法检查 {current}：{new Win32Exception(state.Error).Message}");
            }

            var parent = Path.GetDirectoryName(current);
            if (string.IsNullOrEmpty(parent))
            {
                throw new DirectoryIdentityException($"{full} 上没有任何已存在的文件夹（驱动器或共享不可用）。");
            }

            tail.Push(Path.GetFileName(current));
            current = parent;
        }

        var resolved = finalPath(current);
        while (tail.Count > 0)
        {
            resolved = Path.Combine(resolved, tail.Pop());
        }

        return TrimSeparators(resolved);
    }

    internal enum PathKind
    {
        Directory,
        Missing,
        NotADirectory,
        Inaccessible,
    }

    internal readonly record struct PathProbe(PathKind Kind, int Error = 0);

    /// <summary>What is at <paramref name="path"/>; "missing" only for file/path-not-found, anything else is not guessed.</summary>
    private static PathProbe Probe(string path)
    {
        var attributes = GetFileAttributesW(path);
        if (attributes == InvalidFileAttributes)
        {
            var error = Marshal.GetLastWin32Error();
            return error is ErrorFileNotFound or ErrorPathNotFound
                ? new PathProbe(PathKind.Missing)
                : new PathProbe(PathKind.Inaccessible, error);
        }

        return new PathProbe((attributes & FileAttributeDirectory) != 0 ? PathKind.Directory : PathKind.NotADirectory);
    }

    private static string FinalPath(string directory)
    {
        using var handle = CreateFileW(directory, 0, FileShareAll, IntPtr.Zero, OpenExisting, FileFlagBackupSemantics, IntPtr.Zero);
        if (handle.IsInvalid)
        {
            // E.g. a junction whose target is gone, or a folder that cannot be opened: its identity is unknown.
            throw new DirectoryIdentityException($"无法打开 {directory} 以确认其实际位置：{new Win32Exception(Marshal.GetLastWin32Error()).Message}");
        }

        var buffer = new StringBuilder(1024);
        var length = GetFinalPathNameByHandleW(handle, buffer, buffer.Capacity, 0);
        if (length == 0 || length >= buffer.Capacity)
        {
            throw new DirectoryIdentityException($"无法解析 {directory} 的实际位置：{new Win32Exception(Marshal.GetLastWin32Error()).Message}");
        }

        var result = buffer.ToString();
        if (result.StartsWith(@"\\?\UNC\", StringComparison.Ordinal))
        {
            return @"\\" + result[8..];
        }

        return result.StartsWith(@"\\?\", StringComparison.Ordinal) ? result[4..] : result;
    }

    private const uint InvalidFileAttributes = 0xFFFFFFFF;
    private const uint FileAttributeDirectory = 0x10;
    private const int ErrorFileNotFound = 2;
    private const int ErrorPathNotFound = 3;
    private const uint FileShareAll = 0x1 | 0x2 | 0x4;
    private const uint OpenExisting = 3;
    private const uint FileFlagBackupSemantics = 0x02000000;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(
        string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern int GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, int length, uint flags);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFileAttributesW(string name);
}

/// <summary>The real location of a folder on a data directory path could not be confirmed.</summary>
public sealed class DirectoryIdentityException : IOException
{
    public DirectoryIdentityException(string message)
        : base(message)
    {
    }
}
