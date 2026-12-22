namespace OrangeHub.Core.Drop;

public sealed record FailedFileSend(string FilePath, string ErrorMessage);

public sealed record MultiFileSendResult(
    IReadOnlyList<string> SucceededFiles,
    IReadOnlyList<FailedFileSend> FailedFiles,
    IReadOnlyList<string> RemainingUnsentFiles,
    bool Cancelled
)
{
    public bool AllSucceeded => !Cancelled && FailedFiles.Count == 0 && RemainingUnsentFiles.Count == 0;

    public string BuildSummaryMessage()
    {
        if (AllSucceeded)
        {
            return $"已全部发送成功（共 {SucceededFiles.Count} 个文件）";
        }

        if (Cancelled)
        {
            return $"已取消发送：已成功 {SucceededFiles.Count} 个，未发送 {RemainingUnsentFiles.Count} 个。";
        }

        var failedNames = string.Join("、", FailedFiles.Select(f => Path.GetFileName(f.FilePath)));
        return $"已成功 {SucceededFiles.Count} 个，失败 {FailedFiles.Count} 个（{failedNames}）；再次点击目标将仅重发未成功文件。";
    }
}

/// <summary>
/// Executes multi-file drop batches sequentially with explicit partial-success tracking and cancellation,
/// ensuring retries only resend failed/unsent files instead of duplicating already-delivered items.
/// </summary>
public static class MultiFileSendBatch
{
    public static async Task<MultiFileSendResult> SendFilesAsync(
        IReadOnlyList<string> filePaths,
        Func<string, CancellationToken, Task> sendSingleAsync,
        Action<int, int, string>? onProgress = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(filePaths);
        ArgumentNullException.ThrowIfNull(sendSingleAsync);

        var succeeded = new List<string>();
        var failed = new List<FailedFileSend>();
        var remaining = new List<string>();

        for (var i = 0; i < filePaths.Count; i++)
        {
            var path = filePaths[i];
            if (ct.IsCancellationRequested)
            {
                for (var j = i; j < filePaths.Count; j++) remaining.Add(filePaths[j]);
                return new MultiFileSendResult(succeeded, failed, remaining, Cancelled: true);
            }

            try
            {
                onProgress?.Invoke(i + 1, filePaths.Count, Path.GetFileName(path));
            }
            catch
            {
                // UI progress callback failure must never interrupt batch delivery or corrupt remaining state
            }
            try
            {
                await sendSingleAsync(path, ct).ConfigureAwait(false);
                succeeded.Add(path);
            }
            catch (OperationCanceledException)
            {
                // Any cancellation source (caller CTS, form close, or coordinator Stop/Logout) must immediately abort remaining files
                for (var j = i; j < filePaths.Count; j++) remaining.Add(filePaths[j]);
                return new MultiFileSendResult(succeeded, failed, remaining, Cancelled: true);
            }
            catch (Exception ex)
            {
                failed.Add(new FailedFileSend(path, ex.Message));
                remaining.Add(path);
            }
        }

        return new MultiFileSendResult(succeeded, failed, remaining, Cancelled: false);
    }
}
