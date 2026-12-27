$ErrorActionPreference = 'Continue'
$Host.UI.RawUI.WindowTitle = 'BandBox AI Studio - Automatic PC Setup'

$WorkerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$VenvDir = Join-Path $WorkerDir '.venv'
$VenvPython = Join-Path $VenvDir 'Scripts\python.exe'
$ReqFile = Join-Path $WorkerDir 'requirements.txt'
$BinDir = Join-Path $WorkerDir 'bin'
$CloudflaredExe = Join-Path $BinDir 'cloudflared.exe'
$LaunchPs1 = Join-Path $WorkerDir 'launch-studio.ps1'
$LocalTmpDir = Join-Path $WorkerDir '.cache\tmp'

$null = New-Item -ItemType Directory -Force -Path $BinDir
$null = New-Item -ItemType Directory -Force -Path $LocalTmpDir
$env:TMP = $LocalTmpDir
$env:TEMP = $LocalTmpDir
$env:PIP_NO_CACHE_DIR = '1'

function Refresh-SessionPath {
    try {
        $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
        $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
        $parts = @()
        if ($machinePath) { $parts += $machinePath }
        if ($userPath) { $parts += $userPath }
        if ($parts.Count -gt 0) {
            $env:Path = ($parts -join ';')
        }
    } catch {}
}

function Test-CompatiblePythonExe {
    param(
        [string]$ExePath,
        [string[]]$PrefixArgs = @()
    )
    if (-not $ExePath -or -not (Test-Path $ExePath)) { return $false }
    try {
        & $ExePath @PrefixArgs -c "import sys; assert (3, 10) <= sys.version_info < (3, 13)" 2>$null | Out-Null
        return ($LASTEXITCODE -eq 0)
    } catch {
        return $false
    }
}

function Find-CompatiblePython {
    $pyLauncher = Get-Command py -ErrorAction SilentlyContinue
    if ($pyLauncher) {
        foreach ($ver in @('-3.12', '-3.11', '-3.10')) {
            if (Test-CompatiblePythonExe -ExePath $pyLauncher.Source -PrefixArgs @($ver)) {
                return @{ Exe = $pyLauncher.Source; Args = @($ver) }
            }
        }
    }

    $knownPaths = @(
        (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python312\python.exe'),
        'C:\Program Files\Python312\python.exe',
        'C:\Python312\python.exe',
        (Join-Path $env:LOCALAPPDATA 'Programs\Python\Python311\python.exe'),
        'C:\Program Files\Python311\python.exe',
        'C:\Python311\python.exe'
    )
    foreach ($p in $knownPaths) {
        if ($p -and (Test-CompatiblePythonExe -ExePath $p)) {
            return @{ Exe = $p; Args = @() }
        }
    }

    $sysPy = Get-Command python -ErrorAction SilentlyContinue
    if ($sysPy -and (Test-CompatiblePythonExe -ExePath $sysPy.Source)) {
        return @{ Exe = $sysPy.Source; Args = @() }
    }
    return $null
}

function Test-FfmpegInstalled {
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

Write-Host '============================================================' -ForegroundColor Cyan
Write-Host '  BandBox AI Studio - Automatic Dependency Check & Setup' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host 'Checking what is missing on this PC and installing automatically...' -ForegroundColor Gray
Write-Host ''

# [1/6] Python 3.10 - 3.12 check & auto-install
Write-Host '[1/6] Checking Python 3.12 (compatible with PyTorch CUDA)...' -ForegroundColor Yellow
$venvWorks = Test-CompatiblePythonExe -ExePath $VenvPython
$foundPy = $null

if ($venvWorks) {
    $venvVer = & $VenvPython --version 2>&1
    Write-Host "  Existing .venv Python is ready: $venvVer" -ForegroundColor Green
} else {
    $foundPy = Find-CompatiblePython
    if (-not $foundPy) {
        Write-Host '  Python 3.12 not found -> Auto-installing Python 3.12...' -ForegroundColor Cyan
        $winget = Get-Command winget -ErrorAction SilentlyContinue
        if ($winget) {
            Write-Host '  Installing via winget (Python.Python.3.12)...' -ForegroundColor DarkGray
            & $winget.Source install --id Python.Python.3.12 -e --source winget --accept-source-agreements --accept-package-agreements
            Refresh-SessionPath
            $foundPy = Find-CompatiblePython
        }
        if (-not $foundPy) {
            try {
                $pyInstaller = Join-Path $env:TEMP 'python-3.12.10-amd64.exe'
                Write-Host '  Downloading official Python 3.12.10 installer from python.org...' -ForegroundColor DarkGray
                Invoke-WebRequest -Uri 'https://www.python.org/ftp/python/3.12.10/python-3.12.10-amd64.exe' `
                    -OutFile $pyInstaller -UseBasicParsing -TimeoutSec 180
                Write-Host '  Running silent Python 3.12 installation (please wait ~30s)...' -ForegroundColor DarkGray
                $proc = Start-Process -FilePath $pyInstaller `
                    -ArgumentList '/quiet InstallAllUsers=0 PrependPath=1 Include_test=0 Include_pip=1' `
                    -Wait -PassThru
                Remove-Item -Force $pyInstaller -ErrorAction SilentlyContinue
                Refresh-SessionPath
                $foundPy = Find-CompatiblePython
            } catch {
                Write-Host "  [WARN] Direct Python installer download failed: $($_.Exception.Message)" -ForegroundColor DarkYellow
            }
        }
    }

    if (-not $foundPy) {
        Write-Host ''
        Write-Host '[ERROR] Could not auto-install Python 3.12 (check internet connection).' -ForegroundColor Red
        Write-Host 'Manual fallback: winget install Python.Python.3.12' -ForegroundColor Yellow
        Read-Host 'Press Enter to close'
        exit 1
    }
    $pyVerText = & $foundPy.Exe @($foundPy.Args) --version 2>&1
    Write-Host "  Python ready: $pyVerText" -ForegroundColor Green
}

# [2/6] Virtual environment (.venv) check & create
Write-Host '[2/6] Checking Python AI virtual environment (.venv)...' -ForegroundColor Yellow
if ($venvWorks) {
    Write-Host '  .venv is healthy -> keeping existing environment.' -ForegroundColor Green
} else {
    if (Test-Path $VenvDir) {
        Write-Host '  Removing broken/copied .venv before creating a clean local .venv...' -ForegroundColor DarkGray
        Remove-Item -Recurse -Force $VenvDir -ErrorAction SilentlyContinue
    }
    & $foundPy.Exe @($foundPy.Args) -m venv "$VenvDir"
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $VenvPython)) {
        Write-Host '[ERROR] Failed to create .venv.' -ForegroundColor Red
        Read-Host 'Press Enter to close'
        exit 1
    }
    & $VenvPython -m pip install --no-cache-dir --upgrade pip --quiet
    Write-Host '  Created local .venv successfully.' -ForegroundColor Green
}

# [3/6] GPU detection & PyTorch check/install
Write-Host '[3/6] Checking GPU & PyTorch...' -ForegroundColor Yellow
$gpuName = ''
try {
    $smi = & nvidia-smi --query-gpu=name --format=csv,noheader 2>$null
    if ($LASTEXITCODE -eq 0 -and $smi) {
        $gpuName = ($smi | Select-Object -First 1).ToString().Trim()
    }
} catch {}

& $VenvPython -c "import importlib.util, sys; sys.exit(0 if importlib.util.find_spec('torch') and importlib.util.find_spec('torchaudio') else 1)" 2>$null
$hasTorch = ($LASTEXITCODE -eq 0)
$hasCudaTorch = $false
if ($hasTorch) {
    & $VenvPython -c "import sys, torch; sys.exit(0 if torch.cuda.is_available() else 1)" 2>$null
    $hasCudaTorch = ($LASTEXITCODE -eq 0)
}

$isLegacyPascal = ($gpuName -match 'GTX\s*10|P100|P40|P4\b|Titan\s*X')
$isBlackwell = ($gpuName -match 'RTX\s*50')
$needTorchInstall = (-not $hasTorch) -or ($gpuName -and (-not $hasCudaTorch))
if (-not $needTorchInstall) {
    if ($gpuName) {
        Write-Host "  PyTorch CUDA is already ready for $gpuName." -ForegroundColor Green
    } else {
        Write-Host '  PyTorch CPU is already installed.' -ForegroundColor Green
    }
} elseif ($isBlackwell) {
    Write-Host "  Detected Blackwell GPU ($gpuName) -> Installing PyTorch 2.8.0 CUDA 12.8..." -ForegroundColor Cyan
    & $VenvPython -m pip install --no-cache-dir --force-reinstall torch==2.8.0 torchaudio==2.8.0 torchvision==0.23.0 --index-url https://download.pytorch.org/whl/cu128
} elseif ($isLegacyPascal) {
    Write-Host "  Detected Pascal GPU ($gpuName) -> Installing PyTorch 2.5.1 CUDA 12.4..." -ForegroundColor Cyan
    & $VenvPython -m pip install --no-cache-dir --force-reinstall torch==2.5.1 torchaudio==2.5.1 torchvision==0.20.1 --index-url https://download.pytorch.org/whl/cu124
} elseif ($gpuName) {
    Write-Host "  Detected Modern NVIDIA GPU ($gpuName) -> Installing PyTorch 2.8.0 CUDA 12.6..." -ForegroundColor Cyan
    & $VenvPython -m pip install --no-cache-dir --force-reinstall torch==2.8.0 torchaudio==2.8.0 torchvision==0.23.0 --index-url https://download.pytorch.org/whl/cu126
    & $VenvPython -c "import sys, torch; sys.exit(0 if torch.cuda.is_available() else 1)" 2>$null
    if ($LASTEXITCODE -ne 0) {
        Write-Host "  [WARN] CUDA 12.6 unavailable on current driver -> Falling back to PyTorch 2.5.1 CUDA 12.4..." -ForegroundColor DarkYellow
        & $VenvPython -m pip install --no-cache-dir --force-reinstall torch==2.5.1 torchaudio==2.5.1 torchvision==0.20.1 --index-url https://download.pytorch.org/whl/cu124
    }
} else {
    Write-Host '  No NVIDIA GPU detected -> Installing CPU PyTorch...' -ForegroundColor DarkYellow
    & $VenvPython -m pip install --no-cache-dir torch torchaudio
}

if ($needTorchInstall -and $LASTEXITCODE -ne 0) {
    Write-Host '[ERROR] PyTorch installation failed.' -ForegroundColor Red
    Read-Host 'Press Enter to close'
    exit 1
}

# [4/6] AI Worker Python dependencies (requirements.txt)
Write-Host '[4/6] Checking AI packages (Demucs, Whisper, FastAPI, yt-dlp)...' -ForegroundColor Yellow
$missingMods = & $VenvPython -c "import importlib.util; mods=['fastapi','uvicorn','requests','dotenv','demucs','soundfile','scipy','faster_whisper','yt_dlp','uroman']; print(','.join([m for m in mods if importlib.util.find_spec(m) is None]))" 2>$null
$missingStr = if ($missingMods) { ($missingMods | Select-Object -First 1).ToString().Trim() } else { 'all' }

if ($LASTEXITCODE -eq 0 -and $missingStr -eq '') {
    Write-Host '  All AI Python packages are already installed.' -ForegroundColor Green
} else {
    Write-Host "  Missing packages ($missingStr) -> Installing requirements.txt..." -ForegroundColor Cyan
    & $VenvPython -m pip install --no-cache-dir -r "$ReqFile"
    if ($LASTEXITCODE -ne 0) {
        Write-Host '[ERROR] Failed to install worker requirements.txt.' -ForegroundColor Red
        Read-Host 'Press Enter to close'
        exit 1
    }
    Write-Host '  Installed all AI packages successfully.' -ForegroundColor Green
}

# [5/6] FFmpeg check & auto-install (winget -> portable fallback into worker\bin)
Write-Host '[5/6] Checking FFmpeg...' -ForegroundColor Yellow
if (Test-FfmpegInstalled) {
    Write-Host '  FFmpeg is already installed.' -ForegroundColor Green
} else {
    $winget = Get-Command winget -ErrorAction SilentlyContinue
    if ($winget) {
        Write-Host '  Installing FFmpeg via winget (Gyan.FFmpeg)...' -ForegroundColor Cyan
        & $winget.Source install --id Gyan.FFmpeg -e --accept-source-agreements --accept-package-agreements
        Refresh-SessionPath
    }
    if (-not (Test-FfmpegInstalled)) {
        try {
            $ffZip = Join-Path $env:TEMP 'bandbox-ffmpeg-essentials.zip'
            $ffExtract = Join-Path $env:TEMP 'bandbox-ffmpeg-extract'
            if (Test-Path $ffExtract) { Remove-Item -Recurse -Force $ffExtract -ErrorAction SilentlyContinue }
            Write-Host '  Downloading portable FFmpeg directly into worker\bin...' -ForegroundColor Cyan
            Invoke-WebRequest -Uri 'https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip' `
                -OutFile $ffZip -UseBasicParsing -TimeoutSec 240
            Expand-Archive -Path $ffZip -DestinationPath $ffExtract -Force
            foreach ($binName in @('ffmpeg.exe', 'ffprobe.exe')) {
                $foundBin = Get-ChildItem -Path $ffExtract -Recurse -Filter $binName -ErrorAction SilentlyContinue | Select-Object -First 1
                if ($foundBin) {
                    Copy-Item -Path $foundBin.FullName -Destination (Join-Path $BinDir $binName) -Force
                }
            }
            Remove-Item -Force $ffZip -ErrorAction SilentlyContinue
            Remove-Item -Recurse -Force $ffExtract -ErrorAction SilentlyContinue
        } catch {
            Write-Host "  [WARN] Portable FFmpeg download failed: $($_.Exception.Message)" -ForegroundColor DarkYellow
        }
    }
    if (Test-FfmpegInstalled) {
        Write-Host '  FFmpeg installed successfully.' -ForegroundColor Green
    } else {
        Write-Host '  [WARN] FFmpeg could not be installed automatically. Run: winget install Gyan.FFmpeg' -ForegroundColor DarkYellow
    }
}

# [6/6] Cloudflare Tunnel binary (cloudflared.exe)
Write-Host '[6/6] Checking Cloudflare Tunnel binary (cloudflared.exe)...' -ForegroundColor Yellow
$cfReady = (Test-Path $CloudflaredExe) -or [bool](Get-Command cloudflared -ErrorAction SilentlyContinue)
if ($cfReady) {
    Write-Host '  cloudflared.exe is already ready.' -ForegroundColor Green
} else {
    try {
        Write-Host '  Downloading official cloudflared-windows-amd64.exe...' -ForegroundColor Cyan
        Invoke-WebRequest -Uri 'https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe' `
            -OutFile $CloudflaredExe -UseBasicParsing -TimeoutSec 90
        Write-Host '  Downloaded cloudflared.exe successfully.' -ForegroundColor Green
    } catch {
        Write-Host '  [WARN] Could not auto-download cloudflared.exe (worker can still run via Supabase queue).' -ForegroundColor DarkYellow
    }
}

# Clean any leftover pip cache on Drive C: directly (pip cache purge is disabled when PIP_NO_CACHE_DIR=1)
$pipDirs = @()
if ($env:LOCALAPPDATA) { $pipDirs += (Join-Path $env:LOCALAPPDATA 'pip') }
if ($env:USERPROFILE) { $pipDirs += (Join-Path $env:USERPROFILE '.cache\pip') }
foreach ($pipDir in $pipDirs) {
    if ($pipDir -and (Test-Path $pipDir)) {
        Remove-Item -Recurse -Force $pipDir -ErrorAction SilentlyContinue
    }
}

Write-Host ''
Write-Host 'All checks complete! Launching BandBox AI Studio...' -ForegroundColor Green
Start-Sleep -Seconds 1

if (Test-Path $LaunchPs1) {
    Start-Process -FilePath 'powershell.exe' `
        -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', "`"$LaunchPs1`"", '-SkipPreflightSetup') `
        -WorkingDirectory $WorkerDir `
        -WindowStyle Hidden
}
