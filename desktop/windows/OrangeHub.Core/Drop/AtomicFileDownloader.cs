using System.Security.Cryptography;
using OrangeHub.Core.Http;

namespace OrangeHub.Core.Drop;

/// <summary>
/// Downloads files via a temporary .part file, verifies Content-Length / expected byte length,
/// cleans up .part on any failure (zero partial artifacts), and atomically moves into a collision-free filename.
/// </summary>
public static class AtomicFileDownloader
{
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
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(http);
        if (string.IsNullOrWhiteSpace(destinationDirectory))
        {
            throw new ArgumentException("下载目录不能为空", nameof(destinationDirectory));
        }

        Directory.CreateDirectory(destinationDirectory);

        using var req = http.CreateRequest(HttpMethod.Get, relativeDownloadUrl);
        using var resp = await http.SendAsync(
            req,
            HttpCompletionOption.ResponseHeadersRead,
            timeout: http.TransferTimeout,
            ct: ct).ConfigureAwait(false);

        if (!resp.IsSuccessStatusCode)
        {
            throw await ApiException.FromResponseAsync(resp, ct).ConfigureAwait(false);
        }

        var headerFilename = resp.Content.Headers.ContentDisposition?.FileNameStar
                             ?? resp.Content.Headers.ContentDisposition?.FileName?.Trim('"');
        var safeName = SanitizeFilename(
            !string.IsNullOrWhiteSpace(suggestedFilename) ? suggestedFilename : headerFilename,
            "drop-file.bin");

        var contentLength = resp.Content.Headers.ContentLength;
        if (contentLength is < 0)
        {
            throw new IOException("响应 Content-Length 非法");
        }

        var partName = $".{safeName}.{RandomHex(4)}.part";
        var partPath = Path.Combine(destinationDirectory, partName);

        try
        {
            long bytesWritten = 0;
            await using (var remoteStream = await resp.Content.ReadAsStreamAsync(ct).ConfigureAwait(false))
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
                    var read = await remoteStream.ReadAsync(buffer, ct).ConfigureAwait(false);
                    if (read == 0) break;
                    await fileStream.WriteAsync(buffer.AsMemory(0, read), ct).ConfigureAwait(false);
                    bytesWritten += read;

                    if (contentLength.HasValue && bytesWritten > contentLength.Value)
                    {
                        throw new IOException($"下载字节数超出 Content-Length（预期 {contentLength.Value}，实际已接收 {bytesWritten}）");
                    }
                }

                await fileStream.FlushAsync(ct).ConfigureAwait(false);
            }

            if (contentLength.HasValue && bytesWritten != contentLength.Value)
            {
                throw new IOException($"文件下载不完整（预期 {contentLength.Value} 字节，实际 {bytesWritten} 字节）");
            }

            if (!contentLength.HasValue && expectedSize is > 0 && bytesWritten != expectedSize.Value)
            {
                throw new IOException($"文件长度校验失败（预期 {expectedSize.Value} 字节，实际 {bytesWritten} 字节）");
            }

            if (bytesWritten == 0 && (contentLength ?? expectedSize ?? 1) != 0)
            {
                throw new IOException("下载的文件为空");
            }

            return MoveAtomicallyToUniquePath(partPath, destinationDirectory, safeName);
        }
        catch
        {
            DeleteQuietly(partPath);
            throw;
        }
    }

    public static string SanitizeFilename(string? rawName, string fallback = "drop-file.bin")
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

        var stem = Path.GetFileNameWithoutExtension(name);
        var ext = Path.GetExtension(name);
        if (ReservedWindowsNames.Contains(stem))
        {
            stem = "_" + stem;
            name = stem + ext;
        }

        if (name.Length > 160)
        {
            var safeExt = ext.Length <= 20 ? ext : ext[..20];
            var maxStem = Math.Max(1, 160 - safeExt.Length);
            name = stem[..Math.Min(stem.Length, maxStem)] + safeExt;
        }

        return name;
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
            // Ignore cleanup failure
        }
    }
}
