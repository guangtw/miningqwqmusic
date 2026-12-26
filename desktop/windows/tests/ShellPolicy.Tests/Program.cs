using MiningQwQMusic.Services;

var trusted = new[] { "https://echo.miningqwq.cn/", "https://echo.miningqwq.cn/#/library", "https://echo.miningqwq.cn:443/api/account/login" };
var blocked = new[] { "http://echo.miningqwq.cn/", "https://echo.miningqwq.cn.evil.test/", "https://evil.test/?echo.miningqwq.cn", "https://echo.miningqwq.cn:444/", "https://user@echo.miningqwq.cn/", "javascript:alert(1)", "file:///C:/Windows/", "edge://wallet/", "data:text/html,test", "https://example.test/", "not a URL" };
foreach (var value in trusted) if (!NavigationPolicy.IsTrusted(value)) throw new Exception("Trusted origin rejected");
foreach (var value in blocked) if (NavigationPolicy.IsTrusted(value)) throw new Exception("Origin boundary bypass");
foreach (var value in blocked.Where(value => !value.StartsWith("http"))) if (NavigationPolicy.IsExternalWebLink(value)) throw new Exception("External scheme bypass");
if (!NavigationPolicy.IsExternalWebLink("https://example.test/music")) throw new Exception("External HTTPS link rejected");
Console.WriteLine($"PASS: {trusted.Length + blocked.Length + 1} navigation policy cases");
var legacy = System.Text.Json.JsonSerializer.Deserialize<AppPreferences>("{\"Width\":1280,\"Height\":860}")!;
if (!legacy.CloseToTray) throw new Exception("Upgrading existing settings must default to the tray");
if (legacy.DesktopLyrics || legacy.LyricsLocked || legacy.LyricsX is not null) throw new Exception("Desktop lyric must start hidden and unlocked after upgrade");
legacy.DesktopLyrics = true; legacy.LyricsLocked = true; legacy.LyricsX = -1200; legacy.LyricsY = 40;
legacy.LyricsSize = 38;
legacy.CloseToTray = false;
var roundTrip = System.Text.Json.JsonSerializer.Deserialize<AppPreferences>(System.Text.Json.JsonSerializer.Serialize(legacy))!;
if (roundTrip.CloseToTray) throw new Exception("Explicit exit preference must survive restart");
if (roundTrip is not { DesktopLyrics: true, LyricsLocked: true, LyricsX: -1200, LyricsY: 40, LyricsSize: 38 }) throw new Exception("Desktop lyric state must survive restart");
var nativeData = typeof(TrayIcon).GetNestedType("NotifyIconData", System.Reflection.BindingFlags.NonPublic)!;
if (System.Runtime.InteropServices.Marshal.SizeOf(nativeData) != (IntPtr.Size == 8 ? 976 : 956)) throw new Exception("Notification icon native ABI mismatch");
Console.WriteLine("PASS: tray default migration, preference persistence and native icon ABI");
if (legacy.WindowRadius != 40 || new AppPreferences().WindowRadius != 40 || roundTrip.WindowRadius != 40)
    throw new Exception("New and legacy profiles must start with concentric corners");
var systemFrame = System.Text.Json.JsonSerializer.Deserialize<AppPreferences>("{\"WindowRadius\":0}")!;
if (systemFrame.WindowRadius != 0 || System.Text.Json.JsonSerializer.Deserialize<AppPreferences>(
    System.Text.Json.JsonSerializer.Serialize(systemFrame))!.WindowRadius != 0)
    throw new Exception("An explicit system frame preference must survive upgrades and restart");
var rounded = System.Text.Json.JsonSerializer.Deserialize<AppPreferences>(System.Text.Json.JsonSerializer.Serialize(new AppPreferences { WindowRadius = 24 }))!;
if (rounded.WindowRadius != 24) throw new Exception("The corner radius must survive saving the settings");
static int Radius(int preferred, int build = 26100, bool maximized = false, bool snapped = false, bool fullScreen = false, bool highContrast = false) =>
    WindowShape.Radius(preferred, build, maximized, snapped, fullScreen, highContrast);
if (Radius(24) != 24 || Radius(24, 19045) != 24 || Radius(24, 18362) != 24 || Radius(2) != 8 || Radius(400) != 40 || Radius(legacy.WindowRadius) != 40) throw new Exception("Corner radius or its limits are wrong");
if (Radius(0) != 0 || Radius(-5) != 0) throw new Exception("A zero or negative radius must keep the system corners");
if (Radius(24, 17763) != 0 || WindowShape.IsAvailable(24, 17763)) throw new Exception("Windows 10 1809 cannot report snapped windows and must keep its frame");
if (Radius(24, maximized: true) + Radius(24, snapped: true) + Radius(24, fullScreen: true) + Radius(24, highContrast: true) != 0) throw new Exception("Maximized, snapped, full screen and high contrast windows must be square");
var open = WindowShape.DragStrip(0, 900, 24, 0, 0).ToArray();
if (open.Length != 1 || open[0] != new WindowShape.Box(0, 0, 900, 24)) throw new Exception("Without large corners the drag strip must not change");
var native = WindowShape.Borders(1040, 700, 0, 0, 138, 32);
if (native.Top.Length + native.Left.Length + native.Bottom.Length + native.Right.Length != 0) throw new Exception("A window with its own frame needs no resize regions");
foreach (var radius in new[] { 0, 8, 24, 32, 40 })
{
    var corner = WindowShape.Corner(radius);
    var arc = Math.Max(1, (int)Math.Ceiling(0.293 * radius));
    const int width = 1040, height = 700, border = WindowShape.Border, captionWidth = 138, captionHeight = 32;
    var borders = WindowShape.Borders(width, height, border, corner, captionWidth, captionHeight);
    foreach (var (left, right) in new[] { (0, 902), (2, 902), (5, 902), (12, 902), (200, 902), (0, 3), (0, 8), (0, 12) })
    {
        var parts = WindowShape.DragStrip(left, right, 24, border, corner).ToArray();
        for (var y = 0; y < height; y++)
            for (var x = 0; x < width; x++)
            {
                if (x > 220 && x < 880 && y > 40 && y < height - 20) continue;
                bool Hit(WindowShape.Box[] boxes) => boxes.Any(box => box.Contains(x, y));
                bool top = Hit(borders.Top), side = Hit(borders.Left), bottom = Hit(borders.Bottom), end = Hit(borders.Right);
                var resize = top || side || bottom || end;
                // Every pixel of the strip either drags the window or resizes it, never both and never neither.
                var drags = parts.Count(part => part.Contains(x, y));
                if (drags != (x >= left && x < right && y < 24 && !resize ? 1 : 0)) throw new Exception($"Drag strip {left}-{right} is wrong at {x},{y}");
                var buttons = x >= width - captionWidth && y < captionHeight;
                if (buttons && resize && (x < width - Math.Max(arc, 2 * border) || y >= Math.Max(arc, 2 * border))) throw new Exception($"The caption buttons are covered at {x},{y}");
                if (!buttons && !resize && (x < border || y < border || x >= width - border || y >= height - border)) throw new Exception($"The window cannot be resized at {x},{y}");
                if (top && bottom || side && end) throw new Exception($"Opposite borders meet at {x},{y}");
            }
    }
    // The middle of each visible arc, 0.29 r from both edges, must resize both ways.
    if (!borders.Top.Any(box => box.Contains(arc - 1, arc - 1)) || !borders.Left.Any(box => box.Contains(arc - 1, arc - 1)) ||
        !borders.Bottom.Any(box => box.Contains(width - arc, height - arc)) || !borders.Right.Any(box => box.Contains(width - arc, height - arc)) ||
        !borders.Top.Any(box => box.Contains(width - arc, arc - 1)) || !borders.Right.Any(box => box.Contains(width - arc, arc - 1))) throw new Exception("The visible corners must resize both ways");
}
if (WindowShape.CaptionOutline((1142, 0, 1280, 32), 1280, 1, 24) != (-48, 1, 139, 80)) throw new Exception("Caption outline is not aligned with the window corner");
if (WindowShape.CaptionOutline((1142, 0, 1280, 32), 1280, 1, 0) is not null || WindowShape.CaptionOutline((0, 0, 138, 32), 1280, 1, 24) is not null ||
    WindowShape.CaptionOutline((1142, 400, 1280, 432), 1280, 1, 24) is not null) throw new Exception("Only the buttons in the rounded top-right corner may be cut");
Console.WriteLine("PASS: window corner defaults, square fallbacks, resize regions, drag strip and caption outline");
foreach (var payload in new[] { "{\"type\":\"desktop-ready\"}", "{\"type\":\"desktop-action\",\"action\":\"closeToTray\",\"value\":false}",
    "{\"type\":\"desktop-action\",\"action\":\"concentricCorners\",\"value\":true}", "{\"type\":\"desktop-action\",\"action\":\"downloads\"}",
    "{\"type\":\"desktop-action\",\"action\":\"lyricsReset\"}", "{\"type\":\"desktop-action\",\"action\":\"desktopLyrics\",\"value\":true}", "{\"type\":\"desktop-action\",\"action\":\"lyricsLocked\",\"value\":false}" })
{
    using var json = System.Text.Json.JsonDocument.Parse(payload);
    if (!DesktopRequest.TryParse(json.RootElement, out _)) throw new Exception("Valid desktop request rejected");
}
foreach (var payload in new[] { "[]", "{}", "{\"type\":1}", "{\"type\":\"desktop-action\",\"action\":\"run\"}",
    "{\"type\":\"desktop-action\",\"action\":\"concentricCorners\",\"value\":40}", "{\"type\":\"desktop-action\",\"action\":\"closeToTray\",\"value\":\"false\"}", "{\"type\":\"desktop-action\",\"action\":\"closeToTray\"}",
    "{\"type\":\"desktop-action\",\"action\":\"desktopLyrics\"}", "{\"type\":\"desktop-action\",\"action\":\"lyricsLocked\",\"value\":1}" })
{
    using var json = System.Text.Json.JsonDocument.Parse(payload);
    if (DesktopRequest.TryParse(json.RootElement, out _)) throw new Exception("Invalid desktop request accepted");
}
Console.WriteLine("PASS: desktop capability request allowlist and value types");
using (var json = System.Text.Json.JsonDocument.Parse("""
    {"type":"desktop-lyric","title":"Song","artist":"Artist","primary":"Line","secondary":"Translation","start":1000,"end":4500,"position":2410,"playing":true,"reduced":false}
    """))
{
    if (DesktopLyricFrame.Read(json.RootElement) is not { Start: 1000, End: 4500, Position: 2410, Playing: true })
        throw new Exception("Lyric frame timing must retain millisecond precision");
}
using (var json = System.Text.Json.JsonDocument.Parse("""{"title":"","artist":"","primary":"","secondary":"","start":4500,"end":1000}"""))
{
    if (DesktopLyricFrame.Read(json.RootElement) is not null) throw new Exception("Inverted lyric timestamps accepted");
}
const string timedLine = """
    {"title":"Test","artist":"A","primary":"春天","secondary":"Spring","start":0,"end":1200,"position":230,
     "words":[{"text":"春","startMs":0,"endMs":400},{"text":"天","startMs":400,"endMs":800}],
     "translationWords":[{"text":"Spring","startMs":0,"endMs":800}]}
    """;
using (var json = System.Text.Json.JsonDocument.Parse(timedLine))
    if (DesktopLyricFrame.Read(json.RootElement) is not { Words.Length: 2, TranslationWords.Length: 1 })
        throw new Exception("Word timings dropped");
foreach (var bad in new[]{ timedLine.Replace("春天", "夏天"), timedLine.Replace("400,\"endMs\":800", "400,\"endMs\":3"),
    timedLine.Replace("[{\"text\":\"春\"", "[null,{\"text\":\"春\""), timedLine.Replace("Spring\",\"startMs", "Winter\",\"startMs") })
{
    using var json = System.Text.Json.JsonDocument.Parse(bad);
    if (DesktopLyricFrame.Read(json.RootElement) != null) throw new Exception("Invalid lyric word accepted");
}
Console.WriteLine("PASS: desktop lyric frame decoding");
