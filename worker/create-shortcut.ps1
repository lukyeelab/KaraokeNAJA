param(
    [switch]$Desktop
)

$ErrorActionPreference = 'Stop'
$WorkerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir = Split-Path -Parent $WorkerDir
$BuildScript = Join-Path $WorkerDir 'build-launcher.ps1'
$ExePath = Join-Path $RootDir 'BandBox AI Studio.exe'
$LegacyLnk = Join-Path $RootDir 'BandBox AI Studio.lnk'

if (-not (Test-Path $ExePath)) {
    & $BuildScript
}

if (Test-Path $LegacyLnk) {
    Remove-Item -Force $LegacyLnk -ErrorAction SilentlyContinue
}

Write-Output "PORTABLE_LAUNCHER_READY: $ExePath"

if ($Desktop) {
    $desktopDir = [Environment]::GetFolderPath('Desktop')
    if ($desktopDir -and (Test-Path $desktopDir)) {
        $wsh = New-Object -ComObject WScript.Shell
        $desktopShortcut = Join-Path $desktopDir 'BandBox AI Studio.lnk'
        $sc = $wsh.CreateShortcut($desktopShortcut)
        $sc.TargetPath = $ExePath
        $sc.WorkingDirectory = $RootDir
        $sc.IconLocation = "$ExePath,0"
        $sc.Description = 'BandBox AI Studio - GPU Stem AI & RVC Voice Worker'
        $sc.Save()
        Write-Output "CREATED_DESKTOP_SHORTCUT: $desktopShortcut"
    }
}
