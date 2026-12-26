using System.Numerics;
using System.Runtime.InteropServices;
using Microsoft.UI.Composition;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Input;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Hosting;
using Microsoft.UI.Xaml.Media;
using Windows.Graphics;
using Color = Windows.UI.Color;

namespace MiningQwQMusic.Services;

/// <summary>
/// Gives the main window larger corners than Windows offers, and no shadow. The window keeps the styles of
/// a normal one, so Windows still resizes, snaps, maximizes and animates it, but its frame is reduced to
/// nothing: the page covers the whole window. The system shadow and the border of Windows 10 hang on that
/// frame and go with it. What is left is transparent, clipped to the radius and outlined by a hairline.
/// Maximized, snapped and full screen windows have square corners.
/// </summary>
internal sealed class WindowEdge : IDisposable
{
    private const double HairlineOpacity = 0.14;
    private const string SmokeKey = "ContentDialogSmokeFill";
    private const nuint SubclassId = 74;

    private readonly nint hwnd;
    private readonly int preferred;
    private readonly AppWindow appWindow;
    private readonly Action regionsChanged;
    private readonly SubclassProc callback;
    private readonly DispatcherQueue dispatcher;
    private readonly DispatcherQueueTimer captionTimer;
    private bool captionHidden, revealingCaption;
    private readonly Windows.UI.ViewManagement.AccessibilitySettings accessibility = new();
    private readonly SolidColorBrush hairline = new() { Opacity = HairlineOpacity };
    private readonly Grid root, host = new();
    private readonly Border smoke, line;
    private WebView2? web;
    private RectangleClip? webClip;
    private (int Width, int Height, int Radius) windowCut;
    private (int Radius, bool HighContrast)? applied;
    private int radius;
    private double scale = 1;
    private bool frameless, highContrast, scheduled, failed, disposed;

    /// <summary>Widths of the resize border and its corners in physical pixels; 0 while Windows has its own frame.</summary>
    internal int BorderPixels => frameless ? (int)Math.Ceiling(WindowShape.Border * scale) : 0;
    internal int CornerPixels => frameless ? (int)Math.Ceiling(WindowShape.Corner(radius) * scale) : 0;
    internal int RadiusPixels => frameless ? (int)Math.Round(radius * scale) : 0;
    internal bool Concentric => frameless && radius == WindowShape.Largest;

    /// <summary>Returns null, leaving the window untouched, when the preference is off or the system is too old.</summary>
    internal static WindowEdge? TryCreate(Window window, Grid root, nint hwnd, int preferred, Action regionsChanged)
    {
        if (!WindowShape.IsAvailable(preferred, Environment.OSVersion.Version.Build)) return null;
        try { return new WindowEdge(window, root, hwnd, preferred, regionsChanged, ClearBackdrop.Create()); }
        catch (Exception ex)
        {
            Diagnostics.Log("初始化窗口圆角", ex);
            window.SystemBackdrop = null;
            if (window.Content != root)
            {
                (root.Parent as Panel)?.Children.Remove(root);
                window.Content = root;
            }
            return null;
        }
    }

    private WindowEdge(Window window, Grid root, nint hwnd, int preferred, Action regionsChanged, ClearBackdrop backdrop)
    {
        this.root = root;
        this.hwnd = hwnd;
        this.preferred = preferred;
        this.regionsChanged = regionsChanged;
        appWindow = window.AppWindow;
        dispatcher = window.DispatcherQueue;
        captionTimer = dispatcher.CreateTimer();
        captionTimer.Interval = TimeSpan.FromMilliseconds(950);
        captionTimer.IsRepeating = false;
        captionTimer.Tick += (_, _) => HideCaptionWhenIdle();
        callback = WindowMessage;

        // Same tint as the dialog overlay of WinUI, which is a plain rectangle and would fill the cut-outs.
        smoke = new Border { IsHitTestVisible = false, Opacity = 0, OpacityTransition = new ScalarTransition(), Background = new SolidColorBrush(Color.FromArgb(77, 0, 0, 0)) };
        line = new Border { IsHitTestVisible = false, BorderBrush = hairline };

        window.Content = null;
        host.Children.Add(root);
        host.Children.Add(smoke);
        host.Children.Add(line);
        window.Content = host;
        window.SystemBackdrop = backdrop;

        host.SizeChanged += (_, _) => Refresh();
        host.Loaded += (_, _) => { host.XamlRoot.Changed += (_, _) => Refresh(); Refresh(); };
        appWindow.Changed += (_, args) =>
        {
            if (args.DidSizeChange || args.DidPresenterChange || args.DidVisibilityChange) Refresh();
            // Snapping can report its new place before the window counts as snapped, so look again afterwards.
            if (args.DidSizeChange || args.DidPresenterChange || args.DidPositionChange) Schedule();
        };
        // Last, so that a failure above leaves no callback behind.
        if (!SetWindowSubclass(hwnd, callback, SubclassId, 0)) throw new InvalidOperationException("SetWindowSubclass failed");
        BlendWithDesktop();
        Refresh();
        captionTimer.Start();
    }

    /// <summary>Clips this WebView2. Call again once it has loaded a page and whenever the control is replaced.</summary>
    internal void Follow(WebView2 view)
    {
        if (web != view)
        {
            if (web is not null) web.SizeChanged -= WebSizeChanged;
            web = view;
            web.SizeChanged += WebSizeChanged;
        }
        Refresh();
    }

    internal void SetInk(Color ink) => hairline.Color = ink;

    /// <summary>Call around every ContentDialog: the overlay is drawn here, inside the outline.</summary>
    internal void ShowSmoke(bool visible)
    {
        if (disposed) return;
        var resources = Application.Current.Resources;
        if (visible)
        {
            // High contrast has its own overlay colour and square corners.
            if (accessibility.HighContrast) { resources.Remove(SmokeKey); return; }
            resources[SmokeKey] = new SolidColorBrush(Color.FromArgb(0, 0, 0, 0));
        }
        smoke.Opacity = visible ? 1 : 0;
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        captionTimer.Stop();
        if (web is not null) web.SizeChanged -= WebSizeChanged;
        web = null;
        RemoveWindowSubclass(hwnd, callback, SubclassId);
    }

    private void WebSizeChanged(object sender, SizeChangedEventArgs args) => Refresh();

    private bool NearCaption()
    {
        if (!GetCursorPos(out var point) || !ScreenToClient(hwnd, ref point) || !GetClientRect(hwnd, out var client)) return false;
        return point.X >= client.Right - Math.Max(appWindow.TitleBar.RightInset, 138 * scale) - 36 * scale &&
               point.X < client.Right && point.Y >= 0 && point.Y < 56 * scale;
    }

    private void HideCaptionWhenIdle()
    {
        if (disposed || highContrast || appWindow.Presenter.Kind == AppWindowPresenterKind.FullScreen) return;
        if (NearCaption()) { captionTimer.Start(); return; }
        SetCaptionHidden(true);
    }

    private void SetCaptionHidden(bool hidden)
    {
        if (disposed || captionHidden == hidden) return;
        // Collapse the controls themselves, never leave an invisible Close hit target.
        try { appWindow.TitleBar.PreferredHeightOption = hidden ? TitleBarHeightOption.Collapsed : TitleBarHeightOption.Standard; }
        catch (Exception ex) { Diagnostics.Log("调整窗口按钮", ex); return; }
        captionHidden = hidden;
        if (!hidden) { Schedule(); captionTimer.Start(); }
    }

    internal void RevealCaption()
    {
        if (disposed || !captionHidden || revealingCaption || appWindow.Presenter.Kind == AppWindowPresenterKind.FullScreen) return;
        revealingCaption = dispatcher.TryEnqueue(() => { revealingCaption = false; SetCaptionHidden(false); });
    }

    private void Schedule()
    {
        if (scheduled || disposed) return;
        scheduled = dispatcher.TryEnqueue(DispatcherQueuePriority.Low, () => { scheduled = false; Refresh(true); });
    }

    /// <param name="settled">Follow-up pass: only the caption buttons are looked at again if the state is the same.</param>
    private void Refresh(bool settled = false)
    {
        if (disposed || IsIconic(hwnd)) return;
        // The outline is decoration: a failure here must never take the player down.
        try
        {
            var state = Measure();
            if (settled && applied == state && frameless == CanDropFrame()) ClipCaption();
            else Apply(state);
        }
        catch (Exception ex)
        {
            if (!failed) Diagnostics.Log("更新窗口圆角", ex);
            failed = true;
        }
    }

    private (int Radius, bool HighContrast) Measure()
    {
        highContrast = accessibility.HighContrast;
        return (WindowShape.Radius(preferred, Environment.OSVersion.Version.Build, IsZoomed(hwnd), IsWindowArranged(hwnd),
            appWindow.Presenter.Kind == AppWindowPresenterKind.FullScreen, highContrast), highContrast);
    }

    private void Apply((int Radius, bool HighContrast) state)
    {
        var previous = (BorderPixels, CornerPixels, RadiusPixels);
        radius = state.Radius;
        scale = host.XamlRoot?.RasterizationScale ?? Math.Max(96, GetDpiForWindow(hwnd)) / 96d;

        var corners = new CornerRadius(radius);
        root.CornerRadius = smoke.CornerRadius = line.CornerRadius = corners;

        if (applied != state)
        {
            applied = state;
            if (highContrast) SetCaptionHidden(false);
            else if (!captionHidden) captionTimer.Start();
            // Windows 11 gives every window it rounds a shadow and a border, frame or not. Windows 10 ignores both.
            SetAttribute(33, highContrast ? 0 : 1);
            SetAttribute(34, unchecked((int)(highContrast ? 0xFFFFFFFF : 0xFFFFFFFE)));
        }
        // Windows only asks for the frame again when the window changes size, so ask for it here.
        if (frameless != CanDropFrame()) SetWindowPos(hwnd, 0, 0, 0, 0, 0, 0x1 | 0x2 | 0x4 | 0x10 | 0x20);
        // One physical pixel at every scale. Snapped windows are square but still need an edge next to their neighbour.
        line.BorderThickness = new Thickness(frameless ? 1 / scale : 0);
        ClipWindow();
        ClipWebView();
        ClipCaption();
        if ((BorderPixels, CornerPixels, RadiusPixels) != previous) regionsChanged();
    }

    // WebView2 and XAML clips leave the backing HWND rectangular. After a focus
    // change Windows can paint its frame into those transparent corners.
    private void ClipWindow()
    {
        var size = appWindow.Size;
        // Keep the binary region just outside the antialiased XAML outline.
        var pixels = Math.Max(0, RadiusPixels - 2);
        var cut = frameless && pixels > 0 && size.Width > 0 && size.Height > 0
            ? (size.Width, size.Height, pixels) : default;
        if (windowCut == cut) return;
        var region = cut == default ? 0 : CreateRoundRectRgn(0, 0, size.Width + 1, size.Height + 1, 2 * pixels, 2 * pixels);
        if (cut != default && region == 0) return;
        // SetWindowRgn synchronously sends window-position notifications. Mark the
        // new size first; ownership of a non-null region passes to Windows on success.
        var previous = windowCut;
        windowCut = cut;
        if (SetWindowRgn(hwnd, region, true) != 0) return;
        windowCut = previous;
        if (region != 0) DeleteObject(region);
    }

    /// <summary>
    /// WebView2 is composed underneath the XAML surface and only takes the rectangle of its parent's clip,
    /// not the rounding, once the window has a backdrop (microsoft-ui-xaml#9516). Its own visual, which is
    /// measured in physical pixels, needs the rounded clip.
    /// </summary>
    private void ClipWebView()
    {
        if (web is null || web.ActualWidth <= 0 || web.ActualHeight <= 0 ||
            ElementCompositionPreview.GetElementChildVisual(web) is not { } visual) return;
        if (radius == 0) { visual.Clip = null; return; }
        webClip ??= visual.Compositor.CreateRectangleClip();
        webClip.Right = (float)(web.ActualWidth * scale);
        webClip.Bottom = (float)(web.ActualHeight * scale);
        webClip.TopLeftRadius = webClip.TopRightRadius = webClip.BottomLeftRadius = webClip.BottomRightRadius = new Vector2((float)(radius * scale));
        visual.Clip = webClip;
    }

    private void ClipCaption()
    {
        if (!GetClientRect(hwnd, out var client)) return;
        // WinUI leaves one pixel row above its content while the window is not maximized.
        var top = Math.Clamp(client.Bottom - (int)Math.Round(host.ActualHeight * scale), 0, 2);
        CaptionButtons.FollowOutline(hwnd, top, (int)Math.Round(radius * scale));
    }

    /// <summary>
    /// Sets the resize regions. The page fills the window, so Windows no longer finds a border of its own to
    /// drag; these regions bring back its resize pointer and its drag loop.
    /// </summary>
    internal void SetBorders(InputNonClientPointerSource source, int captionWidth, int captionHeight)
    {
        var size = appWindow.ClientSize;
        var (top, left, bottom, right) = WindowShape.Borders(size.Width, size.Height, BorderPixels, CornerPixels, captionWidth, captionHeight);
        Set(NonClientRegionKind.TopBorder, top);
        Set(NonClientRegionKind.LeftBorder, left);
        Set(NonClientRegionKind.BottomBorder, bottom);
        Set(NonClientRegionKind.RightBorder, right);
        void Set(NonClientRegionKind kind, WindowShape.Box[] boxes) =>
            source.SetRegionRects(kind, Array.ConvertAll(boxes, box => new RectInt32(box.X, box.Y, box.Width, box.Height)));
    }

    /// <summary>
    /// Maximized windows need their frame, because Windows makes them larger than the screen by its width.
    /// Full screen windows have no sizing style, and high contrast keeps everything the system draws.
    /// </summary>
    private bool CanDropFrame() => !highContrast && !IsZoomed(hwnd) && !IsIconic(hwnd) && (GetWindowLong(hwnd, -16) & 0x40000) != 0;

    private nint WindowMessage(nint window, uint message, nuint wParam, nint lParam, nuint id, nuint reference)
    {
        const uint HitTest = 0x84;
        if (message == HitTest && captionHidden && !revealingCaption && NearCaption()) RevealCaption();
        const uint EraseBackground = 0x14, SettingChange = 0x1A, CalculateFrame = 0x83, PaintFrame = 0x85, ActivateFrame = 0x86, CompositionChanged = 0x31E;
        if (message == CalculateFrame)
        {
            // Both forms of the message start with the window rectangle, which becomes the client rectangle.
            // The SDK still sees the message; only its answer is replaced.
            var whole = Marshal.PtrToStructure<Rect>(lParam);
            frameless = CanDropFrame();
            var result = DefSubclassProc(window, message, wParam, lParam);
            if (!frameless) return result;
            Marshal.StructureToPtr(whole, lParam, false);
            return 0;
        }
        // Windows would still paint the missing frame over the page after a change of focus or DPI.
        if (frameless && message == PaintFrame) return 0;
        if (frameless && message == ActivateFrame) return DefSubclassProc(window, message, wParam, -1);
        if (message == EraseBackground && GetClientRect(window, out var client))
        {
            // WinUI fills the window with the theme colour here. GDI black has zero alpha, so it lets the desktop through.
            FillRect((nint)wParam, ref client, GetStockObject(4));
            return 1;
        }
        if (message == CompositionChanged) { BlendWithDesktop(); applied = null; }
        // High contrast arrives as a setting change.
        if (message is CompositionChanged or SettingChange) Schedule();
        return DefSubclassProc(window, message, wParam, lParam);
    }

    private void BlendWithDesktop()
    {
        // An empty region outside the window turns on alpha blending without blurring anything.
        var region = CreateRectRgn(-2, -2, -1, -1);
        var blur = new BlurBehind { Flags = 1 | 2, Enable = 1, Region = region };
        DwmEnableBlurBehindWindow(hwnd, ref blur);
        if (region != 0) DeleteObject(region);
        SetAttribute(38, 1);
    }

    private void SetAttribute(int attribute, int value) => DwmSetWindowAttribute(hwnd, attribute, ref value, sizeof(int));

    /// <summary>A backdrop that draws nothing, which makes WinUI drop its own opaque window fill.</summary>
    private sealed partial class ClearBackdrop(Windows.UI.Composition.CompositionBrush brush) : SystemBackdrop
    {
        private static nint queueController;

        internal static ClearBackdrop Create()
        {
            // Windows.UI.Composition needs a system dispatcher queue on this thread; WinUI only brings its own.
            if (Windows.System.DispatcherQueue.GetForCurrentThread() is null && queueController == 0)
                Marshal.ThrowExceptionForHR(CreateDispatcherQueueController(new QueueOptions { Size = Marshal.SizeOf<QueueOptions>(), ThreadType = 2, ApartmentType = 2 }, out queueController));
            return new ClearBackdrop(new Windows.UI.Composition.Compositor().CreateColorBrush(Color.FromArgb(0, 0, 0, 0)));
        }

        protected override void OnTargetConnected(ICompositionSupportsSystemBackdrop connectedTarget, XamlRoot xamlRoot)
        {
            base.OnTargetConnected(connectedTarget, xamlRoot);
            connectedTarget.SystemBackdrop = brush;
        }

        protected override void OnTargetDisconnected(ICompositionSupportsSystemBackdrop disconnectedTarget)
        {
            disconnectedTarget.SystemBackdrop = null;
            base.OnTargetDisconnected(disconnectedTarget);
        }
    }

    [StructLayout(LayoutKind.Sequential)] private struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] private struct Point { public int X, Y; }
    [DllImport("user32.dll")] private static extern bool GetCursorPos(out Point point);
    [DllImport("user32.dll")] private static extern bool ScreenToClient(nint window, ref Point point);
    [StructLayout(LayoutKind.Sequential)] private struct BlurBehind { public uint Flags; public int Enable; public nint Region; public int TransitionOnMaximized; }
    [StructLayout(LayoutKind.Sequential)] private struct QueueOptions { public int Size, ThreadType, ApartmentType; }
    [UnmanagedFunctionPointer(CallingConvention.Winapi)] private delegate nint SubclassProc(nint hwnd, uint message, nuint wParam, nint lParam, nuint id, nuint reference);
    [DllImport("comctl32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool SetWindowSubclass(nint window, SubclassProc callback, nuint id, nuint reference);
    [DllImport("comctl32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool RemoveWindowSubclass(nint window, SubclassProc callback, nuint id);
    [DllImport("comctl32.dll")] private static extern nint DefSubclassProc(nint window, uint message, nuint wParam, nint lParam);
    [DllImport("dwmapi.dll")] private static extern int DwmSetWindowAttribute(nint window, int attribute, ref int value, int size);
    [DllImport("dwmapi.dll")] private static extern int DwmEnableBlurBehindWindow(nint window, ref BlurBehind blur);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool GetClientRect(nint window, out Rect rect);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool IsZoomed(nint window);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool IsWindowArranged(nint window);
    [DllImport("user32.dll")] private static extern uint GetDpiForWindow(nint window);
    [DllImport("user32.dll")] private static extern int FillRect(nint context, ref Rect rect, nint brush);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool IsIconic(nint window);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] private static extern int GetWindowLong(nint window, int index);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);
    [DllImport("gdi32.dll")] private static extern nint GetStockObject(int index);
    [DllImport("gdi32.dll")] private static extern nint CreateRectRgn(int left, int top, int right, int bottom);
    [DllImport("gdi32.dll")] private static extern nint CreateRoundRectRgn(int left, int top, int right, int bottom, int width, int height);
    [DllImport("user32.dll")] private static extern int SetWindowRgn(nint window, nint region, [MarshalAs(UnmanagedType.Bool)] bool redraw);
    [DllImport("gdi32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool DeleteObject(nint handle);
    [DllImport("CoreMessaging.dll")] private static extern int CreateDispatcherQueueController(QueueOptions options, out nint controller);
}
