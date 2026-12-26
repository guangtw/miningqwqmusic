using System.Text.Json;

namespace MiningQwQMusic.Services;

internal sealed record LyricWord(string Text, double StartMs, double EndMs);

internal sealed record DesktopLyricFrame(string Title, string Artist, string Primary, string Secondary,
    double? Start, double? End, double Position, bool Playing, bool Reduced,
    LyricWord[]? Words = null, LyricWord[]? TranslationWords = null)
{
    private static readonly JsonSerializerOptions Options = new(JsonSerializerDefaults.Web);

    internal static DesktopLyricFrame? Read(JsonElement root)
    {
        var frame = root.Deserialize<DesktopLyricFrame>(Options);
        if (frame is not { Title.Length: <= 120, Artist.Length: <= 100, Primary.Length: <= 200, Secondary.Length: <= 200 }
            || !double.IsFinite(frame.Position) || frame.Position < 0) return null;
        if (!Valid(frame.Words, frame.Primary) || !Valid(frame.TranslationWords, frame.Secondary)) return null;
        if (frame.Start is null && frame.End is null) return frame;
        return frame.Start is double start && frame.End is double end && double.IsFinite(start) && double.IsFinite(end)
            && start >= 0 && end >= start ? frame : null;
    }

    private static bool Valid(LyricWord[]? words, string text)
    {
        if (words is null) return true;
        if (words.Length is 0 or > 120) return false;
        double previous = 0;
        foreach (var word in words)
        {
            if (word is not { Text.Length: > 0 and <= 200 } || !double.IsFinite(word.StartMs) || !double.IsFinite(word.EndMs)
                || word.StartMs < previous || word.EndMs < word.StartMs) return false;
            previous = word.StartMs;
        }
        return string.Concat(words.Select(w => w.Text)) == text;
    }
}
