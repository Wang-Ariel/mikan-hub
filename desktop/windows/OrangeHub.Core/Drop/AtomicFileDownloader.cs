using System.Security.Cryptography;
using OrangeHub.Core.Http;

namespace OrangeHub.Core.Drop;

/// <summary>
/// Downloads files via a temporary .part file with dual length verification (Content-Length AND expectedSize),
/// idle + total transfer timeouts, zero-leftover cleanup on any failure/cancellation, reserved Windows device-name
/// sanitization (including multi-extension names like CON.tar.gz), full-path length clamping (<= 240 chars),
/// and atomic collision-safe rename.
/// </summary>
public static class AtomicFileDownloader
{
    public const int MaxSafeFullPathLength = 240;
    public static readonly TimeSpan DefaultIdleReadTimeout = TimeSpan.FromSeconds(30);

    private static readonly HashSet<string> ReservedWindowsNames = new(StringComparer.OrdinalIgnoreCase)
    {
        "CON", "PRN", "AUX", "NUL",
        "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
        "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9"
    };

    public static async Task<string> DownloadToDirectoryAsync(
        OrangeHubHttpClient http,
        string relativeDownloadUrl,
        string destinationDirectory,
        string? suggestedFilename,
        long? expectedSize = null,
        TimeSpan? idleReadTimeout = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(http);
        if (string.IsNullOrWhiteSpace(destinationDirectory))
        {
            throw new ArgumentException("下载目录不能为空", nameof(destinationDirectory));
        }

        Directory.CreateDirectory(destinationDirectory);

        using var totalTransferCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        if (http.TransferTimeout != Timeout.InfiniteTimeSpan && http.TransferTimeout > TimeSpan.Zero)
        {
            totalTransferCts.CancelAfter(http.TransferTimeout);
        }

        var effectiveIdleTimeout = idleReadTimeout ?? DefaultIdleReadTimeout;
        var transferToken = totalTransferCts.Token;

        using var req = http.CreateRequest(HttpMethod.Get, relativeDownloadUrl);
        using var resp = await http.SendAsync(
            req,
            HttpCompletionOption.ResponseHeadersRead,
            timeout: http.DefaultRequestTimeout,
            ct: transferToken).ConfigureAwait(false);

        if (!resp.IsSuccessStatusCode)
        {
            throw await ApiException.FromResponseAsync(resp, transferToken).ConfigureAwait(false);
        }

        var contentLength = resp.Content.Headers.ContentLength;
        if (contentLength is < 0)
        {
            throw new IOException("响应 Content-Length 非法");
        }

        // P1-06: Dual length consistency check — fail immediately before writing if header conflicts with metadata
        if (contentLength.HasValue && expectedSize is > 0 && contentLength.Value != expectedSize.Value)
        {
            throw new IOException(
                $"文件长度冲突：响应 Content-Length ({contentLength.Value} 字节) 与条目声明大小 ({expectedSize.Value} 字节) 不一致");
        }

        var headerFilename = resp.Content.Headers.ContentDisposition?.FileNameStar
                             ?? resp.Content.Headers.ContentDisposition?.FileName?.Trim('"');
        var safeName = SanitizeFilenameForDirectory(
            !string.IsNullOrWhiteSpace(suggestedFilename) ? suggestedFilename : headerFilename,
            destinationDirectory,
            "drop-file.bin");

        var partName = $".{RandomHex(8)}.part";
        var partPath = Path.Combine(destinationDirectory, partName);

        try
        {
            long bytesWritten = 0;
            await using (var remoteStream = await resp.Content.ReadAsStreamAsync(transferToken).ConfigureAwait(false))
            await using (var fileStream = new FileStream(
                partPath,
                FileMode.CreateNew,
                FileAccess.Write,
                FileShare.None,
                bufferSize: 81920,
                useAsync: true))
            {
                var buffer = new byte[81920];
                while (true)
                {
                    var read = await ReadChunkWithIdleTimeoutAsync(remoteStream, buffer, effectiveIdleTimeout, transferToken)
                        .ConfigureAwait(false);
                    if (read == 0) break;

                    await fileStream.WriteAsync(buffer.AsMemory(0, read), transferToken).ConfigureAwait(false);
                    bytesWritten += read;

                    if (contentLength.HasValue && bytesWritten > contentLength.Value)
                    {
                        throw new IOException($"下载字节数超出 Content-Length（预期 {contentLength.Value}，实际已接收 {bytesWritten}）");
                    }

                    if (expectedSize is > 0 && bytesWritten > expectedSize.Value)
                    {
                        throw new IOException($"下载字节数超出条目声明大小（预期 {expectedSize.Value}，实际已接收 {bytesWritten}）");
                    }
                }

                await fileStream.FlushAsync(transferToken).ConfigureAwait(false);
            }

            // Verify BOTH Content-Length (if present) AND expectedSize (if present)
            if (contentLength.HasValue && bytesWritten != contentLength.Value)
            {
                throw new IOException($"文件下载不完整（Content-Length 为 {contentLength.Value} 字节，实际接收 {bytesWritten} 字节）");
            }

            if (expectedSize is > 0 && bytesWritten != expectedSize.Value)
            {
                throw new IOException($"文件长度校验失败（元数据为 {expectedSize.Value} 字节，实际接收 {bytesWritten} 字节）");
            }

            if (bytesWritten == 0 && (contentLength ?? expectedSize ?? 1) != 0)
            {
                throw new IOException("下载的文件为空");
            }

            return MoveAtomicallyToUniquePath(partPath, destinationDirectory, safeName);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested && totalTransferCts.IsCancellationRequested)
        {
            DeleteQuietly(partPath);
            throw new TimeoutException("文件下载超过总传输时限，已自动清理临时文件");
        }
        catch
        {
            DeleteQuietly(partPath);
            throw;
        }
    }

    public static string SanitizeFilename(string? rawName, string fallback = "drop-file.bin") =>
        SanitizeFilenameCore(rawName, maxNameLength: 160, fallback);

    public static string SanitizeFilenameForDirectory(
        string? rawName,
        string destinationDirectory,
        string fallback = "drop-file.bin",
        int maxFullPathLength = MaxSafeFullPathLength)
    {
        var fullDir = Path.GetFullPath(destinationDirectory).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var rawAvailable = maxFullPathLength - fullDir.Length - 1;
        // Reserve space for duplicate numbering suffix like " (999)" when room permits; never exceed maxFullPathLength
        const int collisionReserve = 8;
        if (rawAvailable < 8)
        {
            throw new PathTooLongException(
                $"目标下载目录路径过长（{fullDir.Length} 字符），无法在 {maxFullPathLength} 字符上限内安全保存文件，请更换较短的下载目录。");
        }

        var preferred = rawAvailable - collisionReserve;
        var maxNameLen = Math.Min(160, preferred >= 8 ? preferred : rawAvailable);
        return SanitizeFilenameCore(rawName, maxNameLen, fallback);
    }

    private static string SanitizeFilenameCore(string? rawName, int maxNameLength, string fallback)
    {
        var name = (rawName ?? string.Empty).Trim();
        if (!string.IsNullOrEmpty(name))
        {
            var lastSlash = Math.Max(name.LastIndexOf('/'), name.LastIndexOf('\\'));
            if (lastSlash >= 0)
            {
                name = name[(lastSlash + 1)..];
            }
        }

        var invalid = Path.GetInvalidFileNameChars();
        var chars = new char[name.Length];
        var len = 0;
        foreach (var ch in name)
        {
            if (ch < 0x20 || ch == 0x7f) continue;
            chars[len++] = Array.IndexOf(invalid, ch) >= 0 ? '_' : ch;
        }

        name = new string(chars, 0, len).Trim(' ', '.');
        if (string.IsNullOrWhiteSpace(name))
        {
            name = fallback;
        }

        // P2-03: Check reserved Windows device names against segment BEFORE THE FIRST DOT (e.g. CON.tar.gz)
        var firstDot = name.IndexOf('.');
        var beforeFirstDot = (firstDot >= 0 ? name[..firstDot] : name).TrimEnd(' ');
        if (ReservedWindowsNames.Contains(beforeFirstDot))
        {
            name = "_" + name;
        }

        if (name.Length > maxNameLength)
        {
            var ext = Path.GetExtension(name);
            var safeExt = ext.Length <= Math.Min(20, maxNameLength - 1) ? ext : string.Empty;
            var stem = name[..(name.Length - safeExt.Length)];
            var maxStem = Math.Max(1, maxNameLength - safeExt.Length);
            name = stem[..Math.Min(stem.Length, maxStem)].TrimEnd(' ', '.') + safeExt;
            if (string.IsNullOrWhiteSpace(name) || name == safeExt)
            {
                name = "file" + safeExt;
            }
        }

        return name;
    }

    private static async Task<int> ReadChunkWithIdleTimeoutAsync(
        Stream stream,
        byte[] buffer,
        TimeSpan idleTimeout,
        CancellationToken outerToken)
    {
        if (idleTimeout == Timeout.InfiniteTimeSpan || idleTimeout <= TimeSpan.Zero)
        {
            return await stream.ReadAsync(buffer, outerToken).ConfigureAwait(false);
        }

        using var idleCts = CancellationTokenSource.CreateLinkedTokenSource(outerToken);
        idleCts.CancelAfter(idleTimeout);
        try
        {
            return await stream.ReadAsync(buffer, idleCts.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!outerToken.IsCancellationRequested)
        {
            throw new TimeoutException($"文件下载接收数据超时（超过 {idleTimeout.TotalSeconds:F0} 秒无响应），已中止并清理临时文件");
        }
    }

    internal static string MoveAtomicallyToUniquePath(string partPath, string directory, string safeName)
    {
        var stem = Path.GetFileNameWithoutExtension(safeName);
        var ext = Path.GetExtension(safeName);

        for (var index = 0; index < 10_000; index++)
        {
            var candidateName = index == 0 ? safeName : $"{stem} ({index}){ext}";
            var candidatePath = Path.Combine(directory, candidateName);
            if (File.Exists(candidatePath))
            {
                continue;
            }

            try
            {
                File.Move(partPath, candidatePath, overwrite: false);
                return candidatePath;
            }
            catch (IOException) when (File.Exists(candidatePath))
            {
                // Lost race against another writer; try next index
            }
        }

        var fallbackPath = Path.Combine(directory, $"{stem}-{RandomHex(4)}{ext}");
        File.Move(partPath, fallbackPath, overwrite: false);
        return fallbackPath;
    }

    private static string RandomHex(int byteCount)
    {
        Span<byte> buf = stackalloc byte[byteCount];
        RandomNumberGenerator.Fill(buf);
        return Convert.ToHexString(buf).ToLowerInvariant();
    }

    private static void DeleteQuietly(string path)
    {
        try
        {
            if (File.Exists(path))
            {
                File.Delete(path);
            }
        }
        catch
        {
            // Best-effort temp cleanup
        }
    }
}
