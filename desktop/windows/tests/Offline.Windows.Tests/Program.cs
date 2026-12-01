using System.Runtime.InteropServices;
using System.Text;
using MiningQwQMusic.Offline;
using Windows.Foundation.Metadata;

const int Skip = 77;
const int DurationMs = 2250;

if (!OperatingSystem.IsWindowsVersionAtLeast(10, 0, 17763))
{
    Console.WriteLine("SKIP_WINDOWS_MEDIA: requires Windows 10 build 17763 or newer.");
    return Skip;
}

foreach (var library in new[] { "mfplat.dll", "mf.dll" })
{
    if (!NativeLibrary.TryLoad(library, typeof(OfflineDuration).Assembly, DllImportSearchPath.System32, out var handle))
    {
        Console.WriteLine($"SKIP_WINDOWS_MEDIA: Windows Media Foundation component {library} is unavailable.");
        return Skip;
    }
    NativeLibrary.Free(handle);
}

foreach (var type in new[] { "Windows.Media.Core.MediaSource", "Windows.Media.MediaProperties.MediaEncodingProfile" })
{
    if (!ApiInformation.IsTypePresent(type))
    {
        Console.WriteLine($"SKIP_WINDOWS_MEDIA: Windows does not provide {type}.");
        return Skip;
    }
}

var directory = Directory.CreateTempSubdirectory("MiningOfflineDuration-");
try
{
    var valid = Path.Combine(directory.FullName, "synthetic.part.wav");
    WritePcmTone(valid, DurationMs);
    var measured = await OfflineDuration.ReadAsync(valid, CancellationToken.None);
    if (Math.Abs(measured - DurationMs) > 1)
        throw new InvalidDataException($"Expected {DurationMs} ms of PCM audio, measured {measured} ms.");

    var invalid = Path.Combine(directory.FullName, "invalid.part.wav");
    File.WriteAllText(invalid, "This synthetic fixture contains no audio.");
    try
    {
        await OfflineDuration.ReadAsync(invalid, CancellationToken.None);
    }
    catch (InvalidDataException ex) when (ex.Message == "integrity_failed")
    {
        Console.WriteLine($"PASS_WINDOWS_MEDIA: production duration probe measured {measured} ms and rejected malformed WAV.");
        return 0;
    }
    throw new InvalidOperationException("Production duration probe accepted malformed WAV.");
}
catch (Exception ex)
{
    Console.Error.WriteLine($"FAIL_WINDOWS_MEDIA: {ex}");
    return 1;
}
finally
{
    directory.Delete(true);
}

static void WritePcmTone(string path, int milliseconds)
{
    const int sampleRate = 16000;
    const short sampleBytes = sizeof(short);
    int frames = sampleRate * milliseconds / 1000;
    int dataBytes = frames * sampleBytes;
    using var file = File.Create(path);
    using var wav = new BinaryWriter(file, Encoding.ASCII);
    wav.Write("RIFF"u8);
    wav.Write(36 + dataBytes);
    wav.Write("WAVEfmt "u8);
    wav.Write(16);
    wav.Write((short)1); // Linear PCM.
    wav.Write((short)1); // Mono.
    wav.Write(sampleRate);
    wav.Write(sampleRate * sampleBytes);
    wav.Write(sampleBytes);
    wav.Write((short)(sampleBytes * 8));
    wav.Write("data"u8);
    wav.Write(dataBytes);
    for (int i = 0; i < frames; i++)
        wav.Write((short)(4000 * Math.Sin(2 * Math.PI * 440 * i / sampleRate)));
}
