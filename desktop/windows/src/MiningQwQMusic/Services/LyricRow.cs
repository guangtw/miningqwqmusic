using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Hosting;
using Microsoft.UI.Xaml.Media;
using Windows.Foundation;

namespace MiningQwQMusic.Services;

/// <summary>One line with a player-coloured outline. Only the ink clip changes during a word.</summary>
internal sealed class LyricRow : Grid
{
    private readonly TextBlock regular, lit;
    private readonly RectangleGeometry fill = new();
    private readonly TextBlock measure = new();
    private readonly List<(double Time, double End, double Left, double Width)> positions = [];
    private readonly List<(string Text, double Left)> pages = [];
    private readonly List<TextBlock> layers = [];
    private LyricWord[]? words;
    private string text = "";
    private double size, start, end, lineWidth, lastTime;
    private int page;
    private readonly bool secondary;

    public LyricRow(SolidColorBrush ink, SolidColorBrush halo, bool secondary = false)
    {
        this.secondary = secondary;
        TextBlock Layer(SolidColorBrush brush, double x, double y)
        {
            var layer = new TextBlock { Foreground = brush, FontWeight = secondary ? FontWeights.SemiBold : FontWeights.Bold, HorizontalAlignment = HorizontalAlignment.Center,
                TextAlignment = TextAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis, MaxLines = 1,
                FontFamily = new FontFamily("Hanken Grotesk, Glow Sans SC, Microsoft YaHei UI, Segoe UI"),
                RenderTransform = new TranslateTransform { X = x, Y = y } };
            layers.Add(layer);
            Children.Add(layer);
            return layer;
        }
        var outline = Layer(halo, 0, 0);
        // The glow follows glyph alpha, never the rectangular surface of the overlay.
        var glowHost = new Grid { HorizontalAlignment = HorizontalAlignment.Center };
        Children.Insert(0, glowHost);
        Loaded += (_, _) =>
        {
            var compositor = ElementCompositionPreview.GetElementVisual(glowHost).Compositor;
            var glow = compositor.CreateSpriteVisual();
            var shadow = compositor.CreateDropShadow();
            shadow.Mask = outline.GetAlphaMask();
            shadow.Color = halo.Color;
            shadow.BlurRadius = secondary ? 5 : 8;
            glow.Shadow = shadow;
            glow.RelativeSizeAdjustment = System.Numerics.Vector2.One;
            ElementCompositionPreview.SetElementChildVisual(glowHost, glow);
            halo.RegisterPropertyChangedCallback(SolidColorBrush.ColorProperty, (_, _) => shadow.Color = halo.Color);
        };
        outline.SizeChanged += (_, e) => { glowHost.Width = e.NewSize.Width; glowHost.Height = e.NewSize.Height; };
        var stroke = secondary ? 0.85 : 1.05;
        Layer(halo, -stroke, 0);
        Layer(halo, stroke, 0);
        Layer(halo, 0, -stroke);
        Layer(halo, 0, stroke);
        regular = Layer(ink, 0, 0);
        lit = Layer(ink, 0, 0);
        lit.Clip = fill;
        measure.FontWeight = regular.FontWeight;
        measure.FontFamily = regular.FontFamily;
        SizeChanged += (_, e) => { if (e.PreviousSize.Width != e.NewSize.Width) Fit(); };
    }

    public void SetLine(string text, LyricWord[]? timing, double fontSize, double? from, double? to)
    {
        this.text = text;
        words = timing;
        size = fontSize;
        start = from ?? 0;
        end = to ?? start;
        regular.Opacity = words is { Length: > 0 } ? .45 : secondary ? .81 : 1;
        lit.Visibility = words is { Length: > 0 } ? Visibility.Visible : Visibility.Collapsed;
        Fit();
    }

    private double WidthOf(string text)
    {
        measure.Text = text;
        measure.Measure(new Size(double.PositiveInfinity, double.PositiveInfinity));
        return measure.DesiredSize.Width;
    }

    private void Fit()
    {
        if (size <= 0) return;
        measure.FontSize = size;
        var available = ActualWidth - 4;
        var width = WidthOf(text);
        var factor = available > 0 && width > available ? Math.Max(.70, available / width) : 1;
        measure.FontSize = size * factor;
        foreach (var layer in layers) layer.FontSize = measure.FontSize;
        lineWidth = WidthOf(text);
        pages.Clear();
        // Never split a surrogate, combining accent or joined emoji. For a very long
        // sentence follow the sung word onto the next page, without a marquee.
        if (available > size * 2 && lineWidth > available && (words != null || end > start))
        {
            int offset = 0;
            foreach (var index in System.Globalization.StringInfo.ParseCombiningCharacters(text))
            {
                if (index <= offset || WidthOf(text[offset..index]) <= available - measure.FontSize) continue;
                pages.Add((text[offset..index], WidthOf(text[..offset])));
                offset = index;
            }
            pages.Add((text[offset..], WidthOf(text[..offset])));
        }
        page = -1;
        positions.Clear();
        var prefix = "";
        double left = 0;
        foreach (var word in words ?? [])
        {
            prefix += word.Text;
            var right = WidthOf(prefix);
            positions.Add((word.StartMs, word.EndMs, left, Math.Max(0, right - left)));
            left = right;
        }
        Paint(lastTime);
    }

    public bool Paint(double time)
    {
        lastTime = time;
        double right = 0;
        foreach (var p in positions)
        {
            if (time < p.Time) break;
            right = p.Left + p.Width * (time >= p.End ? 1 : (time - p.Time) / (p.End - p.Time));
        }
        var cursor = positions.Count == 0 && end > start ? lineWidth * (time - start) / (end - start) : right;
        var next = 0;
        while (next + 1 < pages.Count && cursor >= pages[next + 1].Left) next++;
        if (next != page)
        {
            page = next;
            foreach (var layer in layers) layer.Text = pages.Count == 0 ? text : pages[page].Text;
        }
        if (positions.Count == 0) return false; // Untimed pages only change on player events.
        fill.Rect = new Rect(0, 0, Math.Max(0, right - (pages.Count == 0 ? 0 : pages[page].Left)), size * 2);
        return time < positions[^1].End;
    }
}
