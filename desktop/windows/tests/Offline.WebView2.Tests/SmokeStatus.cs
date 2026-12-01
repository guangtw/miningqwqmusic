using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;

namespace MiningOfflineSmoke;

internal static class SmokeStatus
{
    private static readonly object Gate = new();
    private static DirectoryInfo? session;
    private static Timer? watchdog;
    private static int firstChance;

    // WinExe can start without a console. Keep each checkpoint across native fail-fast or process termination.
    internal static void Log(string message)
    {
        lock (Gate)
        {
            var line = $"{DateTime.UtcNow:O} {message}";
            File.AppendAllText(Path.Combine(AppContext.BaseDirectory, "smoke-result.log"), line + Environment.NewLine);
            Console.WriteLine(line);
        }
    }

    [ModuleInitializer]
    internal static void Starting()
    {
        Environment.ExitCode = 1;
        Log($"Managed entry {RuntimeInformation.OSDescription} {RuntimeInformation.ProcessArchitecture}");
        AppDomain.CurrentDomain.UnhandledException += (_, e) => Log($"Unhandled process exception: {e.ExceptionObject}");
        AppDomain.CurrentDomain.FirstChanceException += (_, e) =>
        {
            if (e.Exception is DllNotFoundException or BadImageFormatException or TypeLoadException or COMException
                && Interlocked.Increment(ref firstChance) <= 8)
                Log($"Startup diagnostic: {e.Exception.GetType().Name} 0x{e.Exception.HResult:X8} {e.Exception.Message}");
        };
        watchdog = new Timer(_ => { Log("FAIL_WINDOWS_WEBVIEW: 120s timeout"); Environment.Exit(1); },
            null, TimeSpan.FromSeconds(120), Timeout.InfiniteTimeSpan);
        AppDomain.CurrentDomain.ProcessExit += (_, _) =>
        {
            watchdog.Dispose();
            if (session != null)
            {
                for (int attempt = 0; ; attempt++)
                {
                    try { session.Delete(true); break; }
                    catch (IOException) when (attempt < 30) { Thread.Sleep(200); }
                    catch (UnauthorizedAccessException) when (attempt < 30) { Thread.Sleep(200); }
                    catch (Exception ex) { Log($"Temp profile cleanup: {ex.GetType().Name}"); break; }
                }
            }
            Log($"Process ending with status {Environment.ExitCode}");
        };
    }

    internal static DirectoryInfo CreateSession() => session = Directory.CreateTempSubdirectory("MiningOfflineWebView-");
}
