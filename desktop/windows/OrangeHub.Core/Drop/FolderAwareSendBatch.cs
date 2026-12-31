namespace OrangeHub.Core.Drop;

/// <summary>Preview of one folder in the picker: name, file count, raw size, or why it cannot be sent.</summary>
public sealed record FolderPreview(string FolderPath, string RootName, int FileCount, long RawBytes, int ProblemCount, string? BlockMessage)
{
    public string ZipFileName => RootName + ".zip";

    public bool IsBlocked => BlockMessage is not null;

    /// <summary>"「旅行相册」7 个文件 · 5.4 KB → 旅行相册.zip"（有跳过的条目时注明，发送前还会再确认）.</summary>
    public string Summary => IsBlocked
        ? BlockMessage!
        : $"「{RootName}」{FileCount} 个文件 · {FolderZipPackager.FormatSize(RawBytes)} → {ZipFileName}" +
          (ProblemCount > 0 ? $"（{ProblemCount} 项无法打包，发送前确认）" : string.Empty);

    public static FolderPreview From(FolderScanResult scan) =>
        new(scan.FolderPath, scan.RootName, scan.Files.Count, scan.RawBytes, scan.Problems.Count, scan.DisplayBlockMessage);
}

/// <summary>Result of a mixed files + folders send; remaining paths are the ORIGINAL paths (folders, not temp zips).</summary>
public sealed record FolderAwareSendResult(
    MultiFileSendResult Batch,
    IReadOnlyList<string> RemainingOriginalPaths,
    IReadOnlyList<FolderPackResult> PackedFolders,
    bool DeclinedByUser)
{
    public bool AllSucceeded => !DeclinedByUser && Batch.AllSucceeded;

    public string BuildSummaryMessage()
    {
        if (DeclinedByUser) return "已取消：没有发送任何内容。";
        var msg = Batch.BuildSummaryMessage();
        return PackedFolders.Count > 0 && Batch.AllSucceeded
            ? $"{msg}，其中 {PackedFolders.Count} 个文件夹已打包为 .zip"
            : msg;
    }
}

/// <summary>
/// Sends a mix of files and folders: every folder is scanned and packed into a temporary "&lt;folder&gt;.zip" FIRST
/// (so a blocked or failing folder means nothing is sent), skipped entries are confirmed once by the user, then the
/// files and archives go through <see cref="MultiFileSendBatch"/>. Temporary archives are always deleted afterwards
/// (success, failure, cancellation).
/// </summary>
public static class FolderAwareSendBatch
{
    public static bool IsFolder(string path) => Directory.Exists(path) && !File.Exists(path);

    public static async Task<FolderAwareSendResult> SendAsync(
        IReadOnlyList<string> paths,
        Func<string, CancellationToken, Task> sendSingleAsync,
        Func<string, CancellationToken, Task<bool>> confirmSkippedAsync,
        FolderPackTempStore tempStore,
        Action<string>? onStatus = null,
        FolderPackLimits? limits = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(paths);
        ArgumentNullException.ThrowIfNull(sendSingleAsync);
        ArgumentNullException.ThrowIfNull(confirmSkippedAsync);
        ArgumentNullException.ThrowIfNull(tempStore);

        void Status(string s)
        {
            try { onStatus?.Invoke(s); } catch { /* UI callbacks must never break the batch */ }
        }

        // A path that no longer exists (or cannot be reached) is reported as a failed item, never dropped silently.
        var sendChecked = new Func<string, CancellationToken, Task>((path, token) =>
            File.Exists(path) ? sendSingleAsync(path, token) : throw new FileNotFoundException("找不到或无法访问", path));

        var folders = paths.Where(IsFolder).ToList();
        if (folders.Count == 0)
        {
            var plain = await MultiFileSendBatch.SendFilesAsync(paths, sendChecked,
                (i, n, name) => Status($"正在发送 ({i}/{n})：{name}"), ct).ConfigureAwait(false);
            return new FolderAwareSendResult(plain, plain.RemainingUnsentFiles, Array.Empty<FolderPackResult>(), DeclinedByUser: false);
        }

        string? session = null;
        try
        {
            session = tempStore.CreateSessionDirectory();
            var packed = new List<FolderPackResult>();
            var zipToFolder = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var folder in folders)
            {
                ct.ThrowIfCancellationRequested();
                Status($"正在检查文件夹「{Path.GetFileName(folder.TrimEnd('\\', '/'))}」…");
                var scan = await Task.Run(() => FolderZipPackager.Scan(folder, limits, ct), ct).ConfigureAwait(false);
                if (scan.IsBlocked) throw new FolderPackException(scan.DisplayBlockMessage + NothingSentTail(paths));
                var zipPath = FolderPackTempStore.ZipPathFor(session, scan.RootName);
                var progress = new InlineProgress(p => Status($"正在打包「{scan.RootName}」 {p.Done}/{p.Total}…"));
                FolderPackResult result;
                try
                {
                    result = await Task.Run(() => FolderZipPackager.Pack(scan, zipPath, limits, progress, ct), ct).ConfigureAwait(false);
                }
                catch (FolderPackException ex)
                {
                    throw new FolderPackException($"文件夹「{scan.RootName}」{ex.Message}{NothingSentTail(paths)}", ex);
                }
                packed.Add(result);
                zipToFolder[zipPath] = folder;
            }

            var problems = packed.Where(p => p.Problems.Count > 0).ToList();
            if (problems.Count > 0)
            {
                var lines = problems.Select(p => $"「{p.RootName}」有 {p.Problems.Count} 项无法打包：{FolderZipPackager.DescribeProblems(p.Problems)}");
                var question = string.Join("\n", lines) + "\n\n这些条目不会发送。仍然发送其余内容吗？";
                var go = await confirmSkippedAsync(question, ct).ConfigureAwait(false);
                // Closing the picker / logging out while the question is open cancels the batch; temp zips are removed below.
                ct.ThrowIfCancellationRequested();
                if (!go)
                {
                    var none = new MultiFileSendResult(Array.Empty<string>(), Array.Empty<FailedFileSend>(), paths.ToList(), Cancelled: true);
                    return new FolderAwareSendResult(none, paths.ToList(), packed, DeclinedByUser: true);
                }
            }

            var actual = paths.Select(p => IsFolder(p) ? packed[folders.IndexOf(p)].ZipPath : p).ToList();
            var batch = await MultiFileSendBatch.SendFilesAsync(actual, sendChecked,
                (i, n, name) => Status($"正在发送 ({i}/{n})：{name}"), ct).ConfigureAwait(false);
            var remaining = batch.RemainingUnsentFiles.Select(p => zipToFolder.TryGetValue(p, out var f) ? f : p).ToList();
            return new FolderAwareSendResult(batch, remaining, packed, DeclinedByUser: false);
        }
        finally
        {
            tempStore.DeleteSession(session);
        }
    }

    /// <summary>With several items it must be clear that none of them went out.</summary>
    private static string NothingSentTail(IReadOnlyList<string> paths) => paths.Count > 1 ? "；本次未发送任何内容" : string.Empty;

    /// <summary>Synchronous IProgress (Progress&lt;T&gt; would post to a captured context we do not want here).</summary>
    private sealed class InlineProgress : IProgress<(int Done, int Total)>
    {
        private readonly Action<(int Done, int Total)> _report;

        public InlineProgress(Action<(int Done, int Total)> report) => _report = report;

        public void Report((int Done, int Total) value) => _report(value);
    }
}
