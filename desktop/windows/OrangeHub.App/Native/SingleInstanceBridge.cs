using System.IO;
using System.IO.Pipes;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace OrangeHub.App.Native;

public sealed record IpcCommand(string Action, string[] Paths);

/// <summary>
/// Enforces single tray instance per Windows user and forwards right-click "发送到 -> 小橘传书"
/// file arguments directly to the running instance via a user-scoped Named Pipe.
/// </summary>
public sealed class SingleInstanceBridge : IDisposable
{
    private readonly string _pipeName;
    private readonly Mutex _mutex;
    private readonly bool _isPrimary;
    private readonly CancellationTokenSource _cts = new();
    private bool _disposed;

    public bool IsPrimaryInstance => _isPrimary;
    public event Action<IpcCommand>? CommandReceived;

    public SingleInstanceBridge(string nameSuffix = "")
    {
        var userHash = ComputeUserHash();
        _pipeName = $"OrangeHub.Drop.Ipc.{userHash}{nameSuffix}";
        _mutex = new Mutex(initiallyOwned: true, name: $"Local\\OrangeHub.Drop.SingleInstance.{userHash}{nameSuffix}", out _isPrimary);
    }

    public void StartListening()
    {
        if (!_isPrimary) return;
        _ = Task.Run(() => ListenLoopAsync(_cts.Token), CancellationToken.None);
    }

    public bool TryForwardToPrimary(IpcCommand command, int timeoutMs = 1500)
    {
        try
        {
            using var client = new NamedPipeClientStream(".", _pipeName, PipeDirection.Out, PipeOptions.CurrentUserOnly);
            client.Connect(timeoutMs);
            var json = JsonSerializer.Serialize(command);
            var bytes = Encoding.UTF8.GetBytes(json);
            client.Write(bytes, 0, bytes.Length);
            client.Flush();
            return true;
        }
        catch
        {
            return false;
        }
    }

    private async Task ListenLoopAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                await using var server = new NamedPipeServerStream(
                    _pipeName,
                    PipeDirection.In,
                    maxNumberOfServerInstances: 4,
                    PipeTransmissionMode.Byte,
                    PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);

                await server.WaitForConnectionAsync(ct).ConfigureAwait(false);
                using var reader = new StreamReader(server, Encoding.UTF8);
                var json = await reader.ReadToEndAsync(ct).ConfigureAwait(false);
                if (!string.IsNullOrWhiteSpace(json))
                {
                    var cmd = JsonSerializer.Deserialize<IpcCommand>(json);
                    if (cmd is not null)
                    {
                        CommandReceived?.Invoke(cmd);
                    }
                }
            }
            catch (OperationCanceledException)
            {
                return;
            }
            catch
            {
                await Task.Delay(200, ct).ConfigureAwait(false);
            }
        }
    }

    private static string ComputeUserHash()
    {
        var identity = $"{Environment.UserDomainName}\\{Environment.UserName}";
        var hash = SHA256.HashData(Encoding.UTF8.GetBytes(identity));
        return Convert.ToHexString(hash[..8]).ToLowerInvariant();
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        try { _cts.Cancel(); } catch { }
        _cts.Dispose();
        if (_isPrimary)
        {
            try { _mutex.ReleaseMutex(); } catch { }
        }
        _mutex.Dispose();
    }
}
