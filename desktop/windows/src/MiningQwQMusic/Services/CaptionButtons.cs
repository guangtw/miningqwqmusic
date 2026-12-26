using System.Runtime.InteropServices;
using Windows.Graphics;

namespace MiningQwQMusic.Services;

internal static class CaptionButtons
{
    private static readonly Dictionary<nint, (int Left, int Top, int Right, int Bottom, int Radius)> cuts = [];

    // DWM returns the three buttons as one physical rectangle relative to the window, including its frame.
    internal static SizeInt32 Measure(nint hwnd, int fallbackWidth, int fallbackHeight)
    {
        if (DwmGetWindowAttribute(hwnd, 5, out var buttons, Marshal.SizeOf<Rect>()) == 0 &&
            buttons.Right > buttons.Left && buttons.Bottom > buttons.Top &&
            GetWindowRect(hwnd, out var window) && GetClientRect(hwnd, out var client))
        {
            var point = new Point { X = window.Left + buttons.Left, Y = window.Top + buttons.Bottom };
            if (ScreenToClient(hwnd, ref point))
            {
                var width = client.Right - point.X;
                if (width > 0 && width <= client.Right && point.Y > 0 && point.Y <= client.Bottom)
                    return new SizeInt32(width, point.Y);
            }
        }
        return new SizeInt32(fallbackWidth, fallbackHeight);
    }

    /// <summary>
    /// The Windows App SDK draws the buttons in a child window of its own, so the XAML clip cannot reach
    /// the red hover fill of the close button. Cut that window along the outline instead; radius 0 removes
    /// the cut. The class name is internal to the SDK: when it is missing, nothing is changed.
    /// </summary>
    internal static void FollowOutline(nint hwnd, int contentTop, int radiusPixels)
    {
        if (!GetClientRect(hwnd, out var client)) return;
        EnumChildProc visit = (child, _) =>
        {
            var name = new char[64];
            var length = GetClassName(child, name, name.Length);
            if (new string(name, 0, length) is not ("ReunionWindowingCaptionControls" or "ReunionCaptionControlsWindow")) return true;
            var corner = new Point();
            if (!GetWindowRect(child, out var bounds) || !ClientToScreen(hwnd, ref corner)) return true;
            var outline = WindowShape.CaptionOutline((bounds.Left - corner.X, bounds.Top - corner.Y, bounds.Right - corner.X, bounds.Bottom - corner.Y),
                client.Right, contentTop, radiusPixels);
            if (outline is not { } shape)
            {
                if (cuts.Remove(child)) SetWindowRgn(child, 0, true);
                return true;
            }
            var cut = (shape.Left, shape.Top, shape.Right, shape.Bottom, radiusPixels);
            if (cuts.TryGetValue(child, out var current) && current == cut) return true;
            var region = CreateRoundRectRgn(shape.Left, shape.Top, shape.Right, shape.Bottom, radiusPixels * 2, radiusPixels * 2);
            // The window owns the region once the call succeeds.
            if (region != 0 && SetWindowRgn(child, region, true) != 0) cuts[child] = cut;
            else DeleteObject(region);
            return true;
        };
        EnumChildWindows(hwnd, visit, 0);
        GC.KeepAlive(visit);
    }

    [StructLayout(LayoutKind.Sequential)] private struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] private struct Point { public int X, Y; }
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(nint hwnd, uint attribute, out Rect rect, int size);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(nint hwnd, out Rect rect);
    [DllImport("user32.dll")] private static extern bool GetClientRect(nint hwnd, out Rect rect);
    [DllImport("user32.dll")] private static extern bool ScreenToClient(nint hwnd, ref Point point);
    [DllImport("user32.dll")] private static extern bool ClientToScreen(nint hwnd, ref Point point);
    [UnmanagedFunctionPointer(CallingConvention.Winapi)] [return: MarshalAs(UnmanagedType.Bool)] private delegate bool EnumChildProc(nint hwnd, nint parameter);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(nint parent, EnumChildProc callback, nint parameter);
    [DllImport("user32.dll", EntryPoint = "GetClassNameW", CharSet = CharSet.Unicode)] private static extern int GetClassName(nint hwnd, [Out] char[] name, int length);
    [DllImport("user32.dll")] private static extern int SetWindowRgn(nint hwnd, nint region, [MarshalAs(UnmanagedType.Bool)] bool redraw);
    [DllImport("gdi32.dll")] private static extern nint CreateRoundRectRgn(int left, int top, int right, int bottom, int width, int height);
    [DllImport("gdi32.dll")] private static extern bool DeleteObject(nint handle);
}
