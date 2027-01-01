using System.Drawing;
using System.IO;
using System.Windows.Forms;
using OrangeHub.App.Native;
using OrangeHub.Core.Config;
using OrangeHub.Core.Drop;

namespace OrangeHub.App.UI;

public sealed class SendPickerForm : Form
{
    private readonly IConfigStore _configStore;
    private readonly DropCoordinator? _coordinator;
    private readonly DropDeviceList? _demoDirectory;
    private readonly SavedDropTarget? _demoRememberedTarget;
    private readonly Icon _windowIcon;

    private readonly ModernButton _refreshBtn;
    private readonly ModernButton _cancelSendBtn;
    private readonly Label _payloadHeaderLabel;
    private readonly TextBox _messageBox;
    private readonly Panel _filesSummaryPanel;
    private readonly Label _filesSummaryLabel;
    private readonly Label _filesNamesLabel;
    private readonly RoundedPanel _targetLostBanner;
    private readonly Label _targetLostLabel;
    private readonly RoundedPanel _quickSendBanner;
    private readonly Label _quickSendNameLabel;
    private readonly ModernButton _quickSendBtn;
    private readonly FlowLayoutPanel _targetsFlow;
    private readonly Label _statusFooterLabel;

    private DropPayload _payload;
    private DropDeviceList? _directory;
    // 「小橘传书」传文件夹：发送前预览（文件夹名 / 文件数 / 大小）；发送时打包的临时 .zip 放在这里，发完即删
    private readonly FolderPackTempStore _packStore = new();
    private readonly Dictionary<string, FolderPreview> _folderPreviews = new(StringComparer.OrdinalIgnoreCase);
    private CancellationTokenSource? _previewCts;
    // 当前内容里有不能发送的文件夹（空 / 超限 / 读不出）：发送入口全部禁用，直到换了内容
    private string? _payloadBlockMessage;
    private DropTarget? _rememberedTarget;
    private CancellationTokenSource? _sendCts;
    private bool _isSending;

    public SendPickerForm(
        IConfigStore configStore,
        DropCoordinator? coordinator,
        DropPayload initialPayload,
        DropDeviceList? demoDirectory = null,
        SavedDropTarget? demoRememberedTarget = null)
    {
        _configStore = configStore ?? throw new ArgumentNullException(nameof(configStore));
        _coordinator = coordinator;
        _demoDirectory = demoDirectory;
        _demoRememberedTarget = demoRememberedTarget;
        _payload = initialPayload ?? new DropPayload(DropPayloadKind.Empty);

        _windowIcon = TrayIconFactory.CreateStatusIcon(DropConnectionState.Connected);
        Text = "小橘传书 · 选择目标设备";
        Icon = _windowIcon;
        FormBorderStyle = FormBorderStyle.FixedDialog;
        MaximizeBox = false;
        MinimizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = OrangeTheme.PaperBg;
        Font = OrangeTheme.UiFont(9.5f);
        ClientSize = new Size(480, 692);
        DoubleBuffered = true;
        KeyPreview = true;
        AllowDrop = true;

        // 1. Header
        var badge = new OrangeLogoBadge { Size = new Size(38, 38), Location = new Point(20, 18) };
        Controls.Add(badge);

        Controls.Add(new Label
        {
            Text = "小橘传书",
            Font = OrangeTheme.UiFont(13.5f, FontStyle.Bold),
            ForeColor = OrangeTheme.InkPrimary,
            AutoSize = true,
            Location = new Point(68, 15)
        });

        var pill = new RoundedPanel
        {
            FillColor = OrangeTheme.AccentOrangeSoft,
            BorderColor = OrangeTheme.AccentOrangeSoft,
            CornerRadius = 6,
            Location = new Point(156, 18),
            Size = new Size(64, 21)
        };
        pill.Controls.Add(new Label
        {
            Text = "单点即发",
            Font = OrangeTheme.UiFont(7.8f, FontStyle.Bold),
            ForeColor = OrangeTheme.AccentOrange,
            Dock = DockStyle.Fill,
            TextAlign = ContentAlignment.MiddleCenter
        });
        Controls.Add(pill);

        Controls.Add(new Label
        {
            Text = "点选下方设备或家人即可立即发送",
            Font = OrangeTheme.UiFont(8.5f),
            ForeColor = OrangeTheme.InkSecondary,
            AutoSize = true,
            Location = new Point(69, 41)
        });

        _cancelSendBtn = new ModernButton
        {
            Primary = false,
            Text = "取消发送",
            Font = OrangeTheme.UiFont(8.3f),
            Location = new Point(310, 22),
            Size = new Size(80, 30),
            Visible = false
        };
        _cancelSendBtn.Click += (_, _) => CancelActiveSend();
        Controls.Add(_cancelSendBtn);

        _refreshBtn = new ModernButton
        {
            Primary = false,
            Text = "刷新",
            Font = OrangeTheme.UiFont(8.5f),
            Location = new Point(398, 22),
            Size = new Size(62, 30)
        };
        _refreshBtn.Click += async (_, _) => await LoadDevicesAsync();
        Controls.Add(_refreshBtn);

        // 2. Payload Card
        var payloadCard = new RoundedPanel
        {
            Location = new Point(20, 72),
            Size = new Size(440, 114),
            CornerRadius = 12
        };
        Controls.Add(payloadCard);

        _payloadHeaderLabel = new Label
        {
            Text = "待发送内容",
            Font = OrangeTheme.UiFont(8.8f, FontStyle.Bold),
            ForeColor = OrangeTheme.InkPrimary,
            AutoSize = true,
            Location = new Point(14, 11)
        };
        payloadCard.Controls.Add(_payloadHeaderLabel);

        var clipBtn = new ModernButton
        {
            Primary = false,
            Text = "读取剪贴板",
            Font = OrangeTheme.UiFont(8f),
            Location = new Point(256, 7),
            Size = new Size(88, 26)
        };
        clipBtn.Click += (_, _) => ReadClipboardIntoPayload();
        payloadCard.Controls.Add(clipBtn);

        var pickFilesBtn = new ModernButton
        {
            Primary = false,
            Text = "选文件…",
            Font = OrangeTheme.UiFont(8f),
            Location = new Point(350, 7),
            Size = new Size(76, 26)
        };
        // 同一个入口：选文件或整个文件夹（文件夹发送时自动打包 .zip），不新增按钮
        var pickMenu = new ContextMenuStrip { Font = OrangeTheme.UiFont(9f) };
        pickMenu.Items.Add("选择文件…", null, (_, _) => PickFilesIntoPayload());
        pickMenu.Items.Add("选择文件夹…（自动打包 .zip）", null, (_, _) => PickFolderIntoPayload());
        pickFilesBtn.Click += (_, _) => pickMenu.Show(pickFilesBtn, new Point(0, pickFilesBtn.Height));
        payloadCard.Controls.Add(pickFilesBtn);

        _messageBox = new TextBox
        {
            Location = new Point(14, 40),
            Size = new Size(412, 62),
            Multiline = true,
            ScrollBars = ScrollBars.Vertical,
            Font = OrangeTheme.UiFont(9f),
            BorderStyle = BorderStyle.FixedSingle,
            PlaceholderText = "输入要传书的文字/链接，或拖入文件 / 文件夹、点击右上角读取剪贴板…"
        };
        payloadCard.Controls.Add(_messageBox);

        _filesSummaryPanel = new Panel
        {
            Location = new Point(14, 40),
            Size = new Size(412, 62),
            BackColor = OrangeTheme.PaperBg,
            Visible = false
        };
        _filesSummaryLabel = new Label
        {
            Font = OrangeTheme.UiFont(8.8f, FontStyle.Bold),
            ForeColor = OrangeTheme.InkPrimary,
            Location = new Point(10, 7),
            Size = new Size(330, 20),
            AutoEllipsis = true
        };
        _filesNamesLabel = new Label
        {
            Font = OrangeTheme.UiFont(8.2f),
            ForeColor = OrangeTheme.InkSecondary,
            Location = new Point(10, 29),
            Size = new Size(392, 26),
            AutoEllipsis = true
        };
        var clearBtn = new ModernButton
        {
            Primary = false,
            Text = "清空",
            Font = OrangeTheme.UiFont(7.8f),
            Location = new Point(350, 5),
            Size = new Size(54, 24)
        };
        clearBtn.Click += (_, _) =>
        {
            SetPayload(new DropPayload(DropPayloadKind.Empty));
        };
        _filesSummaryPanel.Controls.AddRange(new Control[] { _filesSummaryLabel, _filesNamesLabel, clearBtn });
        payloadCard.Controls.Add(_filesSummaryPanel);

        // 3. Target-Lost Safety Banner (NEVER silently redirects!)
        _targetLostBanner = new RoundedPanel
        {
            FillColor = OrangeTheme.WarningBg,
            BorderColor = OrangeTheme.WarningBorder,
            CornerRadius = 10,
            Location = new Point(20, 196),
            Size = new Size(440, 52),
            Visible = false
        };
        _targetLostLabel = new Label
        {
            Font = OrangeTheme.UiFont(8.4f, FontStyle.Bold),
            ForeColor = OrangeTheme.WarningText,
            Location = new Point(12, 7),
            Size = new Size(416, 38)
        };
        _targetLostBanner.Controls.Add(_targetLostLabel);
        Controls.Add(_targetLostBanner);

        // 4. Quick-Send Remembered Target Banner
        _quickSendBanner = new RoundedPanel
        {
            FillColor = OrangeTheme.AccentOrangeSoft,
            BorderColor = OrangeTheme.AccentOrange,
            CornerRadius = 11,
            Location = new Point(20, 196),
            Size = new Size(440, 54),
            Visible = false
        };
        _quickSendBanner.Controls.Add(new Label
        {
            Text = "上次发送目标",
            Font = OrangeTheme.UiFont(7.8f, FontStyle.Bold),
            ForeColor = OrangeTheme.AccentOrange,
            AutoSize = true,
            Location = new Point(13, 7)
        });
        _quickSendNameLabel = new Label
        {
            Text = string.Empty,
            Font = OrangeTheme.UiFont(9.8f, FontStyle.Bold),
            ForeColor = OrangeTheme.InkPrimary,
            Location = new Point(13, 25),
            Size = new Size(276, 22),
            AutoEllipsis = true
        };
        _quickSendBtn = new ModernButton
        {
            Primary = true,
            Text = "立即发送 (Enter)",
            Font = OrangeTheme.UiFont(8.5f, FontStyle.Bold),
            Location = new Point(296, 10),
            Size = new Size(132, 34)
        };
        _quickSendBtn.Click += async (_, _) =>
        {
            if (_rememberedTarget is not null)
            {
                await SendToTargetAsync(_rememberedTarget);
            }
        };
        _quickSendBanner.Controls.AddRange(new Control[] { _quickSendNameLabel, _quickSendBtn });
        Controls.Add(_quickSendBanner);

        // 5. Scrollable Grouped Target List
        _targetsFlow = new FlowLayoutPanel
        {
            Location = new Point(20, 260),
            Size = new Size(440, 396),
            FlowDirection = FlowDirection.TopDown,
            WrapContents = false,
            AutoScroll = true,
            BackColor = OrangeTheme.PaperBg
        };
        Controls.Add(_targetsFlow);

        // 6. Status / Error footer
        _statusFooterLabel = new Label
        {
            Text = string.Empty,
            Font = OrangeTheme.UiFont(8.4f),
            ForeColor = OrangeTheme.InkSecondary,
            Location = new Point(22, 662),
            Size = new Size(436, 22),
            AutoEllipsis = true
        };
        Controls.Add(_statusFooterLabel);

        DragEnter += (_, e) =>
        {
            if (e.Data?.GetDataPresent(DataFormats.FileDrop) == true)
            {
                e.Effect = DragDropEffects.Copy;
            }
        };
        DragDrop += (_, e) =>
        {
            if (e.Data?.GetData(DataFormats.FileDrop) is string[] files)
            {
                // 文件与文件夹都收（文件夹在发送时自动打包成「文件夹名.zip」）；找不到的路径照样列出并在发送时计入失败
                var dropped = files.Where(p => !string.IsNullOrWhiteSpace(p)).ToArray();
                if (dropped.Length > 0)
                {
                    SetPayload(new DropPayload(DropPayloadKind.Files, FilePaths: dropped));
                }
            }
        };
        KeyDown += async (_, e) =>
        {
            if (e.KeyCode == Keys.Escape)
            {
                CancelActiveSend();
                Close();
            }
            else if (e.KeyCode == Keys.Enter && !_messageBox.Focused && _rememberedTarget is not null)
            {
                e.Handled = true;
                await SendToTargetAsync(_rememberedTarget);
            }
        };

        // P1-07: Abort remaining files cleanly when the picker window closes (also stops packing; temp zips are deleted)
        FormClosing += (_, _) =>
        {
            CancelActiveSend();
            CancelFolderPreview();
        };
        _ = Task.Run(() => _packStore.SweepStale(TimeSpan.FromHours(12)));

        ApplyPayloadToUi();
        Load += async (_, _) => await LoadDevicesAsync();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            CancelActiveSend();
            CancelFolderPreview();
            DisposeDynamicTargets();
            _windowIcon.Dispose();
        }
        base.Dispose(disposing);
    }

    private async Task LoadDevicesAsync()
    {
        SetFooter("正在刷新设备列表…", isError: false);
        _refreshBtn.Enabled = false;
        try
        {
            if (_demoDirectory is not null)
            {
                _directory = _demoDirectory;
            }
            else if (_coordinator is not null)
            {
                _directory = await _coordinator.FetchDevicesAsync();
            }

            if (IsDisposed) return;

            if (_directory is not null)
            {
                RenderTargets(_directory);
                SetFooter("小橘传书已就绪 · 支持文字、截图、≤ 50 MB 多文件及文件夹（自动打包 .zip）", isError: false);
            }
        }
        catch (Exception ex)
        {
            if (!IsDisposed) SetFooter($"加载设备列表失败：{ex.Message}", isError: true);
        }
        finally
        {
            if (!IsDisposed) _refreshBtn.Enabled = true;
        }
    }

    private void RenderTargets(DropDeviceList directory)
    {
        _targetsFlow.SuspendLayout();
        // P2-06: Explicitly dispose removed dynamic controls on every refresh
        DisposeDynamicTargets();

        var remembered = _demoRememberedTarget ?? _configStore.Load().LastTarget;
        var resolution = TargetSelectionGuard.Resolve(remembered, directory);
        _rememberedTarget = resolution.SelectedTarget;

        if (resolution.PreviousTargetMissing && !string.IsNullOrWhiteSpace(resolution.WarningMessage))
        {
            _targetLostLabel.Text = resolution.WarningMessage;
            _targetLostBanner.Visible = true;
            _quickSendBanner.Visible = false;
            _targetsFlow.Location = new Point(20, 258);
            _targetsFlow.Size = new Size(440, 398);
        }
        else if (_rememberedTarget is not null)
        {
            _targetLostBanner.Visible = false;
            _quickSendNameLabel.Text = _rememberedTarget.DisplayName;
            _quickSendBanner.Visible = true;
            _targetsFlow.Location = new Point(20, 260);
            _targetsFlow.Size = new Size(440, 396);
        }
        else
        {
            _targetLostBanner.Visible = false;
            _quickSendBanner.Visible = false;
            _targetsFlow.Location = new Point(20, 196);
            _targetsFlow.Size = new Size(440, 460);
        }

        var cardWidth = _targetsFlow.ClientSize.Width - 20;
        var myOther = TargetSelectionGuard.SelectableOwnDevices(directory);
        var any = false;

        if (myOther.Count > 0)
        {
            any = true;
            _targetsFlow.Controls.Add(CreateSectionHeader("我的设备"));
            foreach (var dev in myOther)
            {
                var target = DropTarget.ForOwnDevice(dev, directory.Me?.Id);
                _targetsFlow.Controls.Add(CreateCard(
                    cardWidth,
                    PlatformGlyph(dev.Platform),
                    dev.Name,
                    dev.Online ? "在线 · 我的设备" : "离线 · 上线后仍可接收",
                    dev.Online,
                    target.Matches(_rememberedTarget) ? "上次" : null,
                    target));
            }
        }

        if (directory.FamilyDevices.Count > 0)
        {
            any = true;
            _targetsFlow.Controls.Add(CreateSectionHeader("家人设备"));
            foreach (var dev in directory.FamilyDevices)
            {
                var target = DropTarget.ForFamilyDevice(dev);
                var owner = string.IsNullOrWhiteSpace(dev.UserName) ? "家人" : dev.UserName;
                _targetsFlow.Controls.Add(CreateCard(
                    cardWidth,
                    PlatformGlyph(dev.Platform),
                    $"{owner} · {dev.Name}",
                    dev.Online ? "在线 · 定向发送到该设备" : "离线 · 定向发送到该设备",
                    dev.Online,
                    target.Matches(_rememberedTarget) ? "上次" : null,
                    target));
            }
        }

        if (directory.FamilyMembers.Count > 0)
        {
            any = true;
            _targetsFlow.Controls.Add(CreateSectionHeader("发给家人（不限设备）"));
            foreach (var member in directory.FamilyMembers)
            {
                var target = DropTarget.ForFamilyMember(member);
                _targetsFlow.Controls.Add(CreateCard(
                    cardWidth,
                    "家",
                    member.DisplayName,
                    member.HasOnlineDevice ? "有设备在线 · 发给该成员全部设备" : "发给该成员（上线后查收）",
                    member.HasOnlineDevice,
                    target.Matches(_rememberedTarget) ? "上次" : null,
                    target));
            }
        }

        if (!any)
        {
            _targetsFlow.Controls.Add(new Label
            {
                Text = "暂时没有其他已登记的设备或家人，请在手机或另一台电脑登录 Mikan Hub。",
                Font = OrangeTheme.UiFont(8.8f),
                ForeColor = OrangeTheme.InkSecondary,
                Size = new Size(cardWidth, 44),
                Margin = new Padding(4, 12, 0, 0)
            });
        }

        _targetsFlow.ResumeLayout();
    }

    /// <summary>Titles of the listed target cards (E2E state hook only).</summary>
    internal IReadOnlyList<string> E2eTargetTitles =>
        _targetsFlow.Controls.OfType<DeviceTargetCard>().Select(c => c.DeviceTitle ?? string.Empty).ToList();

    /// <summary>E2E hook: the same handler as clicking the target card with this title.</summary>
    internal bool E2eClickTarget(string title)
    {
        var card = _targetsFlow.Controls.OfType<DeviceTargetCard>().FirstOrDefault(c => c.DeviceTitle == title);
        if (card is null || !card.Enabled)
        {
            return false;
        }

        InvokeOnClick(card, EventArgs.Empty);
        return true;
    }

    private void DisposeDynamicTargets()
    {
        var oldControls = _targetsFlow.Controls.Cast<Control>().ToArray();
        _targetsFlow.Controls.Clear();
        foreach (var ctrl in oldControls)
        {
            ctrl.Dispose();
        }
    }

    private static Label CreateSectionHeader(string text) => new()
    {
        Text = text,
        Font = OrangeTheme.UiFont(8.4f, FontStyle.Bold),
        ForeColor = OrangeTheme.InkSecondary,
        AutoSize = true,
        Margin = new Padding(2, 6, 0, 5)
    };

    private DeviceTargetCard CreateCard(int width, string glyph, string title, string subtitle, bool online, string? badge, DropTarget target)
    {
        var card = new DeviceTargetCard
        {
            Width = width,
            GlyphText = glyph,
            DeviceTitle = title,
            DeviceSubtitle = subtitle,
            IsOnline = online,
            BadgeText = badge,
            Target = target
        };
        card.Click += async (_, _) => await SendToTargetAsync(target);
        return card;
    }

    /// <summary>发送入口（设备卡片与「立即发送」）只在没有发送中、内容也没被拦下时可用。</summary>
    private void UpdateSendEnabled()
    {
        if (IsDisposed) return;
        var enabled = !_isSending && _payloadBlockMessage is null;
        _targetsFlow.Enabled = enabled;
        _quickSendBtn.Enabled = enabled;
    }

    private async Task SendToTargetAsync(DropTarget target)
    {
        if (_isSending) return;
        if (_payloadBlockMessage is not null)
        {
            SetFooter(_payloadBlockMessage, isError: true);
            return;
        }

        if (_payload.Kind is DropPayloadKind.Empty or DropPayloadKind.Text)
        {
            var text = _messageBox.Text;
            if (string.IsNullOrWhiteSpace(text))
            {
                SetFooter("请先输入文字、读取剪贴板或选择要发送的文件。", isError: true);
                return;
            }
            _payload = new DropPayload(DropPayloadKind.Text, Text: text);
        }

        if (_demoDirectory is not null || _coordinator is null)
        {
            SetFooter($"演示模式：已准备通过「小橘传书」发送给 {target.DisplayName}", isError: false);
            return;
        }

        CancelActiveSend();
        _sendCts = new CancellationTokenSource();
        var ct = _sendCts.Token;

        _isSending = true;
        _targetsFlow.Enabled = false;
        _quickSendBtn.Enabled = false;
        _refreshBtn.Enabled = false;
        _cancelSendBtn.Visible = true;

        try
        {
            switch (_payload.Kind)
            {
                case DropPayloadKind.Text:
                    SetFooter($"正在发送文字给 {target.DisplayName}…", isError: false);
                    await _coordinator.SendTextAsync(target, _payload.Text!, ct);
                    if (!IsDisposed) { DialogResult = DialogResult.OK; Close(); }
                    return;

                case DropPayloadKind.Image:
                    SetFooter($"正在发送截图给 {target.DisplayName}…", isError: false);
                    await _coordinator.SendBytesAsync(target, _payload.ImagePngBytes!, _payload.ImageFilename ?? "screenshot.png", "image/png", ct);
                    if (!IsDisposed) { DialogResult = DialogResult.OK; Close(); }
                    return;

                case DropPayloadKind.Files:
                    var files = _payload.FilePaths ?? Array.Empty<string>();
                    // 文件夹先全部打包成临时 .zip（任何一个不能打包就一项都不发），有跳过的条目先确认；
                    // P1-07 & P1-08 & cross-thread UI safety: progress is marshalled back onto the WinForms UI thread
                    FolderAwareSendResult batchResult;
                    try
                    {
                        batchResult = await FolderAwareSendBatch.SendAsync(
                            files,
                            (path, token) => _coordinator.SendFileAsync(target, path, token),
                            ConfirmSkippedOnUiAsync,
                            _packStore,
                            status => SetFooterSafe($"{status} → {target.DisplayName}", isError: false),
                            ct: ct);
                    }
                    catch (FolderPackException ex)
                    {
                        if (!IsDisposed) SetFooter(ex.Message, isError: true);
                        return;
                    }

                    if (IsDisposed) return;

                    if (batchResult.AllSucceeded)
                    {
                        DialogResult = DialogResult.OK;
                        Close();
                        return;
                    }

                    // Keep ONLY unsent / failed items (folders stay folders, never temp zips) so the next click never
                    // duplicates already-succeeded files
                    SetPayload(batchResult.RemainingOriginalPaths.Count > 0
                        ? new DropPayload(DropPayloadKind.Files, FilePaths: batchResult.RemainingOriginalPaths)
                        : new DropPayload(DropPayloadKind.Empty));
                    SetFooter(batchResult.BuildSummaryMessage(), isError: !batchResult.Batch.Cancelled);
                    return;
            }
        }
        catch (OperationCanceledException)
        {
            if (!IsDisposed) SetFooter("已取消发送。", isError: false);
        }
        catch (Exception ex)
        {
            if (!IsDisposed) SetFooter($"发送失败：{ex.Message}", isError: true);
        }
        finally
        {
            _isSending = false;
            var cts = _sendCts;
            _sendCts = null;
            cts?.Dispose();

            if (!IsDisposed)
            {
                UpdateSendEnabled();
                _refreshBtn.Enabled = true;
                _cancelSendBtn.Visible = false;
            }
        }
    }

    private void CancelActiveSend()
    {
        var cts = _sendCts;
        if (cts is not null)
        {
            try { cts.Cancel(); } catch { }
        }
    }

    /// <summary>
    /// 换内容（包括重新选择同一个文件夹、发送失败后保留的剩余项）：丢掉旧的文件夹预览重新检查，
    /// 空文件夹补进文件后不会沿用旧的阻断 / 禁用态。
    /// </summary>
    private void SetPayload(DropPayload payload)
    {
        _payload = payload;
        CancelFolderPreview();
        _folderPreviews.Clear();
        ApplyPayloadToUi();
    }

    private void ApplyPayloadToUi()
    {
        if (_payload.Kind == DropPayloadKind.Files && _payload.FilePaths is { Count: > 0 })
        {
            _messageBox.Visible = false;
            _filesSummaryPanel.Visible = true;
            long totalBytes = 0;
            var fileCount = 0;
            var names = new List<string>();
            var folders = new List<string>();
            var missing = 0;
            foreach (var p in _payload.FilePaths)
            {
                if (!File.Exists(p) && !Directory.Exists(p))
                {
                    // 找不到 / 无法访问：照样列出，发送时计入失败，不悄悄去掉
                    missing++;
                    names.Add($"「{Path.GetFileName(p.TrimEnd('\\', '/'))}」找不到或无法访问");
                    continue;
                }
                if (FolderAwareSendBatch.IsFolder(p))
                {
                    folders.Add(p);
                    names.Add(_folderPreviews.TryGetValue(p, out var pv) ? pv.Summary : $"「{Path.GetFileName(p.TrimEnd('\\', '/'))}」正在检查文件夹…");
                    continue;
                }
                var fi = new FileInfo(p);
                if (fi.Exists) totalBytes += fi.Length;
                fileCount++;
                names.Add(fi.Name);
            }
            _payloadHeaderLabel.Text = folders.Count > 0 ? "待发送文件夹（自动打包 .zip）" : "待发送文件";
            var parts = new List<string>();
            if (fileCount > 0) parts.Add($"{fileCount} 个文件");
            if (folders.Count > 0) parts.Add($"{folders.Count} 个文件夹");
            if (missing > 0) parts.Add($"{missing} 个找不到");
            _filesSummaryLabel.Text = fileCount > 0
                ? $"已选 {string.Join("、", parts)} · 文件共 {FormatSize(totalBytes)}"
                : $"已选 {string.Join("、", parts)}";
            _filesNamesLabel.Text = string.Join("、", names);
            _payloadBlockMessage = folders.Select(f => _folderPreviews.TryGetValue(f, out var fp) ? fp : null)
                .FirstOrDefault(fp => fp is { IsBlocked: true })?.BlockMessage;
            UpdateSendEnabled();
            if (_payloadBlockMessage is not null) SetFooter(_payloadBlockMessage, isError: true);
            else if (missing > 0) SetFooter($"有 {missing} 个路径找不到或无法访问，发送时会列为失败。", isError: true);
            if (folders.Any(f => !_folderPreviews.ContainsKey(f))) _ = RefreshFolderPreviewsAsync(folders);
        }
        else if (_payload.Kind == DropPayloadKind.Image && _payload.ImagePngBytes is { Length: > 0 })
        {
            _payloadBlockMessage = null;
            UpdateSendEnabled();
            _payloadHeaderLabel.Text = "待发送剪贴板截图";
            _messageBox.Visible = false;
            _filesSummaryPanel.Visible = true;
            var dims = _payload.ImageDimensions is { } sz ? $"{sz.Width}×{sz.Height} · " : string.Empty;
            _filesSummaryLabel.Text = _payload.ImageFilename ?? "screenshot.png";
            _filesNamesLabel.Text = $"PNG 截图 · {dims}{FormatSize(_payload.ImagePngBytes.Length)}";
        }
        else
        {
            _payloadBlockMessage = null;
            UpdateSendEnabled();
            _payloadHeaderLabel.Text = "待发送文字 / 链接";
            _filesSummaryPanel.Visible = false;
            _messageBox.Visible = true;
            _messageBox.Text = _payload.Text ?? string.Empty;
        }
    }

    private void ReadClipboardIntoPayload()
    {
        var clip = ClipboardInspector.ReadCurrentClipboard();
        if (clip.IsEmpty)
        {
            SetFooter("当前剪贴板为空，或内容暂不支持发送。", isError: true);
            return;
        }
        SetPayload(clip);
        SetFooter("已读取剪贴板内容，点选目标即可发送。", isError: false);
    }

    /// <summary>后台检查文件夹（文件数 / 大小 / 能否发送），结果回填到预览；不能发送的原因写在底部状态栏。</summary>
    private async Task RefreshFolderPreviewsAsync(IReadOnlyList<string> folders)
    {
        CancelFolderPreview();
        var cts = new CancellationTokenSource();
        _previewCts = cts;
        try
        {
            foreach (var folder in folders)
            {
                if (_folderPreviews.ContainsKey(folder)) continue;
                var scan = await Task.Run(() => FolderZipPackager.Scan(folder, ct: cts.Token), cts.Token);
                if (IsDisposed || cts.IsCancellationRequested) return;
                _folderPreviews[folder] = FolderPreview.From(scan);
            }
            if (IsDisposed || cts.IsCancellationRequested) return;
            ApplyPayloadToUi();
            if (_payloadBlockMessage is null && folders.Any(f => _folderPreviews[f].ProblemCount > 0))
            {
                SetFooter("文件夹里有无法打包的条目，发送前会列出并请你确认。", isError: false);
            }
        }
        catch (OperationCanceledException)
        {
            // 换了内容或关闭窗口
        }
        catch (Exception ex)
        {
            if (!IsDisposed) SetFooter($"检查文件夹失败：{ex.Message}", isError: true);
        }
    }

    private void CancelFolderPreview()
    {
        var cts = _previewCts;
        _previewCts = null;
        if (cts is null) return;
        try { cts.Cancel(); } catch (ObjectDisposedException) { }
        cts.Dispose();
    }

    /// <summary>有读不到 / 链接等被跳过的条目时，在界面线程上让用户确认是否仍发送其余内容。</summary>
    private Task<bool> ConfirmSkippedOnUiAsync(string question, CancellationToken ct)
    {
        var tcs = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        // 关闭窗口 / 取消发送 / 退出登录时立即结束等待，发送流程随即进入确定的清理
        var reg = ct.Register(() => tcs.TrySetCanceled(ct));
        _ = tcs.Task.ContinueWith(_ => reg.Dispose(), TaskScheduler.Default);
        void Ask()
        {
            if (IsDisposed || ct.IsCancellationRequested)
            {
                tcs.TrySetResult(false);
                return;
            }
            var answer = MessageBox.Show(this, question, "小橘传书 · 部分内容无法打包", MessageBoxButtons.YesNo, MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2);
            tcs.TrySetResult(answer == DialogResult.Yes);
        }
        try
        {
            if (InvokeRequired) BeginInvoke(Ask);
            else Ask();
        }
        catch (Exception ex) when (ex is ObjectDisposedException or InvalidOperationException)
        {
            tcs.TrySetResult(false);
        }
        return tcs.Task;
    }

    private void PickFolderIntoPayload()
    {
        using var dlg = new FolderBrowserDialog
        {
            Description = "小橘传书 · 选择要发送的文件夹（自动打包成 .zip，打包后 ≤ 50 MB）",
            UseDescriptionForTitle = true,
            ShowNewFolderButton = false
        };
        if (dlg.ShowDialog(this) == DialogResult.OK && Directory.Exists(dlg.SelectedPath))
        {
            SetPayload(new DropPayload(DropPayloadKind.Files, FilePaths: new[] { dlg.SelectedPath }));
            SetFooter("已选择文件夹，点选目标即可打包发送。", isError: false);
        }
    }

    private void PickFilesIntoPayload()
    {
        using var dlg = new OpenFileDialog
        {
            Title = "小橘传书 · 选择要发送的文件（单文件 ≤ 50 MB）",
            Multiselect = true
        };
        if (dlg.ShowDialog(this) == DialogResult.OK && dlg.FileNames.Length > 0)
        {
            SetPayload(new DropPayload(DropPayloadKind.Files, FilePaths: dlg.FileNames));
            SetFooter($"已选择 {dlg.FileNames.Length} 个文件，点选目标即可发送。", isError: false);
        }
    }

    private void SetFooterSafe(string text, bool isError)
    {
        if (IsDisposed) return;
        if (InvokeRequired)
        {
            try
            {
                BeginInvoke(() =>
                {
                    if (!IsDisposed) SetFooter(text, isError);
                });
            }
            catch (ObjectDisposedException)
            {
                // Window closed while background thread reported progress
            }
            catch (InvalidOperationException)
            {
                // Handle already destroyed
            }
            return;
        }
        SetFooter(text, isError);
    }

    private void SetFooter(string text, bool isError)
    {
        _statusFooterLabel.Text = text;
        _statusFooterLabel.ForeColor = isError ? OrangeTheme.DangerText : OrangeTheme.InkSecondary;
    }

    private static string PlatformGlyph(string platform) => platform.ToLowerInvariant() switch
    {
        "iphone" or "android" or "harmony" => "机",
        "ipad" => "板",
        "windows" or "mac" or "linux" => "电",
        _ => "端"
    };

    private static string FormatSize(long bytes)
    {
        if (bytes < 1024) return $"{bytes} B";
        if (bytes < 1024 * 1024) return $"{bytes / 1024.0:F1} KB";
        return $"{bytes / (1024.0 * 1024.0):F1} MB";
    }
}
