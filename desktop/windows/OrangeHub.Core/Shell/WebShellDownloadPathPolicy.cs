namespace OrangeHub.Core.Shell;

/// <summary>
/// Decides where a WebView2 download lands: the target folder (default: the user's Downloads folder),
/// a sanitized file name (illegal characters, reserved device names, trailing dots/spaces) and a
/// non-colliding "name (n).ext" variant. Any path that would escape the folder is rejected.
/// </summary>
public static class WebShellDownloadPathPolicy
{
    private const int MaxNameLength = 200;
    private const string FallbackName = "download";

    private static readonly HashSet<string> ReservedNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
    };

    public static string SanitizeFileName(string? suggested)
    {
        var raw = suggested ?? string.Empty;

        // Keep only the last path segment so "..\..\x" or "a/b" cannot traverse.
        var lastSep = raw.LastIndexOfAny([Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar]);
        if (lastSep >= 0)
        {
            raw = raw[(lastSep + 1)..];
        }

        var invalid = Path.GetInvalidFileNameChars();
        var chars = raw.Select(c => c < 32 || invalid.Contains(c) || c == ':' ? '_' : c).ToArray();
        var name = new string(chars).Trim().TrimEnd('.', ' ');

        if (name.Length == 0 || name.All(c => c == '.' || c == '_'))
        {
            name = FallbackName;
        }

        var stem = Path.GetFileNameWithoutExtension(name);
        var ext = Path.GetExtension(name);
        if (ReservedNames.Contains(stem.TrimEnd(' ', '.')) || ReservedNames.Contains(name))
        {
            stem = "_" + stem;
        }

        if (stem.Length + ext.Length > MaxNameLength)
        {
            ext = ext.Length > 16 ? string.Empty : ext;
            stem = stem[..Math.Min(stem.Length, Math.Max(1, MaxNameLength - ext.Length))];
        }

        return stem + ext;
    }

    /// <summary>Returns the full path to save to, or throws if the result would escape <paramref name="folder"/>.</summary>
    public static string ResolveTargetPath(string? suggestedName, string? folder = null, Func<string, bool>? exists = null)
    {
        folder ??= DefaultDownloadsFolder();
        exists ??= p => File.Exists(p) || Directory.Exists(p);

        // A drive root keeps its separator, any other folder drops a trailing one, so both sides compare alike.
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(folder));
        var name = SanitizeFileName(suggestedName);
        var stem = Path.GetFileNameWithoutExtension(name);
        var ext = Path.GetExtension(name);

        for (var i = 0; i < 10_000; i++)
        {
            var candidate = Path.GetFullPath(Path.Combine(root, i == 0 ? name : $"{stem} ({i}){ext}"));
            var parent = Path.GetDirectoryName(candidate);
            if (parent is null || !string.Equals(Path.TrimEndingDirectorySeparator(parent), root, StringComparison.OrdinalIgnoreCase))
            {
                throw new InvalidOperationException("下载文件名无效：目标路径超出下载文件夹。");
            }

            if (!exists(candidate))
            {
                return candidate;
            }
        }

        throw new InvalidOperationException("下载文件夹中同名文件过多，无法生成不冲突的文件名。");
    }

    public static string DefaultDownloadsFolder()
    {
        var profile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        return Path.Combine(profile, "Downloads");
    }
}
