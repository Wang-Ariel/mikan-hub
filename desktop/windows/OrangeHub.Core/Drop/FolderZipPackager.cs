using System.ComponentModel;
using System.Diagnostics;
using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
using System.Text.RegularExpressions;

namespace OrangeHub.Core.Drop;

/// <summary>Limits shared with the Android client and the /drop web page.</summary>
public sealed record FolderPackLimits(int MaxFiles = 5000, long MaxRawBytes = 1024L * 1024 * 1024, long MaxZipBytes = DropClient.MaxFileBytes)
{
    public static FolderPackLimits Default { get; } = new();
}

public sealed record FolderPackProblem(string RelativePath, string Reason);

public sealed record FolderScanFile(string FullPath, string RelativePath, long Length, DateTime LastWriteTimeUtc);

/// <summary>
/// Result of walking a folder. <see cref="BlockMessage"/> is set when the folder cannot be sent at all
/// (unreadable root, root is a link, empty, too many files, too large); <see cref="Problems"/> lists entries
/// that are excluded and must be confirmed by the user — nothing is ever dropped silently.
/// </summary>
public sealed record FolderScanResult(
    string FolderPath,
    string RootName,
    IReadOnlyList<FolderScanFile> Files,
    IReadOnlyList<string> EmptyDirectories,
    int JunkSkipped,
    IReadOnlyList<FolderPackProblem> Problems,
    string? BlockMessage,
    long RawBytes,
    /// <summary>Final path of the folder as resolved by the file system at scan time (all links resolved).</summary>
    string? RootFinalPath = null,
    /// <summary>Identity of the folder itself: "volumeSerial:fileIndexHigh:fileIndexLow" (GetFileInformationByHandle).</summary>
    string? RootFileId = null)
{
    public bool IsBlocked => BlockMessage is not null;

    /// <summary>"文件夹「旅行」是空的，没有可发送的内容" — BlockMessage is the part after the folder name.</summary>
    public string? DisplayBlockMessage => BlockMessage is null ? null : $"文件夹「{RootName}」{BlockMessage}";

    public string ZipFileName => RootName + ".zip";
}

public sealed record FolderPackResult(
    string FolderPath,
    string ZipPath,
    string RootName,
    int PackedFiles,
    int EmptyDirectories,
    long RawBytes,
    long ZipBytes,
    int JunkSkipped,
    IReadOnlyList<FolderPackProblem> Problems);

/// <summary>A folder could not be packed; the message follows "文件夹「名称」" and never contains full local paths.</summary>
public sealed class FolderPackException : Exception
{
    public FolderPackException(string message, Exception? inner = null) : base(message, inner) { }
}

/// <summary>
/// 「小橘传书」传文件夹：walks a folder and packs it into "&lt;folder&gt;.zip" with System.IO.Compression.
/// Same rules as Android (DropFolderPack.kt) and /drop (drop.js): OS junk files are skipped, empty folders are kept,
/// symbolic links / junctions / other reparse points are never followed (listed for confirmation instead, so nothing
/// can escape the folder), every entry name passes the share-paths.js rules (no ZIP Slip), and the archive must stay
/// within the server's single-upload limit.
/// </summary>
public static class FolderZipPackager
{
    public const int MaxPathLength = 1024;
    public const int MaxSegmentLength = 255;
    public const int MaxDepth = 32;

    private static readonly HashSet<string> JunkFiles = new(StringComparer.OrdinalIgnoreCase)
    {
        "desktop.ini", "thumbs.db", "ehthumbs.db", "ehthumbs_vista.db", ".ds_store", ".localized", "icon\r"
    };

    private static readonly HashSet<string> JunkDirectories = new(StringComparer.OrdinalIgnoreCase)
    {
        "__macosx", ".spotlight-v100", ".trashes", ".fseventsd", ".temporaryitems", "$recycle.bin", "system volume information"
    };

    // Already-compressed formats are stored as-is: faster and the archive would not get smaller anyway.
    private static readonly HashSet<string> StoredExtensions = new(StringComparer.OrdinalIgnoreCase)
    {
        ".jpg", ".jpeg", ".png", ".gif", ".webp", ".heic", ".heif", ".avif", ".mp4", ".mov", ".m4v", ".mkv", ".webm", ".3gp",
        ".mp3", ".m4a", ".aac", ".ogg", ".opus", ".flac", ".zip", ".rar", ".7z", ".gz", ".tgz", ".bz2", ".xz", ".apk",
        ".docx", ".xlsx", ".pptx", ".pdf"
    };

    private static readonly Regex ControlChars = new("[\\u0000-\\u001f\\u007f]", RegexOptions.Compiled);
    private static readonly Regex UnsafeArchiveChars = new("[\\\\/:*?\"<>|\\u0000-\\u001f\\u007f]", RegexOptions.Compiled);
    private static readonly Regex DriveLetter = new("^[A-Za-z]:$", RegexOptions.Compiled);

    public static bool IsJunkFile(string name) =>
        JunkFiles.Contains(name) || name.StartsWith("._", StringComparison.Ordinal);

    public static bool IsJunkDirectory(string name) => JunkDirectories.Contains(name);

    /// <summary>Same result as normalizeShareRelPath(raw).ok in family-hub/share-paths.js.</summary>
    public static bool IsValidRelativePath(string? raw)
    {
        if (string.IsNullOrEmpty(raw) || raw.Length > MaxPathLength) return false;
        if (ControlChars.IsMatch(raw) || raw.Contains('\\') || raw.StartsWith('/')) return false;
        var segments = raw.Split('/');
        if (segments.Length > MaxDepth) return false;
        foreach (var s in segments)
        {
            if (s.Length == 0 || s == "." || s == ".." || s.Length > MaxSegmentLength) return false;
        }
        return !(segments.Length > 1 && DriveLetter.IsMatch(segments[0]));
    }

    /// <summary>Name of the archive and of its top-level folder: no separators or characters Windows rejects.</summary>
    public static string SafeArchiveName(string? raw, string fallback = "文件夹")
    {
        var s = UnsafeArchiveChars.Replace((raw ?? string.Empty).Normalize(NormalizationForm.FormC), "_").Trim().Trim('.', ' ');
        if (s.Length == 0 || s.All(c => c == '_')) s = fallback;
        if (s.Length > 120)
        {
            s = s[..120];
            if (char.IsHighSurrogate(s[^1])) s = s[..^1];
            s = s.TrimEnd('.', ' ');
        }
        return s.Length == 0 ? fallback : s;
    }

    /// <summary>Renames "Name.ext" to "Name (2).ext" when the name is taken case-insensitively.</summary>
    public static string UniqueName(string name, ISet<string> takenLower, bool isDirectory)
    {
        if (!takenLower.Contains(name.ToLowerInvariant())) return name;
        var dot = isDirectory ? -1 : name.LastIndexOf('.');
        var ext = dot > 0 && name.Length - dot <= 32 ? name[dot..] : string.Empty;
        var stem = ext.Length > 0 ? name[..dot] : name;
        for (var n = 2; ; n++)
        {
            var suffix = $" ({n})";
            var room = Math.Max(1, MaxSegmentLength - suffix.Length - ext.Length);
            var body = stem.Length > room ? stem[..room] : stem;
            if (char.IsHighSurrogate(body[^1])) body = body[..^1];
            var candidate = body + suffix + ext;
            if (!takenLower.Contains(candidate.ToLowerInvariant())) return candidate;
        }
    }

    private static bool IsLink(FileSystemInfo info) =>
        (info.Attributes & FileAttributes.ReparsePoint) != 0 || info.LinkTarget is not null;

    /// <summary>Walks the folder breadth-first in sorted order (deterministic), never following links.</summary>
    public static FolderScanResult Scan(string folderPath, FolderPackLimits? limits = null, CancellationToken ct = default)
    {
        limits ??= FolderPackLimits.Default;
        var root = new DirectoryInfo(Path.GetFullPath(folderPath));
        var rootName = SafeArchiveName(root.Name.Length > 0 ? root.Name : root.FullName.TrimEnd('\\', '/', ':'));
        var files = new List<FolderScanFile>();
        var emptyDirs = new List<string>();
        var problems = new List<FolderPackProblem>();
        var junk = 0;
        long total = 0;

        string? rootFinal = null;
        string? rootId = null;
        FolderScanResult Result(string? block) =>
            new(root.FullName, rootName, block is null ? files : Array.Empty<FolderScanFile>(), emptyDirs, junk, problems, block, total, rootFinal, rootId);

        if (!root.Exists) return Result("不存在或已被移走");
        if (IsLink(root)) return Result("本身是快捷链接（符号链接 / 联接点），为安全起见不跟随，请直接选择真实文件夹");
        if (root.Parent is null) return Result("是整个磁盘，请选择其中的文件夹");
        // Hold the folder open (without delete sharing, so it cannot be renamed or replaced) for the whole walk, and
        // record where it really is and which directory it is (volume serial + file index).
        using var rootHandle = NativePaths.OpenDirectory(root.FullName);
        if (rootHandle is null) return Result("无法读取，请检查权限");
        rootFinal = NativePaths.FinalPathOfHandle(rootHandle);
        rootId = NativePaths.FileId(rootHandle);
        if (rootFinal is null || rootId is null) return Result("无法确认真实位置，请检查权限");

        var rootPrefix = root.FullName.TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
        var queue = new Queue<(DirectoryInfo Dir, string Rel)>();
        queue.Enqueue((root, string.Empty));
        while (queue.Count > 0)
        {
            ct.ThrowIfCancellationRequested();
            var (dir, rel) = queue.Dequeue();
            List<FileSystemInfo> children;
            try
            {
                children = dir.EnumerateFileSystemInfos().ToList();
            }
            catch (Exception ex) when (ex is UnauthorizedAccessException or IOException or System.Security.SecurityException)
            {
                if (rel.Length == 0) return Result("无法读取，请检查权限");
                problems.Add(new FolderPackProblem(rel, "无法读取"));
                continue;
            }

            var ordered = children
                .OrderBy(c => c is FileInfo ? 1 : 0)
                .ThenBy(c => c.Name.Normalize(NormalizationForm.FormC).ToLowerInvariant(), StringComparer.Ordinal)
                .ThenBy(c => c.Name, StringComparer.Ordinal)
                .ToList();
            var taken = new HashSet<string>(StringComparer.Ordinal);
            var kept = 0;
            foreach (var child in ordered)
            {
                var isDir = child is DirectoryInfo;
                var shown = rel.Length == 0 ? child.Name : rel + "/" + child.Name;
                if (isDir && IsJunkDirectory(child.Name)) continue;
                if (!isDir && IsJunkFile(child.Name))
                {
                    junk++;
                    continue;
                }
                if (IsLink(child))
                {
                    problems.Add(new FolderPackProblem(shown, "快捷链接（符号链接 / 联接点），不跟随"));
                    continue;
                }
                // Defence in depth: the enumerated entry must still live under the chosen folder.
                if (!child.FullName.StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase))
                {
                    problems.Add(new FolderPackProblem(shown, "不在所选文件夹内"));
                    continue;
                }
                var name = child.Name.Normalize(NormalizationForm.FormC);
                if (name.Length == 0 || name.Length > MaxSegmentLength || ControlChars.IsMatch(name) || name == "." || name == "..")
                {
                    problems.Add(new FolderPackProblem(shown, "名称不合法"));
                    continue;
                }
                var unique = UniqueName(name, taken, isDir);
                var childRel = rel.Length == 0 ? unique : rel + "/" + unique;
                if (!IsValidRelativePath(rootName + "/" + childRel))
                {
                    problems.Add(new FolderPackProblem(shown, childRel.Count(c => c == '/') + 2 > MaxDepth ? "目录层级过深" : "路径过长"));
                    continue;
                }
                taken.Add(unique.ToLowerInvariant());
                kept++;
                if (child is DirectoryInfo d)
                {
                    queue.Enqueue((d, childRel));
                    continue;
                }
                var f = (FileInfo)child;
                long length;
                DateTime mtime;
                try
                {
                    length = f.Length;
                    mtime = f.LastWriteTimeUtc;
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    problems.Add(new FolderPackProblem(shown, "无法读取"));
                    kept--;
                    continue;
                }
                files.Add(new FolderScanFile(f.FullName, childRel, length, mtime));
                total += length;
                if (files.Count > limits.MaxFiles) return Result($"超过 {limits.MaxFiles} 个文件，请分批发送");
                if (total > limits.MaxRawBytes) return Result($"原始大小超过 {FormatSize(limits.MaxRawBytes)} 上限，请分批发送");
            }
            if (kept == 0 && rel.Length > 0) emptyDirs.Add(rel);
            // ZIP entries = files + empty folders + the top folder
            if ((long)files.Count + emptyDirs.Count + 1 > limits.MaxFiles) return Result($"文件与空文件夹合计超过 {limits.MaxFiles} 项，请分批发送");
        }

        if (files.Count == 0)
        {
            // Nothing readable: report why, never "empty"
            if (problems.Count > 0)
            {
                return Result($"里的 {problems.Count} 项都无法读取（如「{problems[0].RelativePath}」：{problems[0].Reason}），没有可发送的内容");
            }
            return Result(junk > 0 ? $"里只有系统文件（已跳过 {junk} 个），没有可发送的内容" : "是空的，没有可发送的内容");
        }
        return Result(null);
    }

    /// <summary>Full ZIP entry name "Root/rel/path", validated again right before writing (ZIP Slip guard).</summary>
    public static string EntryName(string rootName, string relativePath, bool isDirectory)
    {
        var name = relativePath.Length == 0 ? rootName : rootName + "/" + relativePath;
        if (!IsValidRelativePath(name)) throw new FolderPackException("里出现了不安全的路径，已取消打包");
        return isDirectory ? name + "/" : name;
    }

    /// <summary>
    /// Writes the archive to <paramref name="zipPath"/>. Files that cannot be opened are skipped and reported in
    /// <see cref="FolderPackResult.Problems"/> (the caller must confirm before sending). A read error in the middle of a
    /// file, exceeding <see cref="FolderPackLimits.MaxZipBytes"/>, nothing readable, or cancellation deletes the partial
    /// archive and throws.
    /// </summary>
    public static FolderPackResult Pack(
        FolderScanResult scan,
        string zipPath,
        FolderPackLimits? limits = null,
        IProgress<(int Done, int Total)>? progress = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(scan);
        if (scan.IsBlocked) throw new FolderPackException(scan.BlockMessage!);
        limits ??= FolderPackLimits.Default;
        // The folder must still be the very directory that was scanned: same final path AND same file identity
        // (volume serial + file index), so a plain directory recreated at the same path is caught too. The handle is
        // held without delete sharing until packing is done, so the folder cannot be renamed or replaced meanwhile.
        var rootFinal = scan.RootFinalPath;
        using var rootHandle = NativePaths.OpenDirectory(scan.FolderPath);
        var rootNow = rootHandle is null ? null : NativePaths.FinalPathOfHandle(rootHandle);
        var rootIdNow = rootHandle is null ? null : NativePaths.FileId(rootHandle);
        if (rootFinal is null || rootNow is null || scan.RootFileId is null || rootIdNow is null ||
            !string.Equals(rootFinal, rootNow, StringComparison.OrdinalIgnoreCase) ||
            !string.Equals(scan.RootFileId, rootIdNow, StringComparison.Ordinal))
        {
            throw new FolderPackException("在检查后被移动或替换，已取消打包");
        }
        var rootPrefix = rootFinal.TrimEnd('\\') + "\\";
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(zipPath))!);
        var unreadable = new List<FolderPackProblem>();
        var packed = 0;
        long zipBytes;
        try
        {
            using (var fs = new FileStream(zipPath, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.None))
            {
                var counting = new LimitedWriteStream(fs, limits.MaxZipBytes);
                var zip = new ZipArchive(counting, ZipArchiveMode.Create, leaveOpen: true, entryNameEncoding: Encoding.UTF8);
                try
                {
                    zip.CreateEntry(EntryName(scan.RootName, string.Empty, isDirectory: true));
                    foreach (var dir in scan.EmptyDirectories)
                    {
                        zip.CreateEntry(EntryName(scan.RootName, dir, isDirectory: true));
                    }
                    var buffer = new byte[81920];
                    for (var i = 0; i < scan.Files.Count; i++)
                    {
                        ct.ThrowIfCancellationRequested();
                        progress?.Report((i, scan.Files.Count));
                        var f = scan.Files[i];
                        var entryName = EntryName(scan.RootName, f.RelativePath, isDirectory: false);
                        FileStream? input = null;
                        try
                        {
                            // Re-check right before opening: a file swapped for a link after the scan is not followed.
                            var info = new FileInfo(f.FullPath);
                            if (IsLink(info)) throw new IOException("link");
                            input = new FileStream(f.FullPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 81920, FileOptions.SequentialScan);
                        }
                        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.Security.SecurityException)
                        {
                            input?.Dispose();
                            unreadable.Add(new FolderPackProblem(f.RelativePath, "无法读取"));
                            continue;
                        }
                        // Handle-level boundary check: whatever was actually opened (after every link and directory
                        // swap since the scan) must resolve strictly inside the chosen folder; otherwise skip it.
                        var opened = NativePaths.FinalPathOfHandle(input.SafeFileHandle);
                        if (opened is null || !opened.StartsWith(rootPrefix, StringComparison.OrdinalIgnoreCase))
                        {
                            input.Dispose();
                            unreadable.Add(new FolderPackProblem(f.RelativePath, "检查后位置发生了变化（可能被替换为链接），已跳过"));
                            continue;
                        }
                        using (input)
                        {
                            var level = StoredExtensions.Contains(Path.GetExtension(f.RelativePath)) ? CompressionLevel.NoCompression : CompressionLevel.Optimal;
                            var entry = zip.CreateEntry(entryName, level);
                            entry.LastWriteTime = ClampZipTime(f.LastWriteTimeUtc);
                            using var output = entry.Open();
                            long read = 0;
                            while (true)
                            {
                                ct.ThrowIfCancellationRequested();
                                int n;
                                try
                                {
                                    n = input.Read(buffer, 0, buffer.Length);
                                }
                                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                                {
                                    throw new FolderPackException($"里的「{f.RelativePath}」读取出错，已取消打包", ex);
                                }
                                if (n <= 0) break;
                                read += n;
                                if (read > f.Length) break;
                                output.Write(buffer, 0, n);
                            }
                            // Truncated or rewritten while reading: the archive would not represent the file.
                            if (read != f.Length)
                            {
                                throw new FolderPackException($"里的「{f.RelativePath}」在读取时大小发生了变化（可能正在被修改），已取消打包");
                            }
                        }
                        packed++;
                    }
                    if (packed == 0) throw new FolderPackException("里的文件都无法读取，已取消打包");
                }
                catch
                {
                    // The archive is discarded: let Dispose finish into a sink so it cannot mask the original error.
                    counting.Abort();
                    zip.Dispose();
                    throw;
                }
                zip.Dispose();
                zipBytes = counting.Written;
            }
            progress?.Report((scan.Files.Count, scan.Files.Count));
        }
        catch (ZipTooLargeException ex)
        {
            TryDelete(zipPath);
            throw new FolderPackException($"打包后超过 {FormatSize(limits.MaxZipBytes)} 上限，请分批发送", ex);
        }
        catch
        {
            TryDelete(zipPath);
            throw;
        }

        return new FolderPackResult(
            scan.FolderPath, zipPath, scan.RootName, packed, scan.EmptyDirectories.Count, scan.RawBytes, zipBytes, scan.JunkSkipped,
            scan.Problems.Concat(unreadable).ToList());
    }

    /// <summary>"有 2 项无法打包：「a」（无法读取）、「b」（快捷链接…）" — at most <paramref name="maxShown"/> items.</summary>
    public static string DescribeProblems(IReadOnlyList<FolderPackProblem> problems, int maxShown = 5)
    {
        var shown = string.Join("、", problems.Take(maxShown).Select(p => $"「{p.RelativePath}」（{p.Reason}）"));
        return problems.Count > maxShown ? $"{shown} 等 {problems.Count} 项" : shown;
    }

    public static string FormatSize(long bytes)
    {
        if (bytes < 1024) return $"{bytes} B";
        if (bytes < 1024 * 1024) return $"{bytes / 1024.0:F1} KB";
        if (bytes < 1024L * 1024 * 1024) return $"{bytes / (1024.0 * 1024.0):F1} MB";
        return $"{bytes / (1024.0 * 1024.0 * 1024.0):F2} GB";
    }

    private static DateTimeOffset ClampZipTime(DateTime utc)
    {
        var local = utc.ToLocalTime();
        if (local.Year < 1980) local = new DateTime(1980, 1, 1, 0, 0, 0, DateTimeKind.Local);
        if (local.Year > 2107) local = new DateTime(2107, 12, 31, 0, 0, 0, DateTimeKind.Local);
        return new DateTimeOffset(local);
    }

    private static void TryDelete(string path)
    {
        try { File.Delete(path); } catch { }
    }

    private sealed class ZipTooLargeException : IOException
    {
        public ZipTooLargeException() : base("zip too large") { }
    }

    /// <summary>Counts written bytes and aborts as soon as the archive grows past the limit.</summary>
    private sealed class LimitedWriteStream : Stream
    {
        private readonly Stream _inner;
        private readonly long _limit;

        public LimitedWriteStream(Stream inner, long limit)
        {
            _inner = inner;
            _limit = limit;
        }

        public long Written { get; private set; }

        private bool _aborted;

        public void Abort() => _aborted = true;

        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => Written;
        public override long Position { get => Written; set => throw new NotSupportedException(); }

        public override void Write(byte[] buffer, int offset, int count) => Write(buffer.AsSpan(offset, count));

        public override void Write(ReadOnlySpan<byte> buffer)
        {
            if (_aborted) return;
            if (Written + buffer.Length > _limit) throw new ZipTooLargeException();
            _inner.Write(buffer);
            Written += buffer.Length;
        }

        public override void Flush()
        {
            if (!_aborted) _inner.Flush();
        }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
    }
}

/// <summary>
/// Temporary archives live in %TEMP%\MikanHubDrop\&lt;session&gt;\ and are deleted after sending, on cancel and when the
/// picker closes; anything left behind by a crash is swept on the next start.
/// </summary>
public sealed class FolderPackTempStore
{
    private readonly string _root;

    public FolderPackTempStore(string? root = null)
    {
        _root = root ?? Path.Combine(Path.GetTempPath(), "MikanHubDrop");
    }

    public string Root => _root;

    public string CreateSessionDirectory()
    {
        var dir = Path.Combine(_root, Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        return dir;
    }

    /// <summary>A free "Name.zip" (or "Name (2).zip") inside the session directory.</summary>
    public static string ZipPathFor(string sessionDirectory, string rootName)
    {
        var path = Path.Combine(sessionDirectory, rootName + ".zip");
        for (var n = 2; File.Exists(path); n++) path = Path.Combine(sessionDirectory, $"{rootName} ({n}).zip");
        return path;
    }

    public const string PendingFileName = ".pending-cleanup";

    private string PendingFile => Path.Combine(_root, PendingFileName);

    private bool IsInside(string full) =>
        full.StartsWith(Path.GetFullPath(_root).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase);

    private static bool TryDeleteDirectory(string dir, int attempts)
    {
        for (var i = 0; i < attempts; i++)
        {
            try
            {
                if (!Directory.Exists(dir)) return true;
                Directory.Delete(dir, recursive: true);
                return true;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                if (i + 1 < attempts) Thread.Sleep(150);
            }
        }
        return !Directory.Exists(dir);
    }

    private readonly object _pendingLock = new();

    private void RecordPending(string dirName)
    {
        lock (_pendingLock)
        {
            try
            {
                Directory.CreateDirectory(_root);
                File.AppendAllText(PendingFile, dirName + Environment.NewLine);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                Trace.TraceWarning($"MikanHubDrop: could not record pending cleanup: {ex.Message}");
            }
        }
    }

    /// <summary>
    /// Deletes our own session folder (retrying briefly while files are still being released). A folder that still
    /// cannot be deleted is recorded and retried by <see cref="SweepStale"/> on the next start.
    /// </summary>
    public bool DeleteSession(string? sessionDirectory)
    {
        if (string.IsNullOrEmpty(sessionDirectory)) return true;
        var full = Path.GetFullPath(sessionDirectory);
        // Only ever delete our own session folders.
        if (!IsInside(full)) return false;
        if (TryDeleteDirectory(full, attempts: 3)) return true;
        Trace.TraceWarning($"MikanHubDrop: temporary folder archive could not be deleted yet ({Path.GetFileName(full)}); will retry on next start");
        RecordPending(Path.GetFileName(full));
        return false;
    }

    /// <summary>Retries every recorded leftover (regardless of age), then removes sessions older than <paramref name="maxAge"/>.</summary>
    public int SweepStale(TimeSpan maxAge)
    {
        if (!Directory.Exists(_root)) return 0;
        var removed = 0;
        var still = new List<string>();
        lock (_pendingLock)
        {
            if (File.Exists(PendingFile))
            {
                foreach (var name in File.ReadAllLines(PendingFile).Select(l => l.Trim()).Where(l => l.Length > 0).Distinct(StringComparer.OrdinalIgnoreCase))
                {
                    var dir = Path.GetFullPath(Path.Combine(_root, name));
                    if (!IsInside(dir) || !Directory.Exists(dir)) continue;
                    if (TryDeleteDirectory(dir, attempts: 1)) removed++;
                    else still.Add(name);
                }
                try
                {
                    if (still.Count == 0) File.Delete(PendingFile);
                    else File.WriteAllLines(PendingFile, still);
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    Trace.TraceWarning($"MikanHubDrop: could not update pending cleanup list: {ex.Message}");
                }
            }
        }
        foreach (var dir in Directory.EnumerateDirectories(_root))
        {
            var name = Path.GetFileName(dir);
            if (still.Contains(name, StringComparer.OrdinalIgnoreCase)) continue;
            try
            {
                if (DateTime.UtcNow - Directory.GetLastWriteTimeUtc(dir) <= maxAge) continue;
            }
            catch (IOException)
            {
                continue;
            }
            if (TryDeleteDirectory(dir, attempts: 1)) removed++;
            else RecordPending(name);
        }
        return removed;
    }
}

/// <summary>Win32 final-path resolution, used to check where an opened handle really points.</summary>
internal static class NativePaths
{
    private const uint FILE_NAME_NORMALIZED = 0x0;
    private const uint VOLUME_NAME_DOS = 0x0;
    private const uint FILE_READ_ATTRIBUTES = 0x80;
    private const uint FILE_SHARE_ALL = 0x1 | 0x2 | 0x4;
    private const uint OPEN_EXISTING = 3;
    private const uint FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern uint GetFinalPathNameByHandleW(SafeFileHandle hFile, [Out] char[] lpszFilePath, uint cchFilePath, uint dwFlags);

    [StructLayout(LayoutKind.Sequential)]
    private struct ByHandleFileInformation
    {
        public uint FileAttributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastAccessTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWriteTime;
        public uint VolumeSerialNumber;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;
    }

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle hFile, out ByHandleFileInformation info);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string lpFileName, uint dwDesiredAccess, uint dwShareMode, IntPtr lpSecurityAttributes,
        uint dwCreationDisposition, uint dwFlagsAndAttributes, IntPtr hTemplateFile);

    /// <summary>Final path of an open handle without the long-path prefix; null when it cannot be resolved.</summary>
    public static string? FinalPathOfHandle(SafeFileHandle handle)
    {
        if (handle.IsInvalid || handle.IsClosed) return null;
        var buf = new char[1024];
        while (true)
        {
            var n = GetFinalPathNameByHandleW(handle, buf, (uint)buf.Length, FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
            if (n == 0) return null;
            if (n < buf.Length) return StripPrefix(new string(buf, 0, (int)n));
            if (n > 32768) return null;
            buf = new char[n + 1];
        }
    }

    private const uint FILE_SHARE_READ_WRITE = 0x1 | 0x2;
    private const uint FILE_LIST_DIRECTORY = 0x1;

    /// <summary>
    /// Opens a directory handle (FILE_FLAG_BACKUP_SEMANTICS) WITHOUT delete sharing: while it is held the directory
    /// cannot be renamed, moved or deleted. Null when it cannot be opened.
    /// </summary>
    public static SafeFileHandle? OpenDirectory(string path)
    {
        // FILE_LIST_DIRECTORY (a data access) makes the share mode apply; attribute-only opens would not block renames.
        var h = CreateFileW(path, FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES, FILE_SHARE_READ_WRITE, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero);
        if (!h.IsInvalid) return h;
        Trace.TraceWarning($"MikanHubDrop: cannot open folder handle ({new Win32Exception(Marshal.GetLastWin32Error()).Message})");
        h.Dispose();
        return null;
    }

    /// <summary>"volumeSerial:fileIndexHigh:fileIndexLow" of an open handle; null when unavailable.</summary>
    public static string? FileId(SafeFileHandle handle)
    {
        if (handle.IsInvalid || handle.IsClosed || !GetFileInformationByHandle(handle, out var info)) return null;
        return $"{info.VolumeSerialNumber:x8}:{info.FileIndexHigh:x8}:{info.FileIndexLow:x8}";
    }

    /// <summary>Final path of a directory, with every link on the way resolved by the file system.</summary>
    public static string? FinalPathOfDirectory(string path)
    {
        using var h = CreateFileW(path, FILE_READ_ATTRIBUTES, FILE_SHARE_ALL, IntPtr.Zero, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, IntPtr.Zero);
        if (h.IsInvalid)
        {
            Trace.TraceWarning($"MikanHubDrop: cannot open folder handle ({new Win32Exception(Marshal.GetLastWin32Error()).Message})");
            return null;
        }
        return FinalPathOfHandle(h);
    }

    internal static string StripPrefix(string p)
    {
        if (p.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) return @"\\" + p[8..];
        if (p.StartsWith(@"\\?\", StringComparison.Ordinal)) return p[4..];
        return p;
    }
}
