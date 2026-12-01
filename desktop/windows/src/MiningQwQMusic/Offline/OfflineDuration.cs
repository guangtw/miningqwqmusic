using Windows.Media.Core;
using Windows.Media.MediaProperties;
using Windows.Storage;

namespace MiningQwQMusic.Offline;

internal static class OfflineDuration
{
    internal static async Task<long> ReadAsync(string privatePath, CancellationToken token)
    {
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(token);
        timeout.CancelAfter(TimeSpan.FromSeconds(30));
        try
        {
            var file = await StorageFile.GetFileFromPathAsync(privatePath).AsTask(timeout.Token).ConfigureAwait(false);
            var profile = await MediaEncodingProfile.CreateFromFileAsync(file).AsTask(timeout.Token).ConfigureAwait(false);
            if (profile.Audio is not { ChannelCount: > 0, SampleRate: > 0 })
                throw new InvalidDataException("integrity_failed");

            using var media = MediaSource.CreateFromStorageFile(file);
            await media.OpenAsync().AsTask(timeout.Token).ConfigureAwait(false);
            if (!media.IsOpen || media.Duration is not { } duration || duration <= TimeSpan.Zero)
                throw new InvalidDataException("integrity_failed");
            return duration.Ticks / TimeSpan.TicksPerMillisecond;
        }
        catch (Exception) when (!token.IsCancellationRequested)
        {
            throw new InvalidDataException("integrity_failed");
        }
    }
}
