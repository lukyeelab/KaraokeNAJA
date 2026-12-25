param(
    [switch]$Desktop
)

$ErrorActionPreference = 'Stop'
$WorkerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir = Split-Path -Parent $WorkerDir
$VbsPath = Join-Path $WorkerDir 'run-studio.vbs'
$IconPath = Join-Path $WorkerDir 'assets\bandbox-studio.ico'

if (-not (Test-Path $VbsPath)) {
    throw "Missing launcher script: $VbsPath"
}
if (-not (Test-Path $IconPath)) {
    throw "Missing icon file: $IconPath"
}

$wsh = New-Object -ComObject WScript.Shell

function New-BandBoxShortcut {
    param([string]$ShortcutPath)
    $sc = $wsh.CreateShortcut($ShortcutPath)
    $sc.TargetPath = "$env:WINDIR\System32\wscript.exe"
    $sc.Arguments = "//nologo `"$VbsPath`""
    $sc.WorkingDirectory = $RootDir
    $sc.IconLocation = "$IconPath,0"
    $sc.Description = 'BandBox AI Studio — GPU Stem AI & RVC Voice Worker'
    $sc.Save()
    Write-Output "CREATED_SHORTCUT: $ShortcutPath"
}

$rootShortcut = Join-Path $RootDir 'BandBox AI Studio.lnk'
New-BandBoxShortcut -ShortcutPath $rootShortcut

if ($Desktop) {
    $desktopDir = [Environment]::GetFolderPath('Desktop')
    if ($desktopDir -and (Test-Path $desktopDir)) {
        $desktopShortcut = Join-Path $desktopDir 'BandBox AI Studio.lnk'
        New-BandBoxShortcut -ShortcutPath $desktopShortcut
    }
}
