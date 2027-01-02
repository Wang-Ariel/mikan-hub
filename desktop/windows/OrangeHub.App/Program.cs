using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Windows.Forms;
using OrangeHub.App.Native;
using OrangeHub.App.Notifications;
using OrangeHub.App.Shell;
using OrangeHub.App.UI;
using OrangeHub.Core.Config;
using OrangeHub.Core.Drop;
using OrangeHub.Core.Http;
using OrangeHub.Core.Security;
using OrangeHub.Core.Shell;

namespace OrangeHub.App;

internal static class Program
{
    [STAThread]
    private static void Main(string[] args)
    {
        ApplicationConfiguration.Initialize();

        DesktopDataLocation dataLocation;
        try
        {
            dataLocation = DesktopDataLocation.FromEnvironment();
        }
        catch (ArgumentException ex)
        {
            // ArgumentException.Message ends with "(Parameter '...')", which means nothing to the user.
            var reason = ex.ParamName is null ? ex.Message : ex.Message.Replace($" (Parameter '{ex.ParamName}')", string.Empty);
            MessageBox.Show($"数据目录设置无效：{reason}", "Mikan Hub", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }

        // System integration commands run only once the data directory is known, never for an isolated one,
        // and only from the allowlist as the sole argument.
        if (SystemIntegrationCommandLine.Mentions(args))
        {
            var result = SystemIntegrationCommandLine.Run(args, dataLocation, new SendToActions());
            if (result.Status != SystemIntegrationCommandStatus.Done)
            {
                MessageBox.Show(result.Message, "Mikan Hub", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }

            Environment.ExitCode = result.ExitCode;
            return;
        }

        var screenshotPath = GetArgValue(args, "--demo-screenshot");

        if (args.Contains("--demo-login", StringComparer.OrdinalIgnoreCase))
        {
            RunDemoLogin(screenshotPath);
            return;
        }

        if (args.Contains("--demo-picker", StringComparer.OrdinalIgnoreCase))
        {
            RunDemoPicker(args.Contains("--demo-target-lost", StringComparer.OrdinalIgnoreCase), screenshotPath, GetArgValue(args, "--demo-folder"));
            return;
        }

        if (args.Contains("--demo-toast", StringComparer.OrdinalIgnoreCase))
        {
            RunDemoToast(screenshotPath);
            return;
        }

        var e2eIndex = Array.FindIndex(args, a => string.Equals(a, "--e2e", StringComparison.OrdinalIgnoreCase));
        var e2eArgs = e2eIndex >= 0 ? args[(e2eIndex + 1)..] : null;
        var sendPaths = e2eArgs is null ? ParseSendFileArgs(args) : Array.Empty<string>();
        var openRoute = GetArgValue(args, "--open");
        using var bridge = new SingleInstanceBridge(dataLocation.InstanceNameSuffix);
        if (e2eArgs is not null && bridge.IsPrimaryInstance)
        {
            MessageBox.Show("--e2e 只能发给已在运行的 Mikan Hub 测试实例。", "Mikan Hub", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }

        if (!bridge.IsPrimaryInstance)
        {
            var cmd = e2eArgs is not null
                ? new IpcCommand("e2e", e2eArgs)
                : sendPaths.Length > 0
                ? new IpcCommand("send", sendPaths)
                : openRoute is not null
                    ? new IpcCommand("open", new[] { openRoute })
                    : new IpcCommand("activate", Array.Empty<string>());
            // Let the running instance bring its window to the foreground.
            AllowSetForegroundWindow(AsfwAny);
            // P2-05: Never silently drop failed IPC forwarding
            if (!bridge.TryForwardToPrimary(cmd))
            {
                MessageBox.Show(
                    "无法将请求转发到正在运行的 Mikan Hub 实例，请从系统托盘打开「小橘传书」重试。",
                    "小橘传书",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Warning);
            }
            return;
        }

        var configStore = new JsonConfigStore(dataLocation.DataDirectory);
        var cfg = configStore.Load();
        var sessionStore = new DpapiSessionStore(dataLocation.DataDirectory);
        using var http = new OrangeHubHttpClient(sessionStore, string.IsNullOrWhiteSpace(cfg.ServerUrl) ? null : cfg.ServerUrl);
        using var coordinator = new DropCoordinator(configStore, http);
        var shellHost = new MainShellHost(configStore, http);
        var log = new DesktopLog(dataLocation.LogsDirectory);
        log.Info($"Mikan Hub desktop starting (isolated data directory: {dataLocation.IsIsolated}).");
        var testSwitches = WebShellTestSwitches.Parse(Environment.GetEnvironmentVariable, dataLocation.IsIsolated);
        foreach (var warning in testSwitches.Warnings)
        {
            log.Warn(warning);
        }

        if (testSwitches.AnyEnabled)
        {
            log.Warn($"Test switches active: {testSwitches}");
        }

        using var mainWindow = new WebView2MainForm(dataLocation, log, testSwitches);
        shellHost.RegisterMainSurface(mainWindow);
        if (dataLocation.IsIsolated)
        {
            log.Warn("Isolated data directory: Send To, the HKCU context menu and the global hotkey are left untouched.");
        }

        Action<Uri>? loginBrowserOverride = testSwitches.ExternalBrowserLogOnly
            ? uri => log.Info($"[test] External browser suppressed (login authorization): {uri}")
            : null;
        using var trayController = new TrayApplicationController(
            configStore, http, coordinator, shellHost, systemIntegrationEnabled: !dataLocation.IsIsolated, loginBrowserOverride);

        var e2eHooks = testSwitches.E2eHooks ? new E2eTestHooks(trayController, mainWindow, http, dataLocation, log) : null;
        mainWindow.SignedOutInWeb += trayController.HandleWebSignedOut;
        mainWindow.NativeDropRequested += trayController.HandleNativeDropRequested;
        mainWindow.UserWarning += trayController.ShowMainWindowWarning;
        log.WriteFailed += trayController.ShowMainWindowWarning;
        bridge.CommandReceived += cmd =>
        {
            if (string.Equals(cmd.Action, "e2e", StringComparison.OrdinalIgnoreCase))
            {
                if (e2eHooks is null)
                {
                    log.Warn("Ignored an e2e command: E2E hooks are off.");
                }
                else
                {
                    e2eHooks.Handle(cmd);
                }

                return;
            }

            trayController.HandleIpcCommand(cmd);
        };
        bridge.StartListening();

        // P1-05: Observe startup task cleanly via UI-thread synchronization
        var initTask = trayController.InitializeAsync(sendPaths, openRoute);
        _ = initTask.ContinueWith(t =>
        {
            if (t.Exception is not null)
            {
                MessageBox.Show(
                    $"Mikan Hub 初始化遇到异常：{t.Exception.GetBaseException().Message}",
                    "Mikan Hub",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
            }
        }, TaskContinuationOptions.OnlyOnFaulted);

        Application.Run(trayController);
        log.Info("Mikan Hub desktop exited.");

        // P1-07 & P2-07: Cancel in-flight coordinator operations & stop all background workers on exit
        coordinator.StopAndWaitAsync(TimeSpan.FromSeconds(3)).GetAwaiter().GetResult();
        shellHost.DisposeAsync().AsTask().GetAwaiter().GetResult();
    }

    private static void RunDemoLogin(string? screenshotPath)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "OrangeHubDemo-" + Environment.ProcessId);
        try
        {
            var configStore = new JsonConfigStore(tempDir);
            var sessionStore = new DpapiSessionStore(tempDir);
            using var http = new OrangeHubHttpClient(sessionStore);
            using var form = new LoginForm(configStore, http, demoMode: true);
            AttachScreenshotHook(form, screenshotPath);
            Application.Run(form);
        }
        finally
        {
            try { Directory.Delete(tempDir, true); } catch { }
        }
    }

    private static void RunDemoPicker(bool targetLost, string? screenshotPath, string? demoFolder = null)
    {
        var tempDir = Path.Combine(Path.GetTempPath(), "OrangeHubDemo-" + Environment.ProcessId);
        try
        {
            var configStore = new JsonConfigStore(tempDir);
            var demoDirectory = new DropDeviceList(
                Me: new DropUser("user-me", "小橘家庭成员"),
                ThisDeviceId: "dev-win-self-0001",
                MyDevices: new[]
                {
                    new DropDevice("dev-win-self-0001", "书房台式机", "windows", Online: true, IsThis: true, LastSeenAt: 1, UserId: "user-me"),
                    new DropDevice("dev-phone-0002", "我的 iPhone 16 Pro", "iphone", Online: true, IsThis: false, LastSeenAt: 2, UserId: "user-me"),
                    new DropDevice("dev-ipad-0003", "客厅 iPad Air", "ipad", Online: false, IsThis: false, LastSeenAt: 1, UserId: "user-me")
                },
                FamilyDevices: new[]
                {
                    new DropDevice("dev-fam-0004", "Pixel 9", "android", Online: true, IsThis: false, LastSeenAt: 3, UserId: "user-family-1", UserName: "妈妈"),
                    new DropDevice("dev-fam-0005", "MacBook Air", "mac", Online: false, IsThis: false, LastSeenAt: 1, UserId: "user-family-2", UserName: "爸爸")
                },
                FamilyMembers: new[]
                {
                    new FamilyMember("user-family-1", "妈妈", HasOnlineDevice: true),
                    new FamilyMember("user-family-2", "爸爸", HasOnlineDevice: false)
                });

            var remembered = targetLost
                ? new SavedDropTarget(DropTargetKind.Device, "dev-removed-9999", "user-me", "旧款安卓备用机", IsOwnDevice: true)
                : new SavedDropTarget(DropTargetKind.Device, "dev-phone-0002", "user-me", "我的 iPhone 16 Pro", IsOwnDevice: true);

            var payload = !string.IsNullOrWhiteSpace(demoFolder) && Directory.Exists(demoFolder)
                ? new DropPayload(DropPayloadKind.Files, FilePaths: new[] { Path.GetFullPath(demoFolder) })
                : new DropPayload(
                    DropPayloadKind.Text,
                    Text: "周末全家露营装备清单：帐篷、露营灯、便携咖啡壶，周六上午 9 点出发！");

            using var form = new SendPickerForm(configStore, coordinator: null, payload, demoDirectory, remembered);
            AttachScreenshotHook(form, screenshotPath);
            Application.Run(form);
        }
        finally
        {
            try { Directory.Delete(tempDir, true); } catch { }
        }
    }

    private static void RunDemoToast(string? screenshotPath)
    {
        var sampleItem = new DropItem(
            Id: "demo-toast-1",
            Kind: "text",
            Text: "菜鸟驿站取件码：8-3-2041，下午顺路一起拿回家～",
            Filename: null,
            MimeType: null,
            Size: 64,
            FromUserId: "user-family-1",
            FromUserName: "妈妈",
            FromDeviceId: "dev-fam-0004",
            FromDeviceName: "Pixel 9",
            ToUserId: "user-me",
            ToUserName: "我",
            ToDeviceId: "dev-win-self-0001",
            ToDeviceName: "书房台式机",
            Outgoing: false,
            Incoming: true,
            ToThisDevice: true,
            CreatedAt: DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            ExpiresAt: DateTimeOffset.UtcNow.AddHours(24).ToUnixTimeMilliseconds());

        using var toast = new NativeNotificationToast(new IncomingDropNotification(sampleItem));
        AttachScreenshotHook(toast, screenshotPath);
        Application.Run(toast);
    }

    private static void AttachScreenshotHook(Form form, string? screenshotPath)
    {
        if (string.IsNullOrWhiteSpace(screenshotPath)) return;
        form.Shown += (_, _) =>
        {
            var timer = new System.Windows.Forms.Timer { Interval = 250 };
            timer.Tick += (_, _) =>
            {
                timer.Stop();
                timer.Dispose();
                form.Refresh();
                Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(screenshotPath))!);
                using var bmp = new Bitmap(form.Width, form.Height, PixelFormat.Format32bppArgb);
                form.DrawToBitmap(bmp, new Rectangle(0, 0, form.Width, form.Height));
                bmp.Save(screenshotPath, ImageFormat.Png);
                form.Close();
            };
            timer.Start();
        };
    }

    private sealed class SendToActions : ISystemIntegrationActions
    {
        public void RegisterSendTo() => SendToIntegrator.RegisterSendTo();

        public void UnregisterSendTo() => SendToIntegrator.UnregisterSendTo();
    }

    private const int AsfwAny = -1;

    [System.Runtime.InteropServices.DllImport("user32.dll")]
    private static extern bool AllowSetForegroundWindow(int processId);

    private static string? GetArgValue(string[] args, string key)
    {
        for (var i = 0; i < args.Length - 1; i++)
        {
            if (string.Equals(args[i], key, StringComparison.OrdinalIgnoreCase))
            {
                return args[i + 1];
            }
        }
        return null;
    }

    private static string[] ParseSendFileArgs(string[] args)
    {
        if (args.Length == 0) return Array.Empty<string>();
        var files = new List<string>();
        var inSendMode = false;
        foreach (var arg in args)
        {
            if (string.Equals(arg, "--send", StringComparison.OrdinalIgnoreCase))
            {
                inSendMode = true;
                continue;
            }
            if (arg.StartsWith("--", StringComparison.Ordinal)) continue;
            // 文件与文件夹都可以（右键文件夹「发送到 → 小橘传书」）；文件夹在发送时自动打包成 .zip。
            // --send 之后的路径即使找不到 / 无法访问也保留，由选择窗口如实列出并计入失败，绝不悄悄丢掉
            if (inSendMode || File.Exists(arg))
            {
                try
                {
                    files.Add(Path.GetFullPath(arg));
                }
                catch (Exception ex) when (ex is ArgumentException or NotSupportedException or PathTooLongException)
                {
                    files.Add(arg);
                }
            }
        }
        return files.ToArray();
    }
}
