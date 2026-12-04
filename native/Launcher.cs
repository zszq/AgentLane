using System;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading.Tasks;

// Chrome requires a native executable; Node owns the actual protocol implementation.
class Launcher {
    static async Task Pump(Stream source, Stream destination) {
        byte[] buffer = new byte[65536];
        int length;
        while ((length = await source.ReadAsync(buffer, 0, buffer.Length)) > 0) {
            await destination.WriteAsync(buffer, 0, length);
            await destination.FlushAsync();
        }
    }
    static string Quote(string value) {
        var result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char c in value) {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') { result.Append('\\', slashes * 2 + 1); result.Append(c); }
            else { result.Append('\\', slashes); result.Append(c); }
            slashes = 0;
        }
        result.Append('\\', slashes * 2); result.Append('"');
        return result.ToString();
    }

    static int Main(string[] args) {
        try {
            string dir = AppDomain.CurrentDomain.BaseDirectory;
            string origin = args.Length > 0 ? args[0] : "";
            string node = File.ReadAllText(Path.Combine(dir, "node-path.txt")).Trim();
            var info = new ProcessStartInfo(node, Quote(Path.Combine(dir, "host.mjs")) + " " + Quote(origin));
            info.WorkingDirectory = dir;
            info.UseShellExecute = false;
            info.CreateNoWindow = true;
            info.RedirectStandardInput = true;
            info.RedirectStandardOutput = true;
            info.RedirectStandardError = true;
            using (var child = Process.Start(info)) {
                var input = Task.Run(async () => {
                    try { await Pump(Console.OpenStandardInput(), child.StandardInput.BaseStream); }
                    catch (IOException) { }
                    finally { try { child.StandardInput.Close(); } catch { } }
                });
                var output = Pump(child.StandardOutput.BaseStream, Console.OpenStandardOutput());
                var error = Pump(child.StandardError.BaseStream, Console.OpenStandardError());
                child.WaitForExit();
                Task.WaitAll(output, error);
                return child.ExitCode;
            }
        } catch (Exception error) {
            Console.Error.WriteLine("AgentLane launcher: " + error.Message);
            return 1;
        }
    }
}
