$ErrorActionPreference = 'Continue'
$Host.UI.RawUI.WindowTitle = 'BandBox AI Studio - First-Time PC Setup'

$WorkerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$VenvDir = Join-Path $WorkerDir '.venv'
$VenvPython = Join-Path $VenvDir 'Scripts\python.exe'
$ReqFile = Join-Path $WorkerDir 'requirements.txt'
$BinDir = Join-Path $WorkerDir 'bin'
$CloudflaredExe = Join-Path $BinDir 'cloudflared.exe'
$LaunchPs1 = Join-Path $WorkerDir 'launch-studio.ps1'

Write-Host '============================================================' -ForegroundColor Cyan
Write-Host '  BandBox AI Studio - Automatic First-Time PC Setup' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ''

# [1/5] Locate Python 3.12 / 3.11 / 3.x on this PC
Write-Host '[1/6] Checking Python installation on this PC...' -ForegroundColor Yellow
$pyExe = $null
$pyPrefixArgs = @()

$pyLauncher = Get-Command py -ErrorAction SilentlyContinue
if ($pyLauncher) {
    foreach ($ver in @('-3.12', '-3.11', '-3')) {
        & $pyLauncher.Source $ver -c "import sys; assert sys.version_info >= (3, 10)" 2>$null
        if ($LASTEXITCODE -eq 0) {
            $pyExe = $pyLauncher.Source
            $pyPrefixArgs = @($ver)
            break
        }
    }
}

if (-not $pyExe) {
    $sysPy = Get-Command python -ErrorAction SilentlyContinue
    if ($sysPy) {
        & $sysPy.Source -c "import sys; assert sys.version_info >= (3, 10)" 2>$null
        if ($LASTEXITCODE -eq 0) {
            $pyExe = $sysPy.Source
            $pyPrefixArgs = @()
        }
    }
}

if (-not $pyExe) {
    Write-Host ''
    Write-Host '[ERROR] Python 3.10+ was not found on this PC.' -ForegroundColor Red
    Write-Host 'Please install Python 3.12 first (1 command in PowerShell):' -ForegroundColor White
    Write-Host '  winget install Python.Python.3.12' -ForegroundColor Green
    Write-Host ''
    Write-Host 'After installing Python 3.12, double-click BandBox AI Studio.exe again.' -ForegroundColor White
    Write-Host ''
    Read-Host 'Press Enter to close'
    exit 1
}

$pyVerText = & $pyExe @pyPrefixArgs --version 2>&1
Write-Host "  Found: $pyVerText ($pyExe $($pyPrefixArgs -join ' '))" -ForegroundColor Green

# [2/5] Create clean local .venv on this PC
Write-Host '[2/6] Creating Python AI virtual environment (.venv)...' -ForegroundColor Yellow
if (Test-Path $VenvDir) {
    Write-Host '  Replacing copied/incompatible .venv with a fresh local .venv...' -ForegroundColor DarkGray
    Remove-Item -Recurse -Force $VenvDir -ErrorAction SilentlyContinue
}
& $pyExe @pyPrefixArgs -m venv "$VenvDir"
if ($LASTEXITCODE -ne 0 -or -not (Test-Path $VenvPython)) {
    Write-Host '[ERROR] Failed to create .venv.' -ForegroundColor Red
    Read-Host 'Press Enter to close'
    exit 1
}
& $VenvPython -m pip install --upgrade pip --quiet

# [3/5] Detect GPU and install optimal PyTorch build
Write-Host '[3/6] Detecting GPU and installing matching PyTorch...' -ForegroundColor Yellow
$gpuName = ''
try {
    $smi = & nvidia-smi --query-gpu=name --format=csv,noheader 2>$null
    if ($LASTEXITCODE -eq 0 -and $smi) {
        $gpuName = ($smi | Select-Object -First 1).ToString().Trim()
    }
} catch {}

if ($gpuName -match 'RTX\s*50') {
    Write-Host "  Detected Blackwell GPU ($gpuName) -> Installing PyTorch CUDA 12.8..." -ForegroundColor Green
    & $VenvPython -m pip install torch torchaudio --index-url https://download.pytorch.org/whl/cu128
} elseif ($gpuName) {
    Write-Host "  Detected NVIDIA GPU ($gpuName) -> Installing PyTorch 2.5.1 CUDA 12.4..." -ForegroundColor Green
    & $VenvPython -m pip install torch==2.5.1 torchaudio==2.5.1 --index-url https://download.pytorch.org/whl/cu124
} else {
    Write-Host '  No NVIDIA GPU detected -> Installing CPU PyTorch...' -ForegroundColor DarkYellow
    & $VenvPython -m pip install torch torchaudio
}

if ($LASTEXITCODE -ne 0) {
    Write-Host '[ERROR] PyTorch installation failed.' -ForegroundColor Red
    Read-Host 'Press Enter to close'
    exit 1
}

# [4/6] Install AI Worker dependencies
Write-Host '[4/6] Installing Demucs, Whisper, FastAPI, yt-dlp (requirements.txt)...' -ForegroundColor Yellow
& $VenvPython -m pip install -r "$ReqFile"
if ($LASTEXITCODE -ne 0) {
    Write-Host '[ERROR] Failed to install worker requirements.txt.' -ForegroundColor Red
    Read-Host 'Press Enter to close'
    exit 1
}

# [5/6] Check FFmpeg (auto-install via winget if missing)
Write-Host '[5/6] Checking FFmpeg...' -ForegroundColor Yellow
$ffmpegFound = $false
if (Get-Command ffmpeg -ErrorAction SilentlyContinue) {
    $ffmpegFound = $true
} elseif ($env:LOCALAPPDATA) {
    $wgLink = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\ffmpeg.exe'
    if (Test-Path $wgLink) { $ffmpegFound = $true }
    if (-not $ffmpegFound) {
        $wgPkgs = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'
        if (Test-Path $wgPkgs) {
            $match = Get-ChildItem -Path $wgPkgs -Recurse -Filter 'ffmpeg.exe' -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($match) { $ffmpegFound = $true }
        }
    }
}
if ($ffmpegFound) {
    Write-Host '  FFmpeg is already installed.' -ForegroundColor Green
} else {
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if ($winget) {
        Write-Host '  Installing FFmpeg via winget (Gyan.FFmpeg)...' -ForegroundColor DarkGray
        & $winget.Source install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements
        if ($LASTEXITCODE -eq 0) {
            Write-Host '  FFmpeg installed successfully.' -ForegroundColor Green
        } else {
            Write-Host '  [WARN] Could not auto-install FFmpeg. Run: winget install Gyan.FFmpeg' -ForegroundColor DarkYellow
        }
    } else {
        Write-Host '  [WARN] FFmpeg not found. Install it from https://www.gyan.dev/ffmpeg/builds/' -ForegroundColor DarkYellow
    }
}

# [6/6] Ensure cloudflared.exe exists for automatic Vercel HTTPS tunnel
Write-Host '[6/6] Checking Cloudflare Tunnel binary (cloudflared.exe)...' -ForegroundColor Yellow
if (-not (Test-Path $CloudflaredExe)) {
    try {
        $null = New-Item -ItemType Directory -Force -Path $BinDir
        Write-Host '  Downloading official cloudflared-windows-amd64.exe...' -ForegroundColor DarkGray
        Invoke-WebRequest -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' `
            -OutFile $CloudflaredExe -UseBasicParsing -TimeoutSec 60
        Write-Host '  Downloaded cloudflared.exe successfully.' -ForegroundColor Green
    } catch {
        Write-Host '  [WARN] Could not auto-download cloudflared.exe (worker can still run via Supabase queue).' -ForegroundColor DarkYellow
    }
} else {
    Write-Host '  cloudflared.exe is already present.' -ForegroundColor Green
}

Write-Host ''
Write-Host 'Setup complete! Launching BandBox AI Studio...' -ForegroundColor Green
Start-Sleep -Seconds 1

if (Test-Path $LaunchPs1) {
    Start-Process -FilePath 'powershell.exe' `
        -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', "`"$LaunchPs1`"") `
        -WorkingDirectory $WorkerDir `
        -WindowStyle Hidden
}
