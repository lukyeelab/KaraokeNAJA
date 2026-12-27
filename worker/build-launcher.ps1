$ErrorActionPreference = 'Stop'
$WorkerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir = Split-Path -Parent $WorkerDir
$SourceCs = Join-Path $WorkerDir 'launcher\BandBoxLauncher.cs'
$IconPath = Join-Path $WorkerDir 'assets\bandbox-studio.ico'
$OutExe = Join-Path $RootDir 'BandBox AI Studio.exe'

if (-not (Test-Path $SourceCs)) {
    throw "Missing launcher source: $SourceCs"
}
if (-not (Test-Path $IconPath)) {
    throw "Missing icon file: $IconPath"
}

$cscCandidates = @(
    'C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe',
    'C:\Windows\Microsoft.NET\Framework\v4.0.30319\csc.exe'
)
$csc = $cscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $csc) {
    throw 'Could not find built-in Windows .NET Framework csc.exe compiler.'
}

& $csc /nologo /target:winexe /optimize+ /utf8output `
    "/win32icon:$IconPath" `
    '/reference:System.Windows.Forms.dll' `
    "/out:$OutExe" `
    "$SourceCs"

if ($LASTEXITCODE -ne 0 -or -not (Test-Path $OutExe)) {
    throw "Failed to compile BandBox AI Studio.exe (exit $LASTEXITCODE)"
}

$item = Get-Item $OutExe
Write-Output ("BUILT_LAUNCHER: {0} ({1:N0} bytes)" -f $item.FullName, $item.Length)
