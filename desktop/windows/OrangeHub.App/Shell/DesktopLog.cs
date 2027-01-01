using System.IO;
using System.Text;

namespace OrangeHub.App.Shell;

/// <summary>
/// Minimal append-only log for the desktop shell (one file per day under the logs directory).
/// Never write cookie values or tokens here. A failed write is reported once through <see cref="WriteFailed"/>.
/// </summary>
public sealed class DesktopLog
{
    private readonly string _directory;
    private readonly object _sync = new();
    private bool _failureReported;

    public DesktopLog(string directory)
    {
        _directory = directory ?? throw new ArgumentNullException(nameof(directory));
    }

    public string Directory => _directory;

    public string CurrentFilePath => Path.Combine(_directory, $"mikanhub-{DateTime.Now:yyyyMMdd}.log");

    public event Action<string>? WriteFailed;

    public void Info(string message) => Write("INFO", message);

    public void Warn(string message) => Write("WARN", message);

    public void Error(string message, Exception? ex = null) =>
        Write("ERROR", ex is null ? message : $"{message} | {ex.GetType().Name}: {ex.Message}");

    private void Write(string level, string message)
    {
        var line = $"{DateTimeOffset.Now:yyyy-MM-dd HH:mm:ss.fff zzz} [{level}] {message}{Environment.NewLine}";
        string? failure = null;
        lock (_sync)
        {
            try
            {
                System.IO.Directory.CreateDirectory(_directory);
                File.AppendAllText(CurrentFilePath, line, Encoding.UTF8);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                if (!_failureReported)
                {
                    _failureReported = true;
                    failure = $"无法写入日志目录：{ex.Message}";
                }
            }
        }

        if (failure is not null)
        {
            WriteFailed?.Invoke(failure);
        }
    }
}
