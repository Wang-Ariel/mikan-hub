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

    public StoredSession? Load()
    {
        lock (_sync)
        {
            if (!File.Exists(_filePath))
            {
                return null;
            }

            try
            {
                var protectedBytes = File.ReadAllBytes(_filePath);
                if (protectedBytes.Length == 0)
                {
                    return null;
                }

                var plainBytes = ProtectedData.Unprotect(protectedBytes, Entropy, DataProtectionScope.CurrentUser);
                var json = Encoding.UTF8.GetString(plainBytes);
                return JsonSerializer.Deserialize<StoredSession>(json, JsonOptions);
            }
            catch (CryptographicException)
            {
                return null;
            }
            catch (JsonException)
            {
                return null;
            }
            catch (IOException)
            {
                return null;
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
            if (File.Exists(_filePath))
            {
                try
                {
                    File.Delete(_filePath);
                }
                catch (IOException)
                {
                    // Best-effort cleanup
                }
            }
        }
    }
}
