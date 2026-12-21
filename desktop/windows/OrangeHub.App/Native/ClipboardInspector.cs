using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Windows.Forms;

namespace OrangeHub.App.Native;

public enum DropPayloadKind
{
    Empty,
    Text,
    Image,
    Files
}

public sealed record DropPayload(
    DropPayloadKind Kind,
    string? Text = null,
    byte[]? ImagePngBytes = null,
    string? ImageFilename = null,
    Size? ImageDimensions = null,
    IReadOnlyList<string>? FilePaths = null
)
{
    public bool IsEmpty => Kind == DropPayloadKind.Empty;
}

public static class ClipboardInspector
{
    public static DropPayload ReadCurrentClipboard()
    {
        try
        {
            if (Clipboard.ContainsFileDropList())
            {
                var rawList = Clipboard.GetFileDropList();
                var files = new List<string>();
                foreach (string? item in rawList)
                {
                    if (!string.IsNullOrWhiteSpace(item) && File.Exists(item))
                    {
                        files.Add(item);
                    }
                }

                if (files.Count > 0)
                {
                    return new DropPayload(DropPayloadKind.Files, FilePaths: files);
                }
            }

            if (Clipboard.ContainsImage())
            {
                using var image = Clipboard.GetImage();
                if (image is not null)
                {
                    using var ms = new MemoryStream();
                    image.Save(ms, ImageFormat.Png);
                    var stamp = DateTime.Now.ToString("yyyyMMdd-HHmmss");
                    return new DropPayload(
                        DropPayloadKind.Image,
                        ImagePngBytes: ms.ToArray(),
                        ImageFilename: $"screenshot-{stamp}.png",
                        ImageDimensions: image.Size);
                }
            }

            if (Clipboard.ContainsText())
            {
                var text = Clipboard.GetText();
                if (!string.IsNullOrWhiteSpace(text))
                {
                    return new DropPayload(DropPayloadKind.Text, Text: text);
                }
            }
        }
        catch
        {
            // Clipboard may be temporarily locked by another Windows process
        }

        return new DropPayload(DropPayloadKind.Empty);
    }
}
