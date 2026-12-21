using System.Runtime.Versioning;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using OrangeHub.Core.Config;

namespace OrangeHub.Core.Security;

[SupportedOSPlatform("windows")]
public sealed class DpapiSessionStore : ISessionStore
{
    private static readonly byte[] Entropy = Encoding.UTF8.GetBytes("OrangeHub.Desktop.Session.v1");
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    private readonly string _filePath;
    private readonly object _sync = new();

    public DpapiSessionStore(string? baseDirectory = null)
    {
        var dir = string.IsNullOrWhiteSpace(baseDirectory)
            ? JsonConfigStore.GetDefaultDataDirectory()
            : baseDirectory;
        _filePath = Path.Combine(dir, "session.dpapi");
    }

    public string FilePath => _filePath;

    public StoredSession? Load() => LoadDetailed().Session;

    public SessionLoadResult LoadDetailed()
    {
        lock (_sync)
        {
            if (!File.Exists(_filePath))
            {
                return new SessionLoadResult(SessionLoadStatus.NotFound, null);
            }

            try
            {
                var protectedBytes = File.ReadAllBytes(_filePath);
                if (protectedBytes.Length == 0)
                {
                    return new SessionLoadResult(
                        SessionLoadStatus.CorruptedOrUnreadable,
                        null,
                        "本地加密登录文件为空，请重新登录。");
                }

                var plainBytes = ProtectedData.Unprotect(protectedBytes, Entropy, DataProtectionScope.CurrentUser);
                var json = Encoding.UTF8.GetString(plainBytes);
                var session = JsonSerializer.Deserialize<StoredSession>(json, JsonOptions);
                if (session is null || string.IsNullOrWhiteSpace(session.ServerUrl))
                {
                    return new SessionLoadResult(
                        SessionLoadStatus.CorruptedOrUnreadable,
                        null,
                        "本地登录状态内容损坏，请重新登录。");
                }

                return new SessionLoadResult(SessionLoadStatus.Loaded, session);
            }
            catch (CryptographicException ex)
            {
                return new SessionLoadResult(
                    SessionLoadStatus.CorruptedOrUnreadable,
                    null,
                    $"无法解密本地登录状态（文件已损坏或非当前 Windows 账户加密：{ex.Message}），请重新登录。");
            }
            catch (JsonException ex)
            {
                return new SessionLoadResult(
                    SessionLoadStatus.CorruptedOrUnreadable,
                    null,
                    $"本地登录状态格式损坏（{ex.Message}），请重新登录。");
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                return new SessionLoadResult(
                    SessionLoadStatus.CorruptedOrUnreadable,
                    null,
                    $"无法读取本地登录文件（{ex.Message}），请检查文件权限或重新登录。");
            }
        }
    }

    public void Save(StoredSession session)
    {
        ArgumentNullException.ThrowIfNull(session);

        lock (_sync)
        {
            var dir = Path.GetDirectoryName(_filePath)!;
            Directory.CreateDirectory(dir);

            var json = JsonSerializer.Serialize(session, JsonOptions);
            var plainBytes = Encoding.UTF8.GetBytes(json);
            var protectedBytes = ProtectedData.Protect(plainBytes, Entropy, DataProtectionScope.CurrentUser);

            var tmpPath = _filePath + ".tmp";
            File.WriteAllBytes(tmpPath, protectedBytes);
            File.Move(tmpPath, _filePath, overwrite: true);
        }
    }

    public void Clear()
    {
        lock (_sync)
        {
            if (!File.Exists(_filePath))
            {
                return;
            }

            // Do NOT swallow IOException / UnauthorizedAccessException so logout never falsely reports cleared
            File.Delete(_filePath);
        }
    }
}
