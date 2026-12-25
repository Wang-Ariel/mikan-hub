using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.Windows.Forms;
using OrangeHub.App.UI;
using OrangeHub.Core.Config;
using OrangeHub.Core.Drop;

namespace OrangeHub.App.Notifications;

public sealed class NativeNotificationToast : Form
{
    private readonly IncomingDropNotification _notification;
    private readonly System.Windows.Forms.Timer _dismissTimer;
    private readonly ModernButton _primaryBtn;
    private readonly Label _subtitleLabel;

    protected override bool ShowWithoutActivation => true;

    public NativeNotificationToast(IncomingDropNotification notification)
    {
        _notification = notification ?? throw new ArgumentNullException(nameof(notification));

        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        ShowInTaskbar = false;
        TopMost = true;
        DoubleBuffered = true;
        BackColor = OrangeTheme.CardBg;
        Size = new Size(376, 152);

        var badge = new OrangeLogoBadge { Size = new Size(28, 28), Location = new Point(14, 14) };
        Controls.Add(badge);

        var senderLabel = BuildSenderLabel(notification.Item);
        var title = new Label
        {
            Text = $"小橘传书 · 来自 {senderLabel}",
            Font = OrangeTheme.UiFont(9.5f, FontStyle.Bold),
            ForeColor = OrangeTheme.InkPrimary,
            AutoSize = false,
            Location = new Point(50, 12),
            Size = new Size(288, 20),
            AutoEllipsis = true
        };
        Controls.Add(title);

        _subtitleLabel = new Label
        {
            Font = OrangeTheme.UiFont(8f),
            ForeColor = OrangeTheme.InkSecondary,
            AutoSize = false,
            Location = new Point(50, 31),
            Size = new Size(288, 16),
            AutoEllipsis = true
        };
        Controls.Add(_subtitleLabel);

        var closeBtn = new Label
        {
            Text = "✕",
            Font = OrangeTheme.UiFont(9f),
            ForeColor = OrangeTheme.InkSecondary,
            TextAlign = ContentAlignment.MiddleCenter,
            Cursor = Cursors.Hand,
            Location = new Point(342, 12),
            Size = new Size(22, 22)
        };
        closeBtn.Click += (_, _) => Close();
        Controls.Add(closeBtn);

        var previewPanel = new RoundedPanel
        {
            FillColor = OrangeTheme.PaperBg,
            BorderColor = OrangeTheme.BorderHairline,
            CornerRadius = 8,
            Location = new Point(14, 54),
            Size = new Size(348, 46)
        };
        var bodyLabel = new Label
        {
            Font = OrangeTheme.UiFont(8.8f),
            ForeColor = OrangeTheme.InkPrimary,
            AutoSize = false,
            Location = new Point(10, 6),
            Size = new Size(328, 34),
            AutoEllipsis = true
        };
        previewPanel.Controls.Add(bodyLabel);
        Controls.Add(previewPanel);

        _primaryBtn = new ModernButton
        {
            Primary = true,
            Size = new Size(96, 30),
            Location = new Point(266, 110),
            Font = OrangeTheme.UiFont(8.5f, FontStyle.Bold)
        };
        Controls.Add(_primaryBtn);

        var secondaryBtn = new ModernButton
        {
            Primary = false,
            Size = new Size(106, 30),
            Location = new Point(152, 110),
            Font = OrangeTheme.UiFont(8.5f),
            Visible = false
        };
        Controls.Add(secondaryBtn);

        if (notification.Item.IsText)
        {
            _subtitleLabel.Text = "收到文字内容";
            bodyLabel.Text = notification.Item.Text ?? string.Empty;
            _primaryBtn.Text = "一键复制";
            _primaryBtn.Click += (_, _) => CopyTextAndClose();
        }
        else if (!string.IsNullOrWhiteSpace(notification.DownloadError))
        {
            _subtitleLabel.Text = "附件下载失败";
            _subtitleLabel.ForeColor = OrangeTheme.DangerText;
            bodyLabel.Text = $"{notification.Item.Filename ?? "文件"}：{notification.DownloadError}";
            _primaryBtn.Text = "知道了";
            _primaryBtn.Click += (_, _) => Close();
        }
        else if (!string.IsNullOrWhiteSpace(notification.LocalFilePath))
        {
            _subtitleLabel.Text = $"已保存到 {ShellPaths.DescribeDirectory(Path.GetDirectoryName(notification.LocalFilePath))} · {FormatSize(notification.Item.Size)}";
            bodyLabel.Text = Path.GetFileName(notification.LocalFilePath);
            _primaryBtn.Text = "打开文件";
            _primaryBtn.Click += (_, _) => OpenFileAndClose();
            secondaryBtn.Text = "打开所在目录";
            secondaryBtn.Visible = true;
            secondaryBtn.Click += (_, _) => RevealFolderAndClose();
        }
        else
        {
            _subtitleLabel.Text = "收到新附件";
            bodyLabel.Text = notification.Item.Filename ?? "附件";
            _primaryBtn.Text = "知道了";
            _primaryBtn.Click += (_, _) => Close();
        }

        _dismissTimer = new System.Windows.Forms.Timer { Interval = 10_000 };
        _dismissTimer.Tick += (_, _) =>
        {
            _dismissTimer.Stop();
            Close();
        };

        MouseEnter += (_, _) => _dismissTimer.Stop();
        MouseLeave += (_, _) => _dismissTimer.Start();
        Load += (_, _) =>
        {
            var area = Screen.PrimaryScreen?.WorkingArea ?? new Rectangle(0, 0, 1280, 720);
            Location = new Point(area.Right - Width - 16, area.Bottom - Height - 16);
            _dismissTimer.Start();
        };
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _dismissTimer.Stop();
            _dismissTimer.Dispose();
        }
        base.Dispose(disposing);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        using var pen = new Pen(OrangeTheme.BorderHairline, 1.5f);
        e.Graphics.DrawRectangle(pen, 0, 0, Width - 1, Height - 1);
    }

    private void CopyTextAndClose()
    {
        try
        {
            if (_notification.Item.Text is not null)
            {
                Clipboard.SetText(_notification.Item.Text);
                _primaryBtn.Text = "已复制 ✓";
                _primaryBtn.Enabled = false;
                _dismissTimer.Interval = 900;
                _dismissTimer.Start();
                return;
            }
            Close();
        }
        catch (Exception ex)
        {
            _dismissTimer.Stop();
            _subtitleLabel.Text = $"复制到剪贴板失败：{ex.Message}";
            _subtitleLabel.ForeColor = OrangeTheme.DangerText;
        }
    }

    private void OpenFileAndClose()
    {
        try
        {
            if (string.IsNullOrWhiteSpace(_notification.LocalFilePath) || !File.Exists(_notification.LocalFilePath))
            {
                throw new FileNotFoundException("文件已不存在或被移动", _notification.LocalFilePath);
            }

            Process.Start(new ProcessStartInfo { FileName = _notification.LocalFilePath, UseShellExecute = true });
            Close();
        }
        catch (Exception ex)
        {
            _dismissTimer.Stop();
            _subtitleLabel.Text = $"打开文件失败：{ex.Message}";
            _subtitleLabel.ForeColor = OrangeTheme.DangerText;
        }
    }

    private void RevealFolderAndClose()
    {
        try
        {
            if (string.IsNullOrWhiteSpace(_notification.LocalFilePath))
            {
                throw new InvalidOperationException("文件路径为空");
            }

            if (File.Exists(_notification.LocalFilePath))
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = "explorer.exe",
                    Arguments = $"/select,\"{_notification.LocalFilePath}\"",
                    UseShellExecute = true
                });
            }
            else
            {
                var dir = Path.GetDirectoryName(_notification.LocalFilePath);
                if (string.IsNullOrWhiteSpace(dir) || !Directory.Exists(dir))
                {
                    throw new DirectoryNotFoundException("收件目录不存在");
                }
                Process.Start(new ProcessStartInfo { FileName = dir, UseShellExecute = true });
            }
            Close();
        }
        catch (Exception ex)
        {
            _dismissTimer.Stop();
            _subtitleLabel.Text = $"打开目录失败：{ex.Message}";
            _subtitleLabel.ForeColor = OrangeTheme.DangerText;
        }
    }

    private static string BuildSenderLabel(DropItem item)
    {
        if (!string.IsNullOrWhiteSpace(item.FromUserName) && !string.IsNullOrWhiteSpace(item.FromDeviceName))
            return $"{item.FromUserName} ({item.FromDeviceName})";
        return item.FromDeviceName ?? item.FromUserName ?? "家庭设备";
    }

    private static string FormatSize(long bytes)
    {
        if (bytes < 1024) return $"{bytes} B";
        if (bytes < 1024 * 1024) return $"{bytes / 1024.0:F1} KB";
        return $"{bytes / (1024.0 * 1024.0):F1} MB";
    }
}
