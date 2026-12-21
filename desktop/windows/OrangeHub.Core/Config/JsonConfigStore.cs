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
    string? WarningMessage = null,
    bool BackupSucceeded = false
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
    private ConfigLoadStatus _lastLoadStatus = ConfigLoadStatus.NotFound;
    private string? _lastLoadWarning;

    public JsonConfigStore(string? baseDirectory = null)
    {
        var dir = string.IsNullOrWhiteSpace(baseDirectory)
            ? GetDefaultDataDirectory()
            : baseDirectory;
        _configPath = Path.Combine(dir, "config.json");
    }

    public string ConfigPath => _configPath;

    public ConfigLoadStatus LastLoadStatus
    {
        get { lock (_sync) return _lastLoadStatus; }
    }

    public string? LastLoadWarning
    {
        get { lock (_sync) return _lastLoadWarning; }
    }

    public event Action<string>? LoadWarning;

    public AppConfig Load() => LoadDetailed().Config;

    public static string GetDefaultDataDirectory()
    {
        var localAppData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        return Path.Combine(localAppData, "OrangeHub");
    }

    public ConfigLoadResult LoadDetailed()
    {
        ConfigLoadResult result;
        lock (_sync)
        {
            if (!File.Exists(_configPath))
            {
                var fresh = new AppConfig();
                fresh.EnsureDefaults();
                _lastLoadStatus = ConfigLoadStatus.NotFound;
                _lastLoadWarning = null;
                return new ConfigLoadResult(ConfigLoadStatus.NotFound, fresh);
            }

            try
            {
                var json = File.ReadAllText(_configPath);
                var config = JsonSerializer.Deserialize<AppConfig>(json, JsonOptions);
                if (config is null)
                {
                    result = HandleCorruptedLocked("配置文件为空或格式无效");
                }
                else
                {
                    config.EnsureDefaults();
                    _lastLoadStatus = ConfigLoadStatus.Loaded;
                    _lastLoadWarning = null;
                    return new ConfigLoadResult(ConfigLoadStatus.Loaded, config);
                }
            }
            catch (Exception ex) when (ex is JsonException or IOException or UnauthorizedAccessException)
            {
                result = HandleCorruptedLocked($"读取配置文件失败（{ex.Message}）");
            }
        }

        if (!string.IsNullOrWhiteSpace(result.WarningMessage))
        {
            LoadWarning?.Invoke(result.WarningMessage);
        }

        return result;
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

    private ConfigLoadResult HandleCorruptedLocked(string reason)
    {
        var backupPath = _configPath + ".corrupt";
        bool backupSucceeded = false;
        string warning;

        try
        {
            if (File.Exists(_configPath))
            {
                File.Copy(_configPath, backupPath, overwrite: true);
                backupSucceeded = true;
                warning = $"{reason}，已将损坏文件备份至 config.json.corrupt 并恢复默认配置";
            }
            else
            {
                warning = $"{reason}，源文件已不存在，已恢复默认配置";
            }
        }
        catch (Exception backupEx)
        {
            backupSucceeded = false;
            warning = $"{reason}，且备份损坏文件失败（{backupEx.Message}），已暂用默认配置";
        }

        var fallback = new AppConfig();
        fallback.EnsureDefaults();
        _lastLoadStatus = ConfigLoadStatus.Corrupted;
        _lastLoadWarning = warning;
        return new ConfigLoadResult(ConfigLoadStatus.Corrupted, fallback, warning, backupSucceeded);
    }
}
