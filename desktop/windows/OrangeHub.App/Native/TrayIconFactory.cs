using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using OrangeHub.Core.Drop;

namespace OrangeHub.App.Native;

public static class TrayIconFactory
{
    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool DestroyIcon(IntPtr hIcon);

    public static Icon CreateStatusIcon(DropConnectionState state)
    {
        using var bmp = new Bitmap(32, 32);
        using var g = Graphics.FromImage(bmp);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.Clear(Color.Transparent);

        // Main warm orange citrus emblem
        var baseColor = state is DropConnectionState.Unauthenticated or DropConnectionState.DeviceRemoved
            ? Color.FromArgb(255, 152, 160, 170)
            : Color.FromArgb(255, 232, 122, 53);

        using (var bodyBrush = new SolidBrush(baseColor))
        {
            g.FillEllipse(bodyBrush, 2, 5, 25, 25);
        }

        // Tiny green leaf at top of the orange
        using (var leafBrush = new SolidBrush(Color.FromArgb(255, 58, 166, 98)))
        {
            g.FillEllipse(leafBrush, 13, 1, 9, 6);
        }

        // Crisp white paper-plane / transfer arrow glyph inside
        using (var arrowPen = new Pen(Color.White, 2.4f) { StartCap = LineCap.Round, EndCap = LineCap.Round, LineJoin = LineJoin.Round })
        {
            g.DrawLines(arrowPen, new[]
            {
                new PointF(9, 18),
                new PointF(19, 13),
                new PointF(15, 23)
            });
            g.DrawLine(arrowPen, new PointF(12.5f, 18.5f), new PointF(19, 13));
        }

        // Status indicator dot at bottom-right
        var dotColor = state switch
        {
            DropConnectionState.Connected => Color.FromArgb(255, 24, 160, 88),
            DropConnectionState.Connecting or DropConnectionState.Reconnecting => Color.FromArgb(255, 240, 160, 32),
            DropConnectionState.DeviceRemoved => Color.FromArgb(255, 217, 72, 72),
            _ => Color.FromArgb(255, 130, 138, 148)
        };

        using (var ringBrush = new SolidBrush(Color.White))
        using (var dotBrush = new SolidBrush(dotColor))
        {
            g.FillEllipse(ringBrush, 20, 20, 11, 11);
            g.FillEllipse(dotBrush, 22, 22, 7, 7);
        }

        var hIcon = bmp.GetHicon();
        try
        {
            using var tempIcon = Icon.FromHandle(hIcon);
            return (Icon)tempIcon.Clone();
        }
        finally
        {
            DestroyIcon(hIcon);
        }
    }
}
