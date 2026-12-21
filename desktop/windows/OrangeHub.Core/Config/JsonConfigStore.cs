using System.Text.Json;

namespace OrangeHub.Core.Config;

public interface IConfigStore
{
    AppConfig Load();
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

    public AppConfig Load()
    {
        lock (_sync)
        {
            AppConfig? config = null;
            if (File.Exists(_configPath))
            {
                try
                {
                    var json = File.ReadAllText(_configPath);
                    config = JsonSerializer.Deserialize<AppConfig>(json, JsonOptions);
                }
                catch
                {
                    config = null;
                }
            }

            config ??= new AppConfig();
            config.EnsureDefaults();
            return config;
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
}
