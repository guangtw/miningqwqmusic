using System.Numerics;
using System.Runtime.InteropServices;
using Microsoft.UI;
using Microsoft.UI.Dispatching;
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Hosting;
using Microsoft.UI.Xaml.Media;
using MiningQwQMusic.Services;
using Windows.Graphics;
using Color = Windows.UI.Color;

namespace MiningQwQMusic;

/// <summary>A passive, transparent lyric window. The player remains the only owner of audio and timing.</summary>
internal sealed class DesktopLyricsWindow : Window
{
    private const int WidthDip = 780, HeightDip = 176, BottomGapDip = 56;
    private readonly AppPreferences preferences;
    private readonly Action<string> request;
    private readonly nint hwnd;
    private readonly SubclassProc windowProc;
    private readonly Grid root = new() { Background = new SolidColorBrush(Colors.Transparent) };
    private readonly Border plate = new() { CornerRadius = new CornerRadius(24), BorderThickness = new Thickness(1), Margin = new Thickness(5),
        OpacityTransition = new ScalarTransition { Duration = TimeSpan.FromMilliseconds(160) } };
    private readonly TextBlock meta = new() { FontSize = 13, VerticalAlignment = VerticalAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis };
    private readonly StackPanel lines = new() { Spacing = 3, IsHitTestVisible = false, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(24, 38, 24, 4) };
    private readonly SolidColorBrush ink = new(), halo = new();
    private readonly LyricRow primary, secondary;
    private readonly DispatcherQueueTimer revealTimer, timer;
    private readonly FontIcon play = new() { FontSize = 15 };
    private DesktopLyricFrame? frame;
    private long received;
    private bool closed, locked;
    private (uint Id, Windows.Foundation.Point Start)? drag;

    public DesktopLyricsWindow(AppPreferences preferences, Action<string> request)
    {
        this.preferences = preferences;
        this.request = request;
        hwnd = WinRT.Interop.WindowNative.GetWindowHandle(this);
        windowProc = WindowMessage;
        SetWindowSubclass(hwnd, windowProc, 75, 0);
        Title = "Mining唱片行 桌面歌词";
        ExtendsContentIntoTitleBar = true;
        SetTitleBar(null);
        var presenter = OverlappedPresenter.Create();
        presenter.SetBorderAndTitleBar(false, false);
        presenter.IsResizable = presenter.IsMaximizable = presenter.IsMinimizable = false;
        presenter.IsAlwaysOnTop = true;
        AppWindow.SetPresenter(presenter);
        AppWindow.IsShownInSwitchers = false;
        Content = root;
        SystemBackdrop = new TransparentBackdrop(hwnd);
        primary = new LyricRow(ink, halo);
        secondary = new LyricRow(ink, halo, true);
        lines.Children.Add(primary);
        lines.Children.Add(secondary);
        plate.Child = Toolbar();
        root.Children.Add(plate);
        root.Children.Add(lines);
        root.PointerPressed += (_, e) =>
        {
            var pointer = e.GetCurrentPoint(root);
            if (locked || drag != null || !pointer.Properties.IsLeftButtonPressed || !root.CapturePointer(e.Pointer)) return;
            drag = (e.Pointer.PointerId, pointer.Position);
            e.Handled = true;
        };
        root.PointerMoved += (_, e) =>
        {
            if (drag is not { } d || d.Id != e.Pointer.PointerId) return;
            var pointer = e.GetCurrentPoint(root);
            if (!pointer.Properties.IsLeftButtonPressed) { EndDrag(); return; }
            var scale = root.XamlRoot.RasterizationScale;
            var origin = AppWindow.Position;
            AppWindow.Move(new PointInt32(origin.X + (int)Math.Round((pointer.Position.X - d.Start.X) * scale),
                origin.Y + (int)Math.Round((pointer.Position.Y - d.Start.Y) * scale)));
        };
        root.PointerReleased += (_, _) => EndDrag();
        root.PointerCanceled += (_, _) => EndDrag();
        root.PointerCaptureLost += (_, _) => EndDrag();
        timer = DispatcherQueue.CreateTimer();
        timer.Interval = TimeSpan.FromMilliseconds(33);
        timer.Tick += (_, _) => Paint();
        revealTimer = DispatcherQueue.CreateTimer();
        revealTimer.IsRepeating = false;
        revealTimer.Interval = TimeSpan.FromMilliseconds(2000);
        revealTimer.Tick += (_, _) => Reveal(false);
        root.PointerEntered += (_, _) => { revealTimer.Stop(); Reveal(true); };
        root.PointerExited += (_, _) => { if (drag is null) Reveal(false); };
        Place();
        AppWindow.Changed += (_, args) =>
        {
            if (closed) return;
            if (args.DidSizeChange) ClipFrame();
            if (!args.DidPositionChange) return;
            preferences.LyricsX = AppWindow.Position.X;
            preferences.LyricsY = AppWindow.Position.Y;
        };
        Closed += (_, _) =>
        {
            closed = true;
            timer.Stop();
            revealTimer.Stop();
            RemoveWindowSubclass(hwnd, windowProc, 75);
        };
        SetLocked(preferences.LyricsLocked);
        UpdateRows();
    }

    private void EndDrag()
    {
        if (drag is null) return;
        drag = null;
        root.ReleasePointerCaptures();
        if (closed) return;
        preferences.LyricsX = AppWindow.Position.X;
        preferences.LyricsY = AppWindow.Position.Y;
        Place();
        preferences.Save();
    }

    private Grid Toolbar()
    {
        var header = new Grid { Margin = new Thickness(16, 7, 10, 0), VerticalAlignment = VerticalAlignment.Top };
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var vinyl = new Grid { Width = 23, Height = 23, Margin = new Thickness(0, 0, 9, 0) };
        vinyl.Children.Add(new Microsoft.UI.Xaml.Shapes.Ellipse { Fill = new SolidColorBrush(Color.FromArgb(255, 25, 25, 28)) });
        vinyl.Children.Add(new Microsoft.UI.Xaml.Shapes.Ellipse { Width = 10, Height = 10, Fill = new SolidColorBrush(Color.FromArgb(255, 174, 72, 51)) });
        vinyl.Children.Add(new Microsoft.UI.Xaml.Shapes.Ellipse { Width = 2, Height = 2, Fill = new SolidColorBrush(Colors.White) });
        header.Children.Add(vinyl);
        Grid.SetColumn(meta, 1);
        meta.Foreground = ink;
        meta.Opacity = .72;
        header.Children.Add(meta);
        var tools = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 2 };
        Grid.SetColumn(tools, 2);
        header.Children.Add(tools);
        void Tool(string title, string glyph, Action action, FontIcon? image = null)
        {
            // Keep the disc inside the content. WinUI replaces the button background on hover.
            if (image is not null) image.Foreground = halo;
            var button = new Button {
                Content = image is not null
                    ? new Border { Width = 32, Height = 32, Background = ink, CornerRadius = new CornerRadius(16), Child = image }
                    : glyph.StartsWith('A') ? new TextBlock { Text = glyph, FontSize = 14 }
                    : new FontIcon { Glyph = glyph, FontSize = 14 },
                Foreground = ink,
                Height = 32, Width = 34, Padding = new Thickness(0), CornerRadius = new CornerRadius(16),
                Background = new SolidColorBrush(Colors.Transparent), BorderThickness = new Thickness(0)
            };
            AutomationProperties.SetName(button, title);
            ToolTipService.SetToolTip(button, title);
            button.Click += (_, _) => action();
            tools.Children.Add(button);
        }
        Tool("上一首", "\uE892", () => request("previous"));
        Tool("播放或暂停", "", () => request("play"), play);
        Tool("下一首", "\uE893", () => request("next"));
        Tool("缩小歌词", "A−", () => SizeText(-2));
        Tool("放大歌词", "A+", () => SizeText(2));
        Tool("锁定并穿透鼠标，可在托盘或设置中解锁", "\uE72E", () => request("lock"));
        Tool("关闭桌面歌词", "\uE711", () => request("close"));
        return header;
    }

    private void SizeText(int delta)
    {
        preferences.LyricsSize = Math.Clamp(preferences.LyricsSize + delta, 22, 44);
        preferences.Save();
        UpdateRows();
    }

    public void ShowPassive()
    {
        AppWindow.Show(false);
        ClipFrame();
    }

    // The presenter can keep a thin non-client border even after SetBorderAndTitleBar(false, false).
    // Exclude only this invisible margin. Leave the antialiased plate entirely inside the cut.
    private void ClipFrame()
    {
        var size = AppWindow.Size;
        int pad = (int)Math.Ceiling(3 * GetDpiForWindow(hwnd) / 96d);
        if (size.Width <= 2 * pad || size.Height <= 2 * pad) return;
        var cut = CreateRectRgn(pad, pad, size.Width - pad, size.Height - pad);
        if (cut != 0 && SetWindowRgn(hwnd, cut, true) == 0) DeleteObject(cut);
    }

    public void Render(DesktopLyricFrame? value)
    {
        if (closed) return;
        var changed = frame?.Title != value?.Title || frame?.Artist != value?.Artist || frame?.Primary != value?.Primary ||
            frame?.Start != value?.Start || frame?.End != value?.End || frame?.Secondary != value?.Secondary ||
            !(frame?.Words ?? []).SequenceEqual(value?.Words ?? []) ||
            !(frame?.TranslationWords ?? []).SequenceEqual(value?.TranslationWords ?? []);
        frame = value;
        received = Environment.TickCount64;
        play.Glyph = value?.Playing == true ? "\uE769" : "\uE768";
        if (changed)
        {
            UpdateRows();
            if (value is { Reduced: false })
            {
                var visual = ElementCompositionPreview.GetElementVisual(lines);
                var slide = visual.Compositor.CreateVector3KeyFrameAnimation();
                slide.InsertKeyFrame(0, new Vector3(0, 9, 0));
                slide.InsertKeyFrame(1, Vector3.Zero);
                slide.Duration = TimeSpan.FromMilliseconds(360);
                ElementCompositionPreview.SetIsTranslationEnabled(lines, true);
                visual.StartAnimation("Translation", slide);
                var fade = visual.Compositor.CreateScalarKeyFrameAnimation();
                fade.InsertKeyFrame(0, .48f);
                fade.InsertKeyFrame(1, 1);
                fade.Duration = TimeSpan.FromMilliseconds(260);
                visual.StartAnimation("Opacity", fade);
            }
        }
        Paint();
    }

    private void UpdateRows()
    {
        var size = Math.Clamp(preferences.LyricsSize, 22, 44);
        meta.Text = string.IsNullOrEmpty(frame?.Title) ? "桌面歌词" : string.Join(" · ", new[] { frame.Title, frame.Artist }.Where(s => s.Length > 0));
        primary.SetLine(frame?.Primary ?? "等唱机就绪", frame?.Words, size, frame?.Start, frame?.End);
        secondary.SetLine(frame?.Secondary ?? "", frame?.TranslationWords, size * .62, frame?.Start, frame?.End);
        Paint();
    }

    private void Paint()
    {
        var elapsed = Environment.TickCount64 - received;
        var time = (frame?.Position ?? 0) + (frame?.Playing == true ? Math.Min(600, elapsed) : 0);
        var moving = primary.Paint(time) | secondary.Paint(time);
        if (!moving || frame?.Playing != true || elapsed >= 600) timer.Stop();
        else if (!timer.IsRunning) timer.Start();
    }

    public void SetAppearance(bool dark, Color foreground, Color background)
    {
        ink.Color = foreground;
        halo.Color = background;
        root.RequestedTheme = dark ? ElementTheme.Dark : ElementTheme.Light;
        background.A = 221;
        foreground.A = 32;
        plate.Background = new SolidColorBrush(background);
        plate.BorderBrush = new SolidColorBrush(foreground);
    }

    private void Reveal(bool visible)
    {
        plate.Opacity = visible && !locked ? 1 : 0;
        plate.IsHitTestVisible = visible && !locked;
    }

    public void SetLocked(bool value)
    {
        locked = value;
        SetStyles();
        Reveal(!locked);
        if (!locked) revealTimer.Start();
    }

    public void ResetPosition()
    {
        preferences.LyricsX = preferences.LyricsY = null;
        Place();
        preferences.Save();
        Reveal(true);
        revealTimer.Start();
    }
    private void Place()
    {
        var scale = Math.Max(1, GetDpiForWindow(hwnd)) / 96d;
        var width = (int)Math.Round(WidthDip * scale);
        var height = (int)Math.Round(HeightDip * scale);
        var primary = DisplayArea.Primary.WorkArea;
        var x = preferences.LyricsX ?? primary.X + (primary.Width - width) / 2;
        var y = preferences.LyricsY ?? primary.Y + primary.Height - height - (int)(BottomGapDip * scale);
        // The saved monitor may be gone: keep the whole overlay on a visible work area.
        var area = DisplayArea.GetFromRect(new RectInt32(x, y, width, height), DisplayAreaFallback.Nearest).WorkArea;
        width = Math.Min(width, area.Width);
        height = Math.Min(height, area.Height);
        AppWindow.MoveAndResize(new RectInt32(Math.Clamp(x, area.X, area.X + area.Width - width), Math.Clamp(y, area.Y, area.Y + area.Height - height), width, height));
    }

    private static nint WindowMessage(nint window, uint message, nuint wParam, nint lParam, nuint id, nuint reference)
    {
        if (message == 0x14 && GetClientRect(window, out var client))
        {
            // WM_ERASEBKGND: replace the WinUI theme fill with zero alpha.
            FillRect((nint)wParam, ref client, GetStockObject(4));
            return 1;
        }
        return DefSubclassProc(window, message, wParam, lParam);
    }

    private void SetStyles()
    {
        const int ToolWindow = 0x80, NoActivate = 0x08000000, Layered = 0x80000, Transparent = 0x20;
        var style = IntPtr.Size == 8 ? GetWindowLongPtr(hwnd, -20) : GetWindowLong(hwnd, -20);
        // Tool window: no taskbar button or Alt+Tab entry. No-activate: clicking the lyric never steals focus.
        style |= ToolWindow | NoActivate;
        // Locked: layered + transparent lets every click fall through to the window underneath.
        style = locked ? style | Layered | Transparent : style & ~(nint)(Layered | Transparent);
        if (IntPtr.Size == 8) SetWindowLongPtr(hwnd, -20, style); else SetWindowLong(hwnd, -20, (int)style);
        if (locked) SetLayeredWindowAttributes(hwnd, 0, 255, 2);
        SetWindowPos(hwnd, 0, 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0004 | 0x0010 | 0x0020);
        TransparentBackdrop.EnableDesktopAlpha(hwnd);
        ClipFrame();
    }

    [DllImport("gdi32.dll")] private static extern nint CreateRectRgn(int left, int top, int right, int bottom);
    [DllImport("gdi32.dll")] private static extern bool DeleteObject(nint handle);
    [DllImport("user32.dll")] private static extern int SetWindowRgn(nint window, nint region, bool redraw);
    [DllImport("user32.dll")] private static extern uint GetDpiForWindow(nint window);
    [StructLayout(LayoutKind.Sequential)] private struct Rect { public int Left, Top, Right, Bottom; }
    [UnmanagedFunctionPointer(CallingConvention.Winapi)] private delegate nint SubclassProc(nint hwnd, uint message, nuint wParam, nint lParam, nuint id, nuint reference);
    [DllImport("comctl32.dll")] private static extern bool SetWindowSubclass(nint hwnd, SubclassProc callback, nuint id, nuint reference);
    [DllImport("comctl32.dll")] private static extern bool RemoveWindowSubclass(nint hwnd, SubclassProc callback, nuint id);
    [DllImport("comctl32.dll")] private static extern nint DefSubclassProc(nint hwnd, uint message, nuint wParam, nint lParam);
    [DllImport("user32.dll")] private static extern bool GetClientRect(nint window, out Rect rect);
    [DllImport("user32.dll")] private static extern int FillRect(nint context, ref Rect rect, nint brush);
    [DllImport("gdi32.dll")] private static extern nint GetStockObject(int index);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] private static extern nint GetWindowLongPtr(nint window, int index);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] private static extern nint SetWindowLongPtr(nint window, int index, nint value);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongW")] private static extern int GetWindowLong(nint window, int index);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongW")] private static extern int SetWindowLong(nint window, int index, int value);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool SetLayeredWindowAttributes(nint window, uint key, byte alpha, uint flags);
    [DllImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static extern bool SetWindowPos(nint window, nint after, int x, int y, int width, int height, uint flags);
}
