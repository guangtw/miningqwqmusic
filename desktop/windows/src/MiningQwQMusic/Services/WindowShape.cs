namespace MiningQwQMusic.Services;

/// <summary>
/// The rules behind the large window corners, kept free of UI types so the policy tests can run them
/// on any machine. Radii are in DIPs; rectangles are in physical pixels.
/// </summary>
internal static class WindowShape
{
    /// <summary>First build with IsWindowArranged (Windows 10 1903), which tells a snapped window from a free one.</summary>
    internal const int FirstBuild = 18362;
    // At the largest radius the player follows the window with a 16–20 DIP inset.
    internal const int Smallest = 8, Largest = 40;

    /// <summary>
    /// Width in DIPs of the resize border. It lies inside the page now that the window has no frame, so it
    /// stays as thin as the sizing frame of Windows itself and leaves most of the scroll bar free.
    /// </summary>
    internal const int Border = 4;

    internal static bool IsAvailable(int preferred, int build) => preferred > 0 && build >= FirstBuild;

    /// <summary>Zero means the window uses a plain square outline.</summary>
    internal static int Radius(int preferred, int build, bool maximized, bool snapped, bool fullScreen, bool highContrast) =>
        !IsAvailable(preferred, build) || maximized || snapped || fullScreen || highContrast
            ? 0 : Math.Clamp(preferred, Smallest, Largest);

    /// <summary>
    /// Side in DIPs of the square at each corner that resizes both ways. The arc leaves its corner by
    /// 0.29 r, so half the radius covers the cut-out plus a few pixels of the visible edge.
    /// </summary>
    internal static int Corner(int radius) => Math.Max(2 * Border, (radius + 1) / 2);

    /// <summary>
    /// Resize regions of a window without a frame. A point in two of them, such as top and left, is a corner.
    /// The caption buttons in the top-right corner keep their area, except for the small square behind the arc.
    /// </summary>
    internal static (Box[] Top, Box[] Left, Box[] Bottom, Box[] Right) Borders(int width, int height, int border, int corner, int captionWidth, int captionHeight)
    {
        if (border <= 0 || width <= 2 * corner || height <= 2 * corner) return ([], [], [], []);
        captionWidth = Math.Clamp(captionWidth, 0, width - corner);
        captionHeight = Math.Clamp(captionHeight, 0, height - corner);
        // The diagonal crosses the visible arc at 0.293 r. Keep this grip
        // just large enough to reach it, clear of the centre of Close.
        var small = Math.Min(corner, Math.Max(2 * border, (3 * corner + 4) / 5));
        Box topLeft = new(0, 0, corner, corner), topRight = new(width - small, 0, small, small);
        Box bottomLeft = new(0, height - corner, corner, corner), bottomRight = new(width - corner, height - corner, corner, corner);
        return (
            [new(0, 0, width - captionWidth, border), topLeft, topRight],
            [new(0, 0, border, height), topLeft, bottomLeft],
            [new(0, height - border, width, border), bottomLeft, bottomRight],
            [new(width - border, captionHeight, border, height - captionHeight), topRight, bottomRight]);
    }

    /// <summary>The part of a drag strip at the top of the window that the resize regions leave free.</summary>
    internal static IEnumerable<Box> DragStrip(int left, int right, int height, int border, int corner)
    {
        if (right <= left || height <= border) yield break;
        if (left >= corner) { yield return new(left, border, right - left, height - border); yield break; }
        if (right > corner) yield return new(corner, border, right - corner, height - border);
        int start = Math.Max(left, border), end = Math.Min(corner, right);
        if (height > corner && end > start) yield return new(start, corner, end - start, height - corner);
    }

    /// <summary>
    /// Rounded rectangle, in the coordinates of the caption button window, whose top-right arc lies on the
    /// window outline. Its other corners fall outside that window. Null when the window is not the one in
    /// the top-right corner.
    /// </summary>
    internal static (int Left, int Top, int Right, int Bottom)? CaptionOutline(
        (int Left, int Top, int Right, int Bottom) caption, int clientWidth, int contentTop, int radiusPixels)
    {
        var width = caption.Right - caption.Left;
        var height = caption.Bottom - caption.Top;
        if (radiusPixels <= 0 || width <= 0 || height <= 0 || Math.Abs(caption.Right - clientWidth) > 1 || Math.Abs(caption.Top) > 2) return null;
        // CreateRoundRectRgn leaves out the last column, hence the extra pixel on the right.
        return (-2 * radiusPixels, contentTop - caption.Top, clientWidth - caption.Left + 1, height + 2 * radiusPixels);
    }

    internal readonly record struct Box(int X, int Y, int Width, int Height)
    {
        internal bool Contains(int x, int y) => x >= X && x < X + Width && y >= Y && y < Y + Height;
    }
}
