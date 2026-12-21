using System.Text.Json;

namespace OrangeHub.Core.Config;

public enum ConfigLoadStatus
{
    Loaded,
    NotFound,
    Corrupted
}

public sealed record ConfigLoadResult(
    ConfigLoadStatus Status,
    AppConfig Config,
    string? WarningMessage = null
);

public interface IConfigStore
{
    AppConfig Load();
    ConfigLoadResult LoadDetailed();
    void Save(AppConfig config);
}

public sealed class JsonConfigStore : IConfigStore
{
    private static readonly JsonSerializerOptions JsonOptions = new()
    {
        WriteIndented = true,
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase
    };

    private readonly string _configPath;
    private readonly object _sync = new();

    public JsonConfigStore(string? baseDirectory = null)
    {
        var dir = string.IsNullOrWhiteSpace(baseDirectory)
            ? GetDefaultDataDirectory()
            : baseDirectory;
        _configPath = Path.Combine(dir, "config.json");
    }

    public string ConfigPath => _configPath;

    public static string GetDefaultDataDirectory()
    {
        var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        return Path.Combine(localAppData, "OrangeHub");
    }

    public AppConfig Load() => LoadDetailed().Config;

    public ConfigLoadResult LoadDetailed()
    {
        lock (_sync)
        {
            if (!File.Exists(_configPath))
            {
                var fresh = new AppConfig();
                fresh.EnsureDefaults();
                return new ConfigLoadResult(ConfigLoadStatus.NotFound, fresh);
            }

            try
            {
                var json = File.ReadAllText(_configPath);
                var config = JsonSerializer.Deserialize<AppConfig>(json, JsonOptions);
                if (config is null)
                {
                    return HandleCorruptedLocked("配置文件为空或格式无效，已恢复默认配置");
                }

                config.EnsureDefaults();
                return new ConfigLoadResult(ConfigLoadStatus.Loaded, config);
            }
            catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException)
            {
                return HandleCorruptedLocked($"读取配置文件失败（{ex.Message}），已备份损坏文件并恢复默认配置");
            }
        }
    }

    public void Save(AppConfig config)
    {
        ArgumentNullException.ThrowIfNull(config);
        config.EnsureDefaults();

        lock (_sync)
        {
            var dir = Path.GetDirectoryName(_configPath)!;
            Directory.CreateDirectory(dir);
            var tmpPath = _configPath + ".tmp";
            var json = JsonSerializer.Serialize(config, JsonOptions);
            File.WriteAllText(tmpPath, json);
            File.Move(tmpPath, _configPath, overwrite: true);
        }
    }

    private ConfigLoadResult HandleCorruptedLocked(string warning)
    {
        try
        {
            var backupPath = _configPath + ".corrupt";
            if (File.Exists(_configPath))
            {
                File.Copy(_configPath, backupPath, overwrite: true);
            }
        }
        catch
        {
            // Best-effort backup of corrupted config before returning defaults
        }

        var fallback = new AppConfig();
        fallback.EnsureDefaults();
        return new ConfigLoadResult(ConfigLoadStatus.Corrupted, fallback, warning);
    }
}
