using System.IO;
using System.Text.Json;
using OrangeHub.App.Native;
using OrangeHub.App.UI;
using OrangeHub.Core.Config;
using OrangeHub.Core.Http;
using OrangeHub.Core.Shell;

namespace OrangeHub.App.Shell;

/// <summary>
/// Test-only hooks for the desktop E2E (MIKANHUB_TEST_E2E_HOOKS=1 with an isolated data directory).
/// A second instance forwards `--e2e &lt;action&gt; ...`; every action drives the same handlers as a real
/// user (tray menu items, double-click) or only reads state. Results go to &lt;data dir&gt;\e2e\&lt;name&gt;.
/// </summary>
internal sealed class E2eTestHooks
{
    private static readonly JsonSerializerOptions JsonOptions = new() { WriteIndented = true };

    private readonly TrayApplicationController _tray;
    private readonly WebView2MainForm _mainWindow;
    private readonly OrangeHubHttpClient _http;
    private readonly DesktopDataLocation _dataLocation;
    private readonly DesktopLog _log;

    public E2eTestHooks(
        TrayApplicationController tray,
        WebView2MainForm mainWindow,
        OrangeHubHttpClient http,
        DesktopDataLocation dataLocation,
        DesktopLog log)
    {
        _tray = tray;
        _mainWindow = mainWindow;
        _http = http;
        _dataLocation = dataLocation;
        _log = log;
    }

    /// <summary>Called on the IPC thread; the work runs on the UI thread.</summary>
    public void Handle(IpcCommand ipc)
    {
        if (!WebShellE2eCommand.TryParse(ipc.Paths, out var command) || command is null)
        {
            _log.Warn("[test] Rejected malformed e2e command.");
            return;
        }

        _log.Info($"[test] e2e hook: {command.Action} {command.OutputName}");
        _mainWindow.BeginInvoke(new Action(async () =>
        {
            try
            {
                await RunAsync(command);
            }
            catch (Exception ex)
            {
                _log.Error($"[test] e2e hook {command.Action} failed", ex);
                if (command.OutputName is { } name)
                {
                    Write(name, new { error = $"{ex.GetType().Name}: {ex.Message}" });
                }
            }
        }));
    }

    private async Task RunAsync(WebShellE2eCommand command)
    {
        switch (command.Action)
        {
            case WebShellE2eAction.TrayClick:
                if (!_tray.E2eClickMenuItem(command.Argument!))
                {
                    _log.Warn($"[test] Tray menu item not found: {command.Argument}");
                }

                break;
            case WebShellE2eAction.TrayDoubleClick:
                _tray.E2eDoubleClick();
                break;
            case WebShellE2eAction.LoginClick:
                if (!_tray.E2eClickLogin())
                {
                    _log.Warn("[test] No login window is open.");
                }

                break;
            case WebShellE2eAction.PickerClick:
                if (!_tray.E2eClickPickerTarget(command.Argument!))
                {
                    _log.Warn($"[test] No 小橘传书 target card titled {command.Argument}.");
                }

                break;
            case WebShellE2eAction.TrayMenuShow:
                _tray.E2eShowMenu();
                break;
            case WebShellE2eAction.TrayMenuHide:
                _tray.E2eHideMenu();
                break;
            case WebShellE2eAction.State:
                Write(command.OutputName!, Snapshot());
                break;
            case WebShellE2eAction.Eval:
                var resultJson = await _mainWindow.E2eEvalAsync(command.Argument!);
                Write(command.OutputName!, new { result = JsonDocument.Parse(resultJson).RootElement });
                break;
            case WebShellE2eAction.Click:
                var xy = command.Argument!.Split(',');
                await _mainWindow.E2eClickAsync(
                    double.Parse(xy[0], System.Globalization.CultureInfo.InvariantCulture),
                    double.Parse(xy[1], System.Globalization.CultureInfo.InvariantCulture));
                break;
            case WebShellE2eAction.CaptureWeb:
                var png = Path.Combine(OutputDirectory(), command.OutputName!);
                await using (var stream = File.Create(png + ".tmp"))
                {
                    await _mainWindow.E2eCapturePreviewAsync(stream);
                }

                File.Move(png + ".tmp", png, overwrite: true);
                break;
        }
    }

    private object Snapshot()
    {
        var main = _mainWindow.E2eSnapshot();
        var tray = _tray.E2eTrayState();
        return new
        {
            pid = Environment.ProcessId,
            time = DateTimeOffset.Now,
            mainWindow = new
            {
                handle = main.Handle.ToInt64(),
                webViewHandle = main.WebViewHandle.ToInt64(),
                visible = main.Visible,
                title = main.Title,
                url = main.Url,
            },
            tray = new { iconVisible = tray.IconVisible, status = tray.Status, tooltip = tray.Tooltip, pickerTargets = tray.PickerTargets, signingOut = tray.SigningOut },
            session = new
            {
                signedIn = _http.HasSessionCookies,
                pendingStoreClear = _http.HasPendingStoreClear,
                dpapiFileExists = File.Exists(Path.Combine(_dataLocation.DataDirectory, "session.dpapi")),
            },
        };
    }

    private string OutputDirectory()
    {
        var dir = Path.Combine(_dataLocation.DataDirectory, "e2e");
        Directory.CreateDirectory(dir);
        return dir;
    }

    private void Write(string name, object value)
    {
        var path = Path.Combine(OutputDirectory(), name);
        File.WriteAllText(path + ".tmp", JsonSerializer.Serialize(value, JsonOptions));
        File.Move(path + ".tmp", path, overwrite: true);
    }
}
