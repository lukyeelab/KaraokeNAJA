param(
    [switch]$SkipPreflightSetup
)

$ErrorActionPreference = 'Continue'
$WorkerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$VenvDir = Join-Path $WorkerDir '.venv'
$VenvPythonw = Join-Path $VenvDir 'Scripts\pythonw.exe'
$VenvPython = Join-Path $VenvDir 'Scripts\python.exe'
$PyVenvCfg = Join-Path $VenvDir 'pyvenv.cfg'
$BinDir = Join-Path $WorkerDir 'bin'
$CloudflaredExe = Join-Path $BinDir 'cloudflared.exe'
$StudioPy = Join-Path $WorkerDir 'studio_app.py'
$SetupPs1 = Join-Path $WorkerDir 'setup-pc.ps1'
$ProfileDir = Join-Path $WorkerDir '.cache\studio_app_profile'
$null = New-Item -ItemType Directory -Force -Path $ProfileDir

function Test-PythonRunnable {
    param(
        [string]$ExePath,
        [string[]]$PrefixArgs = @()
    )
    if (-not $ExePath -or -not (Test-Path $ExePath)) { return $false }
    try {
        & $ExePath @PrefixArgs -c "import sys, requests" 2>$null | Out-Null
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    }
}

function Test-VenvAllDeps {
    param([string]$ExePath)
    if (-not $ExePath -or -not (Test-Path $ExePath)) { return $false }
    try {
        # Ultra-fast (~4ms) spec check for all required worker packages without importing PyTorch
        & $ExePath -c "import importlib.util, sys; mods=('fastapi','uvicorn','requests','dotenv','torch','torchaudio','demucs','soundfile','scipy','faster_whisper','yt_dlp','uroman'); sys.exit(0 if all(importlib.util.find_spec(m) is not None for m in mods) else 1)" 2>$null | Out-Null
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    }
}

function Test-FfmpegPresent {
    if (Get-Command ffmpeg -ErrorAction SilentlyContinue) { return $true }
    if (Test-Path (Join-Path $BinDir 'ffmpeg.exe')) { return $true }
    if (Test-Path (Join-Path $VenvDir 'Scripts\ffmpeg.exe')) { return $true }
    if ($env:LOCALAPPDATA) {
        if (Test-Path (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\ffmpeg.exe')) { return $true }
        $wgPkgs = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
        if (Test-Path $wgPkgs) {
            $match = Get-ChildItem -Path $wgPkgs -Directory -Filter '*FFmpeg*' -ErrorAction SilentlyContinue |
                ForEach-Object { Get-ChildItem -Path $_.FullName -Recurse -Filter 'ffmpeg.exe' -ErrorAction SilentlyContinue } |
                Select-Object -First 1
            if ($match) { return $true }
        }
    }
    return $false
}

function Test-CloudflaredPresent {
    if (Test-Path $CloudflaredExe) { return $true }
    if (Get-Command cloudflared -ErrorAction SilentlyContinue) { return $true }
    return $false
}

function Repair-CopiedVenv {
    if (-not (Test-Path $PyVenvCfg) -or -not (Test-Path $VenvPython)) { return $false }
    $cfgText = Get-Content -Path $PyVenvCfg -Raw -ErrorAction SilentlyContinue
    if (-not $cfgText) { return $false }

    $targetMinor = $null
    if ($cfgText -match '(?m)^version\s*=\s*(\d+\.\d+)') {
        $targetMinor = $Matches[1]
    }

    $candidates = @()
    $pyLauncher = Get-Command py -ErrorAction SilentlyContinue
    if ($pyLauncher -and $targetMinor) {
        $candidates += ,@($pyLauncher.Source, @("-$targetMinor"))
    }
    $sysPy = Get-Command python -ErrorAction SilentlyContinue
    if ($sysPy) {
        $candidates += ,@($sysPy.Source, @())
    }

    foreach ($cand in $candidates) {
        $cExe = $cand[0]
        $cArgs = $cand[1]
        try {
            $info = & $cExe @cArgs -c "import os, sys; print(f'{sys.version_info.major}.{sys.version_info.minor}|{os.path.dirname(sys.executable)}|{sys.executable}')" 2>$null
            if ($LASTEXITCODE -eq 0 -and $info) {
                $parts = ($info | Select-Object -First 1).ToString().Trim().Split('|')
                if ($parts.Length -eq 3) {
                    $foundMinor = $parts[0]
                    $foundHome = $parts[1]
                    $foundExe = $parts[2]
                    if (-not $targetMinor -or $foundMinor -eq $targetMinor) {
                        $patched = [regex]::Replace($cfgText, '(?m)^home\s*=.*$', "home = $foundHome")
                        $patched = [regex]::Replace($patched, '(?m)^executable\s*=.*$', "executable = $foundExe")
                        Set-Content -Path $PyVenvCfg -Value $patched -Encoding UTF8 -NoNewline
                        if (Test-PythonRunnable -ExePath $VenvPython) {
                            return $true
                        }
                    }
                }
            }
        } catch {}
    }
    return $false
}

# Start Supervisor silently if not already listening on port 8788
$alive = $false
try {
    $r = Invoke-WebRequest -Uri 'http://127.0.0.1:8788/api/state' -UseBasicParsing -TimeoutSec 2
    if ($r.StatusCode -eq 200) { $alive = $true }
} catch {}

if (-not $alive) {
    $pyExe = $null
    $pyPrefixArgs = @()

    $venvReady = Test-PythonRunnable -ExePath $VenvPython
    if (-not $venvReady -and (Test-Path $PyVenvCfg)) {
        $venvReady = Repair-CopiedVenv
    }

    $needsAutoSetup = $false
    if (-not $SkipPreflightSetup -and (Test-Path $SetupPs1)) {
        if (-not $venvReady) {
            $needsAutoSetup = $true
        } elseif (-not (Test-VenvAllDeps -ExePath $VenvPython)) {
            $needsAutoSetup = $true
        } elseif (-not (Test-FfmpegPresent)) {
            $needsAutoSetup = $true
        } elseif (-not (Test-CloudflaredPresent)) {
            $needsAutoSetup = $true
        }
    }

    if ($needsAutoSetup) {
        # Auto-install only what is missing (Python 3.12, .venv, PyTorch, requirements, FFmpeg, cloudflared)
        Start-Process -FilePath 'powershell.exe' `
            -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$SetupPs1`"") `
            -WorkingDirectory $WorkerDir
        exit 0
    }

    if ($venvReady) {
        $pyExe = if (Test-Path $VenvPythonw) { $VenvPythonw } else { $VenvPython }
    } else {
        $sysPyw = Get-Command pythonw -ErrorAction SilentlyContinue
        $sysPy = Get-Command python -ErrorAction SilentlyContinue
        $sysPyLauncherW = Get-Command pyw -ErrorAction SilentlyContinue
        $sysPyLauncher = Get-Command py -ErrorAction SilentlyContinue
        if ($sysPyw) {
            $pyExe = $sysPyw.Source
        } elseif ($sysPy) {
            $pyExe = $sysPy.Source
        } elseif ($sysPyLauncherW) {
            $pyExe = $sysPyLauncherW.Source
            $pyPrefixArgs = @('-3')
        } elseif ($sysPyLauncher) {
            $pyExe = $sysPyLauncher.Source
            $pyPrefixArgs = @('-3')
        }
    }

    if ($pyExe) {
        $launchArgs = @($pyPrefixArgs + @("`"$StudioPy`"", '--no-browser'))
        Start-Process -FilePath $pyExe `
            -ArgumentList $launchArgs `
            -WorkingDirectory $WorkerDir `
            -WindowStyle Hidden
    }

    for ($i = 0; $i -lt 25; $i++) {
        Start-Sleep -Milliseconds 300
        try {
            $r = Invoke-WebRequest -Uri 'http://127.0.0.1:8788/api/state' -UseBasicParsing -TimeoutSec 2
            if ($r.StatusCode -eq 200) { $alive = $true; break }
        } catch {}
    }
}

# Open sleek borderless native desktop window (Edge or Chrome App Mode)
$url = 'http://127.0.0.1:8788'
$candidates = @(
    'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
    'C:\Program Files\Microsoft\Edge\Application\msedge.exe',
    'C:\Program Files\Google\Chrome\Application\chrome.exe',
    'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe'
)
$browser = $candidates | Where-Object { Test-Path $_ } | Select-Object -First 1

if ($browser) {
    Start-Process -FilePath $browser -ArgumentList @(
        "--app=$url",
        "--window-size=960,760",
        "--user-data-dir=`"$ProfileDir`"",
        "--no-first-run",
        "--disable-extensions"
    )
} else {
    Start-Process $url
}
