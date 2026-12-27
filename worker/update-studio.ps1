param(
    [string]$Repo = 'lukyeelab/KaraokeNAJA',
    [string]$Branch = 'main'
)

$ErrorActionPreference = 'Continue'
$Host.UI.RawUI.WindowTitle = 'BandBox AI Studio - Over-The-Air Updater'

$WorkerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir = Split-Path -Parent $WorkerDir
$VenvPython = Join-Path $WorkerDir '.venv\Scripts\python.exe'
$CacheDir = Join-Path $WorkerDir '.cache'
$LocalTmpDir = Join-Path $CacheDir 'tmp'
$VersionFile = Join-Path $CacheDir 'installed_version.json'
$LaunchPs1 = Join-Path $WorkerDir 'launch-studio.ps1'

$null = New-Item -ItemType Directory -Force -Path $LocalTmpDir
$env:TMP = $LocalTmpDir
$env:TEMP = $LocalTmpDir
$env:PIP_NO_CACHE_DIR = '1'

Write-Host '============================================================' -ForegroundColor Cyan
Write-Host "  BandBox AI Studio - OTA Auto-Updater ($Repo@$Branch)" -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host 'Safe update: .env, .venv, .cache, applio, and bin are preserved.' -ForegroundColor Gray
Write-Host ''

# [1/5] Gracefully stop running BandBox AI Studio so no files are locked
Write-Host '[1/5] Stopping running BandBox AI Studio gracefully...' -ForegroundColor Yellow
try {
    $null = Invoke-WebRequest -Uri 'http://127.0.0.1:8788/api/shutdown' -Method Post -UseBasicParsing -TimeoutSec 4
    Write-Host '  Sent clean shutdown signal (Vercel marked Offline).' -ForegroundColor Green
    Start-Sleep -Milliseconds 1600
} catch {
    Write-Host '  Studio is not running (continuing).' -ForegroundColor DarkGray
}

# [2/5] Query latest commit info from GitHub
Write-Host '[2/5] Checking latest commit on GitHub...' -ForegroundColor Yellow
$remoteFullSha = ''
$remoteShortSha = ''
$remoteMsg = ''
try {
    $metaRes = Invoke-WebRequest `
        -Uri "https://api.github.com/repos/$Repo/commits/$Branch" `
        -Headers @{ 'User-Agent' = 'BandBoxStudioUpdater/1.0' } `
        -UseBasicParsing -TimeoutSec 15
    $metaJson = $metaRes.Content | ConvertFrom-Json
    $remoteFullSha = [string]$metaJson.sha
    if ($remoteFullSha.Length -ge 7) {
        $remoteShortSha = $remoteFullSha.Substring(0, 7)
    }
    $rawMsg = [string]$metaJson.commit.message
    $remoteMsg = ($rawMsg -split "`r?`n")[0].Trim()
    Write-Host "  Latest commit: $remoteShortSha - $remoteMsg" -ForegroundColor Green
} catch {
    Write-Host "  [WARN] Could not query GitHub metadata: $($_.Exception.Message)" -ForegroundColor DarkYellow
}

# [3/5] Apply update (Git fast-forward on dev PC, or GitHub zip overlay on portable PCs)
Write-Host '[3/5] Downloading and applying latest worker & Studio files...' -ForegroundColor Yellow
$gitDir = Join-Path $RootDir '.git'
$gitCmd = Get-Command git -ErrorAction SilentlyContinue
$updatedOk = $false

if ((Test-Path $gitDir) -and $gitCmd) {
    Push-Location $RootDir
    try {
        $dirty = & $gitCmd.Source status --porcelain 2>$null
        if ($dirty) {
            Write-Host '  [WARN] This PC has uncommitted local git changes; skipping git pull to protect your work.' -ForegroundColor DarkYellow
            $updatedOk = $true
        } else {
            Write-Host "  Running git pull --ff-only origin $Branch..." -ForegroundColor Cyan
            & $gitCmd.Source pull --ff-only origin $Branch
            if ($LASTEXITCODE -eq 0) {
                $updatedOk = $true
                if (-not $remoteShortSha) {
                    $remoteShortSha = (& $gitCmd.Source rev-parse --short HEAD 2>$null).Trim()
                }
                Write-Host '  Git pull completed.' -ForegroundColor Green
            }
        }
    } finally {
        Pop-Location
    }
} else {
    $zipPath = Join-Path $env:TEMP 'bandbox-ota-update.zip'
    $extractDir = Join-Path $env:TEMP 'bandbox-ota-extract'
    try {
        if (Test-Path $extractDir) { Remove-Item -Recurse -Force $extractDir -ErrorAction SilentlyContinue }
        if (Test-Path $zipPath) { Remove-Item -Force $zipPath -ErrorAction SilentlyContinue }

        $zipUrl = "https://github.com/$Repo/archive/refs/heads/$Branch.zip"
        Write-Host "  Downloading $zipUrl ..." -ForegroundColor Cyan
        Invoke-WebRequest -Uri $zipUrl -OutFile $zipPath -UseBasicParsing -TimeoutSec 120
        Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force

        $repoRootInZip = Get-ChildItem -Path $extractDir -Directory | Select-Object -First 1
        if (-not $repoRootInZip) {
            throw 'Archive did not contain expected root folder.'
        }
        $srcWorker = Join-Path $repoRootInZip.FullName 'worker'
        if (-not (Test-Path $srcWorker)) {
            throw 'Archive did not contain worker/ directory.'
        }

        # Copy ONLY application code & scripts — NEVER touch .env, .venv, .cache, applio, bin, logs, tmp_jobs
        Get-ChildItem -Path $srcWorker -Filter '*.py' -File | ForEach-Object {
            Copy-Item -Path $_.FullName -Destination (Join-Path $WorkerDir $_.Name) -Force
        }

        $safeWorkerFiles = @(
            'studio_ui.html',
            'requirements.txt',
            'launch-studio.ps1',
            'setup-pc.ps1',
            'setup-rvc.ps1',
            'update-studio.ps1',
            'run-studio.vbs',
            'build-launcher.ps1',
            'create-shortcut.ps1',
            'export-portable-pack.ps1',
            'install-autostart.ps1',
            'uninstall-autostart.ps1',
            'README.md'
        )
        foreach ($f in $safeWorkerFiles) {
            $srcFile = Join-Path $srcWorker $f
            if (Test-Path $srcFile) {
                Copy-Item -Path $srcFile -Destination (Join-Path $WorkerDir $f) -Force
            }
        }

        foreach ($sub in @('assets', 'launcher')) {
            $srcSub = Join-Path $srcWorker $sub
            if (Test-Path $srcSub) {
                $dstSub = Join-Path $WorkerDir $sub
                $null = New-Item -ItemType Directory -Force -Path $dstSub
                Copy-Item -Path (Join-Path $srcSub '*') -Destination $dstSub -Recurse -Force
            }
        }

        $srcExe = Join-Path $repoRootInZip.FullName 'BandBox AI Studio.exe'
        $dstExe = Join-Path $RootDir 'BandBox AI Studio.exe'
        if ((Test-Path $srcExe) -and (Test-Path $dstExe)) {
            try {
                Copy-Item -Path $srcExe -Destination $dstExe -Force
            } catch {
                Write-Host '  [INFO] BandBox AI Studio.exe is unchanged or in use (skipped exe overwrite).' -ForegroundColor DarkGray
            }
        }

        $updatedOk = $true
        Write-Host '  Updated worker & BandBox AI Studio files successfully.' -ForegroundColor Green
    } catch {
        Write-Host "  [ERROR] Update download/apply failed: $($_.Exception.Message)" -ForegroundColor Red
    } finally {
        Remove-Item -Force $zipPath -ErrorAction SilentlyContinue
        Remove-Item -Recurse -Force $extractDir -ErrorAction SilentlyContinue
    }
}

if (-not $updatedOk) {
    Write-Host ''
    Write-Host '[ERROR] Update did not complete. Check internet connection and try again.' -ForegroundColor Red
    Read-Host 'Press Enter to close'
    exit 1
}

# Persist installed_version.json cleanly inside worker\.cache
if ($remoteShortSha) {
    $null = New-Item -ItemType Directory -Force -Path $CacheDir
    $verObj = [ordered]@{
        sha       = $remoteShortSha
        fullSha   = $remoteFullSha
        message   = $remoteMsg
        repo      = $Repo
        branch    = $Branch
        updatedAt = [DateTime]::UtcNow.ToString('o')
    }
    [System.IO.File]::WriteAllText(
        $VersionFile,
        ($verObj | ConvertTo-Json -Depth 3),
        (New-Object System.Text.UTF8Encoding($false))
    )
}

# [4/5] Check if new requirements were introduced, verify CUDA PyTorch, & purge Drive C: pip cache
Write-Host '[4/5] Checking Python dependencies, GPU CUDA PyTorch, & cleaning Drive C: pip cache...' -ForegroundColor Yellow
if (Test-Path $VenvPython) {
    & $VenvPython -c "import importlib.util, sys; mods=('fastapi','uvicorn','requests','dotenv','torch','torchaudio','demucs','soundfile','scipy','faster_whisper','yt_dlp','uroman'); sys.exit(0 if all(importlib.util.find_spec(m) is not None for m in mods) else 1)" 2>$null
    if ($LASTEXITCODE -ne 0) {
        Write-Host '  Installing newly required packages from requirements.txt (--no-cache-dir)...' -ForegroundColor Cyan
        & $VenvPython -m pip install --no-cache-dir -r (Join-Path $WorkerDir 'requirements.txt') --quiet
    } else {
        Write-Host '  All Python dependencies are up to date.' -ForegroundColor Green
    }

    # Auto-heal CPU-only PyTorch AND upgrade Modern NVIDIA GPUs (RTX 20/30/40/50) to PyTorch 2.8+ for transformers 5.x
    $gpuName = ''
    try {
        $smi = & nvidia-smi --query-gpu=name --format=csv,noheader 2>$null
        if ($LASTEXITCODE -eq 0 -and $smi) {
            $gpuName = ($smi | Select-Object -First 1).ToString().Trim()
        }
    } catch {}
    if ($gpuName) {
        $isLegacyPascal = ($gpuName -match 'GTX\s*10|P100|P40|P4\b|Titan\s*X')
        $isBlackwell = ($gpuName -match 'RTX\s*50')

        & $VenvPython -c "import sys, torch; sys.exit(0 if torch.cuda.is_available() else 1)" 2>$null
        $cudaOk = ($LASTEXITCODE -eq 0)

        $modernNeedsUpgrade = $false
        if ($cudaOk -and (-not $isLegacyPascal)) {
            & $VenvPython -c "import sys, importlib.metadata as m; p=m.version('torch').split('+')[0].split('.')[:2]; v=tuple(int(''.join(c for c in x if c.isdigit()) or '0') for x in p); sys.exit(0 if v >= (2, 6) else 1)" 2>$null
            if ($LASTEXITCODE -ne 0) {
                $modernNeedsUpgrade = $true
            }
        }

        if ((-not $cudaOk) -or $modernNeedsUpgrade) {
            if ($isBlackwell) {
                Write-Host "  [UPGRADE] Installing PyTorch 2.8.0 CUDA 12.8 for $gpuName (--no-cache-dir)..." -ForegroundColor Cyan
                & $VenvPython -m pip install --no-cache-dir --force-reinstall torch==2.8.0 torchaudio==2.8.0 torchvision==0.23.0 --index-url https://download.pytorch.org/whl/cu128
            } elseif ($isLegacyPascal) {
                Write-Host "  [FIX] NVIDIA Pascal GPU ($gpuName) detected but PyTorch is CPU-only -> restoring PyTorch 2.5.1 CUDA 12.4 (--no-cache-dir)..." -ForegroundColor Cyan
                & $VenvPython -m pip install --no-cache-dir --force-reinstall torch==2.5.1 torchaudio==2.5.1 torchvision==0.20.1 --index-url https://download.pytorch.org/whl/cu124
            } else {
                Write-Host "  [UPGRADE] Upgrading Modern GPU ($gpuName) to PyTorch 2.8.0 CUDA 12.6 for max speed & transformers 5.x (--no-cache-dir)..." -ForegroundColor Cyan
                & $VenvPython -m pip install --no-cache-dir --force-reinstall torch==2.8.0 torchaudio==2.8.0 torchvision==0.23.0 --index-url https://download.pytorch.org/whl/cu126
                & $VenvPython -c "import sys, torch; sys.exit(0 if torch.cuda.is_available() else 1)" 2>$null
                if ($LASTEXITCODE -ne 0) {
                    Write-Host "  [WARN] CUDA 12.6 unavailable on current driver -> Falling back to PyTorch 2.5.1 CUDA 12.4..." -ForegroundColor DarkYellow
                    & $VenvPython -m pip install --no-cache-dir --force-reinstall torch==2.5.1 torchaudio==2.5.1 torchvision==0.20.1 --index-url https://download.pytorch.org/whl/cu124
                }
            }
            $recheck = & $VenvPython -c "import torch; print(f'{torch.__version__} on {torch.cuda.get_device_name(0)}' if torch.cuda.is_available() else 'CPU')" 2>$null
            Write-Host "  PyTorch active device after setup: $recheck" -ForegroundColor Green
        } else {
            $curVer = & $VenvPython -c "import torch; print(torch.__version__)" 2>$null
            Write-Host "  CUDA PyTorch ($curVer) verified on $gpuName." -ForegroundColor Green
        }
    }

    # Self-heal Applio RVC packages: pin transformers 4.57.6 ONLY when PyTorch < 2.6 (Legacy Pascal / fallback);
    # Modern RTX GPUs running PyTorch 2.8+ keep full transformers 5.x!
    $applioDir = Join-Path $WorkerDir 'applio'
    if (Test-Path (Join-Path $applioDir 'core.py')) {
        & $VenvPython -c "import sys, importlib.metadata as m; v=lambda n: tuple(int(''.join(c for c in p if c.isdigit()) or '0') for p in m.version(n).split('+')[0].split('.')[:2]); sys.exit(1 if (v('torch') < (2, 6) and v('transformers') >= (5, 0)) else 0)" 2>$null
        if ($LASTEXITCODE -eq 1) {
            Write-Host '  [FIX] Downgrading transformers 5.x -> 4.57.6 for PyTorch 2.5.1 CUDA compatibility (--no-cache-dir)...' -ForegroundColor Cyan
            & $VenvPython -m pip install --no-cache-dir transformers==4.57.6 --quiet
        }
    }
    if (Test-Path (Join-Path $applioDir 'backend\infer\infer.py')) {
        & $VenvPython -c "import importlib.util, sys; mods=('click','soxr','stftpitchshift','psutil'); sys.exit(0 if all(importlib.util.find_spec(m) is not None for m in mods) else 1)" 2>$null
        if ($LASTEXITCODE -ne 0) {
            Write-Host '  Installing Applio 2026 helper packages (click, soxr, stftpitchshift, psutil)...' -ForegroundColor Cyan
            & $VenvPython -m pip install --no-cache-dir click soxr stftpitchshift psutil --quiet
        }
        $rmvpeNew = Join-Path $applioDir 'models\predictors\rmvpe.pt'
        $cvecNew = Join-Path $applioDir 'models\embedders\contentvec'
        $hasCvec = (Test-Path (Join-Path $cvecNew 'model.safetensors')) -or (Test-Path (Join-Path $cvecNew 'pytorch_model.bin'))
        if ((-not (Test-Path $rmvpeNew)) -or (-not $hasCvec)) {
            Write-Host '  Downloading missing Applio 2026 base models (rmvpe.pt, contentvec)...' -ForegroundColor Cyan
            Push-Location $applioDir
            try {
                & $VenvPython core.py prerequisites --pretraineds-hifigan --models --no-exe
            } catch {
                Write-Host "  [WARN] Applio prerequisites warning: $($_.Exception.Message)" -ForegroundColor DarkYellow
            } finally {
                Pop-Location
            }
        }
    }
}

$freedBytes = 0
$pipDirs = @()
if ($env:LOCALAPPDATA) { $pipDirs += (Join-Path $env:LOCALAPPDATA 'pip') }
if ($env:USERPROFILE) { $pipDirs += (Join-Path $env:USERPROFILE '.cache\pip') }
foreach ($pipDir in $pipDirs) {
    if ($pipDir -and (Test-Path $pipDir)) {
        try {
            $bytesBefore = (Get-ChildItem -Path $pipDir -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum).Sum
            if ($bytesBefore) { $freedBytes += [long]$bytesBefore }
        } catch {}
        Remove-Item -Recurse -Force $pipDir -ErrorAction SilentlyContinue
    }
}
$freedMb = [math]::Round($freedBytes / 1MB, 1)
if ($freedMb -gt 0) {
    Write-Host "  Cleaned Drive C: pip cache (freed $freedMb MB)." -ForegroundColor Green
} else {
    Write-Host '  Drive C: pip cache is already clean.' -ForegroundColor Green
}

# [5/5] Relaunch BandBox AI Studio cleanly
Write-Host '[5/5] Launching updated BandBox AI Studio...' -ForegroundColor Yellow
if (Test-Path $LaunchPs1) {
    Start-Process -FilePath 'powershell.exe' `
        -ArgumentList @('-NoProfile', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-File', "`"$LaunchPs1`"") `
        -WorkingDirectory $WorkerDir `
        -WindowStyle Hidden
}

Write-Host ''
Write-Host "Update complete ($remoteShortSha)! BandBox AI Studio is reopening..." -ForegroundColor Green
Start-Sleep -Seconds 2
