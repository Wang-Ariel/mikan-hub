using System.Drawing;
using System.Drawing.Drawing2D;
using System.Windows.Forms;
using OrangeHub.Core.Drop;

namespace OrangeHub.App.UI;

public static class OrangeTheme
{
    public static readonly Color PaperBg = Color.FromArgb(250, 248, 244);
    public static readonly Color CardBg = Color.White;
    public static readonly Color SubtleSurface = Color.FromArgb(244, 239, 231);
    public static readonly Color BorderHairline = Color.FromArgb(229, 221, 209);
    public static readonly Color AccentOrange = Color.FromArgb(232, 122, 53);
    public static readonly Color AccentOrangeHover = Color.FromArgb(214, 105, 36);
    public static readonly Color AccentOrangeSoft = Color.FromArgb(255, 243, 232);
    public static readonly Color InkPrimary = Color.FromArgb(31, 35, 40);
    public static readonly Color InkSecondary = Color.FromArgb(107, 101, 93);
    public static readonly Color OnlineGreen = Color.FromArgb(24, 160, 88);
    public static readonly Color OfflineGray = Color.FromArgb(176, 182, 190);
    public static readonly Color WarningBg = Color.FromArgb(255, 246, 229);
    public static readonly Color WarningBorder = Color.FromArgb(229, 162, 60);
    public static readonly Color WarningText = Color.FromArgb(138, 82, 0);
    public static readonly Color DangerText = Color.FromArgb(201, 59, 59);

    public static Font UiFont(float size, FontStyle style = FontStyle.Regular) =>
        new("Microsoft YaHei UI", size, style, GraphicsUnit.Point);

    public static GraphicsPath CreateRoundedRect(Rectangle rect, int radius)
    {
        var path = new GraphicsPath();
        var d = Math.Max(2, radius * 2);
        var r = new Rectangle(rect.X, rect.Y, rect.Width - 1, rect.Height - 1);
        path.AddArc(r.X, r.Y, d, d, 180, 90);
        path.AddArc(r.Right - d, r.Y, d, d, 270, 90);
        path.AddArc(r.Right - d, r.Bottom - d, d, d, 0, 90);
        path.AddArc(r.X, r.Bottom - d, d, d, 90, 90);
        path.CloseFigure();
        return path;
    }
}

public sealed class RoundedPanel : Panel
{
    public Color FillColor { get; set; } = OrangeTheme.CardBg;
    public Color BorderColor { get; set; } = OrangeTheme.BorderHairline;
    public int CornerRadius { get; set; } = 12;

    public RoundedPanel()
    {
        DoubleBuffered = true;
        BackColor = Color.Transparent;
        SetStyle(ControlStyles.AllPaintingInWmPaint | ControlStyles.UserPaint | ControlStyles.OptimizedDoubleBuffer | ControlStyles.ResizeRedraw, true);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        using var path = OrangeTheme.CreateRoundedRect(ClientRectangle, CornerRadius);
        using var fill = new SolidBrush(FillColor);
        using var pen = new Pen(BorderColor, 1f);
        e.Graphics.FillPath(fill, path);
        e.Graphics.DrawPath(pen, path);
    }
}

public sealed class OrangeLogoBadge : Control
{
    public OrangeLogoBadge()
    {
        DoubleBuffered = true;
        Size = new Size(42, 42);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        e.Graphics.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;
        using var path = OrangeTheme.CreateRoundedRect(ClientRectangle, Math.Max(8, Width / 3));
        using var brush = new SolidBrush(OrangeTheme.AccentOrange);
        e.Graphics.FillPath(brush, path);

        using var leafBrush = new SolidBrush(Color.FromArgb(62, 174, 102));
        e.Graphics.FillEllipse(leafBrush, Width * 0.56f, Height * 0.10f, Width * 0.24f, Height * 0.14f);

        using var font = OrangeTheme.UiFont(Math.Max(11f, Width * 0.36f), FontStyle.Bold);
        TextRenderer.DrawText(e.Graphics, "橘", font, ClientRectangle, Color.White,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
    }
}

public sealed class ModernButton : Control
{
    public bool Primary { get; set; } = true;
    public int CornerRadius { get; set; } = 9;
    private bool _hovered;

    public ModernButton()
    {
        DoubleBuffered = true;
        Cursor = Cursors.Hand;
        Font = OrangeTheme.UiFont(9.5f, FontStyle.Bold);
        Size = new Size(130, 36);
    }

    protected override void OnMouseEnter(EventArgs e)
    {
        _hovered = true;
        Invalidate();
        base.OnMouseEnter(e);
    }

    protected override void OnMouseLeave(EventArgs e)
    {
        _hovered = false;
        Invalidate();
        base.OnMouseLeave(e);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        e.Graphics.SmoothingMode = SmoothingMode.AntiAlias;
        e.Graphics.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;

        Color bg;
        Color fg;
        Color border;
        if (!Enabled)
        {
            bg = Primary ? Color.FromArgb(241, 185, 148) : OrangeTheme.SubtleSurface;
            fg = Primary ? Color.White : Color.FromArgb(160, 155, 148);
            border = OrangeTheme.BorderHairline;
        }
        else if (Primary)
        {
            bg = _hovered ? OrangeTheme.AccentOrangeHover : OrangeTheme.AccentOrange;
            fg = Color.White;
            border = bg;
        }
        else
        {
            bg = _hovered ? OrangeTheme.SubtleSurface : OrangeTheme.CardBg;
            fg = OrangeTheme.InkPrimary;
            border = OrangeTheme.BorderHairline;
        }

        using var path = OrangeTheme.CreateRoundedRect(ClientRectangle, CornerRadius);
        using var fill = new SolidBrush(bg);
        e.Graphics.FillPath(fill, path);
        if (!Primary)
        {
            using var pen = new Pen(border, 1f);
            e.Graphics.DrawPath(pen, path);
        }

        TextRenderer.DrawText(e.Graphics, Text, Font, ClientRectangle, fg,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis);
    }
}

public sealed class DeviceTargetCard : Control
{
    public string GlyphText { get; set; } = "端";
    public string DeviceTitle { get; set; } = string.Empty;
    public string DeviceSubtitle { get; set; } = string.Empty;
    public bool IsOnline { get; set; }
    public string? BadgeText { get; set; }
    public DropTarget Target { get; set; } = null!;

    private bool _hovered;

    public DeviceTargetCard()
    {
        DoubleBuffered = true;
        Cursor = Cursors.Hand;
        Height = 54;
        Margin = new Padding(0, 0, 0, 6);
    }

    protected override void OnMouseEnter(EventArgs e)
    {
        _hovered = true;
        Invalidate();
        base.OnMouseEnter(e);
    }

    protected override void OnMouseLeave(EventArgs e)
    {
        _hovered = false;
        Invalidate();
        base.OnMouseLeave(e);
    }

    // 发送中或内容被拦下（如空文件夹）时整组卡片禁用：不响应悬停，「发送 →」变灰
    protected override void OnEnabledChanged(EventArgs e)
    {
        _hovered = false;
        Cursor = Enabled ? Cursors.Hand : Cursors.Default;
        Invalidate();
        base.OnEnabledChanged(e);
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.TextRenderingHint = System.Drawing.Text.TextRenderingHint.ClearTypeGridFit;

        var bg = _hovered && Enabled ? OrangeTheme.AccentOrangeSoft : OrangeTheme.CardBg;
        var border = _hovered ? OrangeTheme.AccentOrange : OrangeTheme.BorderHairline;

        using var cardPath = OrangeTheme.CreateRoundedRect(ClientRectangle, 11);
        using var fill = new SolidBrush(bg);
        using var pen = new Pen(border, _hovered ? 1.4f : 1f);
        g.FillPath(fill, cardPath);
        g.DrawPath(pen, cardPath);

        // Left avatar tile
        var avatarRect = new Rectangle(12, 10, 34, 34);
        using var avatarPath = OrangeTheme.CreateRoundedRect(avatarRect, 9);
        using var avatarBrush = new SolidBrush(_hovered ? Color.White : OrangeTheme.SubtleSurface);
        g.FillPath(avatarBrush, avatarPath);
        using var glyphFont = OrangeTheme.UiFont(10.5f, FontStyle.Bold);
        TextRenderer.DrawText(g, GlyphText, glyphFont, avatarRect, OrangeTheme.InkPrimary,
            TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter);

        // Title + optional "上次" badge
        var textLeft = 58;
        var rightActionWidth = 72;
        var titleMaxW = Math.Max(60, Width - textLeft - rightActionWidth);

        using var titleFont = OrangeTheme.UiFont(9.5f, FontStyle.Bold);
        var titleSize = TextRenderer.MeasureText(g, DeviceTitle, titleFont, new Size(titleMaxW, 24), TextFormatFlags.NoPadding);
        var titleRect = new Rectangle(textLeft, 10, Math.Min(titleMaxW, titleSize.Width + 6), 22);
        TextRenderer.DrawText(g, DeviceTitle, titleFont, titleRect, OrangeTheme.InkPrimary,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPadding);

        if (!string.IsNullOrWhiteSpace(BadgeText))
        {
            var badgeX = Math.Min(Width - rightActionWidth - 40, titleRect.Right + 6);
            var badgeRect = new Rectangle(badgeX, 12, 36, 18);
            using var badgePath = OrangeTheme.CreateRoundedRect(badgeRect, 5);
            using var badgeBg = new SolidBrush(OrangeTheme.AccentOrangeSoft);
            g.FillPath(badgeBg, badgePath);
            using var badgeFont = OrangeTheme.UiFont(7.5f, FontStyle.Bold);
            TextRenderer.DrawText(g, BadgeText, badgeFont, badgeRect, OrangeTheme.AccentOrange,
                TextFormatFlags.HorizontalCenter | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
        }

        // Online dot + subtitle
        using var dotBrush = new SolidBrush(IsOnline ? OrangeTheme.OnlineGreen : OrangeTheme.OfflineGray);
        g.FillEllipse(dotBrush, textLeft, 34, 7, 7);

        using var subFont = OrangeTheme.UiFont(8.2f, FontStyle.Regular);
        var subRect = new Rectangle(textLeft + 12, 29, Width - textLeft - rightActionWidth - 12, 18);
        TextRenderer.DrawText(g, DeviceSubtitle, subFont, subRect, OrangeTheme.InkSecondary,
            TextFormatFlags.Left | TextFormatFlags.VerticalCenter | TextFormatFlags.EndEllipsis | TextFormatFlags.NoPadding);

        // Right "发送 →"
        using var actionFont = OrangeTheme.UiFont(8.8f, FontStyle.Bold);
        var actionRect = new Rectangle(Width - rightActionWidth, 0, rightActionWidth - 12, Height);
        TextRenderer.DrawText(g, "发送 →", actionFont, actionRect, Enabled ? OrangeTheme.AccentOrange : OrangeTheme.OfflineGray,
            TextFormatFlags.Right | TextFormatFlags.VerticalCenter | TextFormatFlags.NoPadding);
    }
}
