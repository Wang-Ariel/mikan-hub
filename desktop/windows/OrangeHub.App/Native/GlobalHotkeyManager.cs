using System.Runtime.InteropServices;
using System.Windows.Forms;

namespace OrangeHub.App.Native;

/// <summary>
/// Registers a user-level Win32 global hotkey (default Ctrl+Alt+V) via a hidden NativeWindow.
/// </summary>
public sealed class GlobalHotkeyManager : NativeWindow, IDisposable
{
    private const int WmHotkey = 0x0312;
    private const int HotkeyId = 0x4F48; // "OH"

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool RegisterHotKey(IntPtr hWnd, int id, uint fsModifiers, uint vk);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool UnregisterHotKey(IntPtr hWnd, int id);

    private bool _registered;
    private bool _disposed;

    public event Action? HotkeyPressed;

    public GlobalHotkeyManager()
    {
        CreateHandle(new CreateParams
        {
            Caption = "OrangeHubHotkeySink"
        });
    }

    public bool TryRegister(uint modifiers, uint virtualKey)
    {
        Unregister();
        if (Handle == IntPtr.Zero) return false;
        _registered = RegisterHotKey(Handle, HotkeyId, modifiers, virtualKey);
        return _registered;
    }

    public void Unregister()
    {
        if (_registered && Handle != IntPtr.Zero)
        {
            UnregisterHotKey(Handle, HotkeyId);
            _registered = false;
        }
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WmHotkey && m.WParam.ToInt32() == HotkeyId)
        {
            HotkeyPressed?.Invoke();
            return;
        }
        base.WndProc(ref m);
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        Unregister();
        if (Handle != IntPtr.Zero)
        {
            DestroyHandle();
        }
    }
}
