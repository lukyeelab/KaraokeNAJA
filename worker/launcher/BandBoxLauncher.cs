using System;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;

namespace BandBoxLauncher
{
    internal static class Program
    {
        [STAThread]
        private static void Main()
        {
            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            string candidate1 = Path.Combine(exeDir, "worker", "launch-studio.ps1");
            string candidate2 = Path.Combine(exeDir, "launch-studio.ps1");

            string scriptPath = null;
            if (File.Exists(candidate1))
            {
                scriptPath = candidate1;
            }
            else if (File.Exists(candidate2))
            {
                scriptPath = candidate2;
            }

            if (string.IsNullOrEmpty(scriptPath))
            {
                MessageBox.Show(
                    "BandBox AI Studio launcher could not find worker\\launch-studio.ps1.\n\n" +
                    "Please keep 'BandBox AI Studio.exe' inside your BandBox Karaoke folder.",
                    "BandBox AI Studio",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return;
            }

            string workerDir = Path.GetDirectoryName(scriptPath) ?? exeDir;
            string psExe = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.System),
                @"WindowsPowerShell\v1.0\powershell.exe"
            );
            if (!File.Exists(psExe))
            {
                psExe = "powershell.exe";
            }

            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = psExe,
                    Arguments = string.Format(
                        "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File \"{0}\"",
                        scriptPath
                    ),
                    WorkingDirectory = workerDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                };
                Process.Start(psi);
            }
            catch (Exception ex)
            {
                MessageBox.Show(
                    "Failed to launch BandBox AI Studio:\n" + ex.Message,
                    "BandBox AI Studio",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
            }
        }
    }
}
