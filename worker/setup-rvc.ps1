$ErrorActionPreference = 'Continue'
$Host.UI.RawUI.WindowTitle = 'BandBox AI Studio - Install RVC v2 / Applio Engine'

$WorkerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$VenvPython = Join-Path $WorkerDir '.venv\Scripts\python.exe'
$ApplioDir = Join-Path $WorkerDir 'applio'
$SetupPcPs1 = Join-Path $WorkerDir 'setup-pc.ps1'
$CacheDir = Join-Path $WorkerDir '.cache'
$LocalTmpDir = Join-Path $CacheDir 'tmp'

foreach ($d in @($CacheDir, $LocalTmpDir, (Join-Path $CacheDir 'torch'), (Join-Path $CacheDir 'huggingface'))) {
    $null = New-Item -ItemType Directory -Force -Path $d
}
$env:TMP = $LocalTmpDir
$env:TEMP = $LocalTmpDir
$env:TORCH_HOME = Join-Path $CacheDir 'torch'
$env:HF_HOME = Join-Path $CacheDir 'huggingface'
$env:XDG_CACHE_HOME = $CacheDir
$env:PIP_NO_CACHE_DIR = '1'

Write-Host '============================================================' -ForegroundColor Magenta
Write-Host '  BandBox AI Studio - Automatic RVC v2 / Applio Setup' -ForegroundColor Magenta
Write-Host '============================================================' -ForegroundColor Magenta
Write-Host 'Installs Applio RVC engine + packages so this PC can train/clone voices' -ForegroundColor Gray
Write-Host 'and automatically pull your voice models from Google Drive 5TB.' -ForegroundColor Gray
Write-Host ''

# Pause running AI Worker cleanly so .venv torch/numpy DLLs are not locked during pip install
try {
    $null = Invoke-WebRequest -Uri 'http://127.0.0.1:8788/api/stop' -Method Post -UseBasicParsing -TimeoutSec 5
    Write-Host '[0/4] Paused running AI Worker cleanly so .venv files are unlocked...' -ForegroundColor DarkGray
    Start-Sleep -Milliseconds 1200
} catch {}

if (-not (Test-Path $VenvPython)) {
    Write-Host '[0/4] Base .venv not found -> running setup-pc.ps1 first...' -ForegroundColor Yellow
    if (Test-Path $SetupPcPs1) {
        & $SetupPcPs1
    }
    if (-not (Test-Path $VenvPython)) {
        Write-Host '[ERROR] worker\.venv\Scripts\python.exe is missing.' -ForegroundColor Red
        Read-Host 'Press Enter to close'
        exit 1
    }
}

# [1/4] Install Applio engine into worker\applio
Write-Host '[1/4] Checking Applio RVC engine (worker\applio)...' -ForegroundColor Yellow
if (Test-Path (Join-Path $ApplioDir 'core.py')) {
    Write-Host '  worker\applio is already installed.' -ForegroundColor Green
} else {
    $cloned = $false
    $gitCmd = Get-Command git -ErrorAction SilentlyContinue
    if ($gitCmd) {
        Write-Host '  Cloning official IAHispano/Applio via git...' -ForegroundColor Cyan
        & $gitCmd.Source clone --depth 1 https://github.com/IAHispano/Applio.git "$ApplioDir"
        if ($LASTEXITCODE -eq 0 -and (Test-Path (Join-Path $ApplioDir 'core.py'))) {
            $cloned = $true
        }
    }
    if (-not $cloned) {
        try {
            $zipPath = Join-Path $env:TEMP 'bandbox-applio-main.zip'
            $extractDir = Join-Path $env:TEMP 'bandbox-applio-extract'
            if (Test-Path $extractDir) { Remove-Item -Recurse -Force $extractDir -ErrorAction SilentlyContinue }
            Write-Host '  Downloading Applio source archive from GitHub...' -ForegroundColor Cyan
            Invoke-WebRequest -Uri 'https://github.com/IAHispano/Applio/archive/refs/heads/main.zip' `
                -OutFile $zipPath -UseBasicParsing -TimeoutSec 240
            Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
            $inner = Get-ChildItem -Path $extractDir -Directory | Select-Object -First 1
            if ($inner) {
                if (Test-Path $ApplioDir) { Remove-Item -Recurse -Force $ApplioDir -ErrorAction SilentlyContinue }
                Move-Item -Path $inner.FullName -Destination $ApplioDir
            }
            Remove-Item -Force $zipPath -ErrorAction SilentlyContinue
            Remove-Item -Recurse -Force $extractDir -ErrorAction SilentlyContinue
        } catch {
            Write-Host "  [ERROR] Could not download Applio: $($_.Exception.Message)" -ForegroundColor Red
        }
    }
    if (-not (Test-Path (Join-Path $ApplioDir 'core.py'))) {
        Write-Host '[ERROR] Applio installation failed (missing worker\applio\core.py).' -ForegroundColor Red
        Read-Host 'Press Enter to close'
        exit 1
    }
    Write-Host '  Installed worker\applio successfully.' -ForegroundColor Green
}

# [2/4] Install RVC Python dependencies into worker\.venv
Write-Host '[2/4] Installing RVC Python packages (faiss-cpu, librosa, transformers, etc.)...' -ForegroundColor Yellow

# Clean up any leftover locked temp dirs (~orch, ~ympy, etc.) from previous interrupted pip runs
$sitePackages = Join-Path $WorkerDir '.venv\Lib\site-packages'
if (Test-Path $sitePackages) {
    Get-ChildItem -Path $sitePackages -Directory -Filter '~*' -ErrorAction SilentlyContinue | ForEach-Object {
        Remove-Item -Recurse -Force $_.FullName -ErrorAction SilentlyContinue
    }
}

$gpuName = ''
try {
    $smi = & nvidia-smi --query-gpu=name --format=csv,noheader 2>$null
    if ($LASTEXITCODE -eq 0 -and $smi) {
        $gpuName = ($smi | Select-Object -First 1).ToString().Trim()
    }
} catch {}
$isLegacyPascal = ($gpuName -match 'GTX\s*10|P100|P40|P4\b|Titan\s*X')
$isBlackwell = ($gpuName -match 'RTX\s*50')

# Pin existing CUDA PyTorch/torchaudio via constraints so torchvision/audio-separator NEVER overwrite CUDA torch with CPU PyPI torch!
$torchPinFile = Join-Path $LocalTmpDir 'torch-constraints.txt'
$pinLines = New-Object System.Collections.Generic.List[string]
$extraIndexUrl = ''
$curTorch = ''
try {
    $rawTorch = (& $VenvPython -c "import importlib.metadata as m; print(m.version('torch'))" 2>$null | Select-Object -First 1)
    $curAudio = (& $VenvPython -c "import importlib.metadata as m; print(m.version('torchaudio'))" 2>$null | Select-Object -First 1)
    if ($rawTorch) {
        $curTorch = $rawTorch.ToString().Trim()
        if ($curTorch) {
            $pinLines.Add("torch==$curTorch")
            if ($curTorch -like '2.8.0+cu128*') {
                $pinLines.Add('torchvision==0.23.0+cu128')
                $extraIndexUrl = 'https://download.pytorch.org/whl/cu128'
            } elseif ($curTorch -like '2.8.0+cu126*') {
                $pinLines.Add('torchvision==0.23.0+cu126')
                $extraIndexUrl = 'https://download.pytorch.org/whl/cu126'
            } elseif ($curTorch -like '2.5.1+cu124*') {
                $pinLines.Add('torchvision==0.20.1+cu124')
                $extraIndexUrl = 'https://download.pytorch.org/whl/cu124'
            } elseif ($curTorch -like '*+cu128*') {
                $extraIndexUrl = 'https://download.pytorch.org/whl/cu128'
            } elseif ($curTorch -like '*+cu126*') {
                $extraIndexUrl = 'https://download.pytorch.org/whl/cu126'
            } elseif ($curTorch -like '*+cu124*') {
                $extraIndexUrl = 'https://download.pytorch.org/whl/cu124'
            }
        }
    }
    if ($curAudio) {
        $curAudio = $curAudio.ToString().Trim()
        if ($curAudio) { $pinLines.Add("torchaudio==$curAudio") }
    }
} catch {}

if (-not $extraIndexUrl -and $gpuName) {
    if ($isBlackwell) {
        $extraIndexUrl = 'https://download.pytorch.org/whl/cu128'
    } elseif ($isLegacyPascal) {
        $extraIndexUrl = 'https://download.pytorch.org/whl/cu124'
    } else {
        $extraIndexUrl = 'https://download.pytorch.org/whl/cu126'
    }
}

$transformersSpec = 'transformers'
if ($isLegacyPascal -or ($curTorch -like '2.5.*') -or ($curTorch -like '2.4.*')) {
    $transformersSpec = 'transformers>=4.48.0,<5.0.0'
}

$rvcPackages = @(
    'click',
    'soxr',
    'stftpitchshift',
    'psutil',
    'faiss-cpu',
    'librosa',
    $transformersSpec,
    'einops',
    'onnxruntime',
    'praat-parselmouth',
    'pyworld',
    'torchcrepe',
    'torchfcpe',
    'local-attention',
    'tensorboard',
    'audio-separator',
    'av'
)

$pipArgs = New-Object System.Collections.Generic.List[string]
$pipArgs.Add('-m')
$pipArgs.Add('pip')
$pipArgs.Add('install')
$pipArgs.Add('--no-cache-dir')
if ($extraIndexUrl) {
    $pipArgs.Add('--extra-index-url')
    $pipArgs.Add($extraIndexUrl)
}
if ($pinLines.Count -gt 0) {
    [System.IO.File]::WriteAllLines($torchPinFile, $pinLines, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "  Pinning existing PyTorch ($($pinLines -join ', ')) so CUDA is preserved..." -ForegroundColor Cyan
    $pipArgs.Add('-c')
    $pipArgs.Add($torchPinFile)
}
foreach ($pkg in $rvcPackages) { $pipArgs.Add($pkg) }

& $VenvPython @pipArgs
if ($LASTEXITCODE -ne 0 -and $pinLines.Count -gt 0) {
    Write-Host '  [WARN] Constrained install returned a conflict; retrying without pin and self-healing CUDA torch after...' -ForegroundColor DarkYellow
    & $VenvPython -m pip install --no-cache-dir @rvcPackages
}
if ($LASTEXITCODE -ne 0) {
    Write-Host '  [WARN] Some optional packages returned warnings; verifying core RVC imports...' -ForegroundColor DarkYellow
}

# Safety net: verify CUDA PyTorch is still intact after installing RVC packages
if ($gpuName) {
    & $VenvPython -c "import sys, torch; sys.exit(0 if torch.cuda.is_available() else 1)" 2>$null
    if ($LASTEXITCODE -ne 0) {
        Write-Host "  [FIX] Restoring CUDA PyTorch for $gpuName (--no-cache-dir)..." -ForegroundColor Cyan
        if ($isBlackwell) {
            & $VenvPython -m pip install --no-cache-dir --force-reinstall torch==2.8.0 torchaudio==2.8.0 torchvision==0.23.0 --index-url https://download.pytorch.org/whl/cu128
        } elseif ($isLegacyPascal) {
            & $VenvPython -m pip install --no-cache-dir --force-reinstall torch==2.5.1 torchaudio==2.5.1 torchvision==0.20.1 --index-url https://download.pytorch.org/whl/cu124
        } else {
            & $VenvPython -m pip install --no-cache-dir --force-reinstall torch==2.8.0 torchaudio==2.8.0 torchvision==0.23.0 --index-url https://download.pytorch.org/whl/cu126
            & $VenvPython -c "import sys, torch; sys.exit(0 if torch.cuda.is_available() else 1)" 2>$null
            if ($LASTEXITCODE -ne 0) {
                & $VenvPython -m pip install --no-cache-dir --force-reinstall torch==2.5.1 torchaudio==2.5.1 torchvision==0.20.1 --index-url https://download.pytorch.org/whl/cu124
            }
        }
    } else {
        Write-Host "  CUDA PyTorch preserved cleanly on $gpuName." -ForegroundColor Green
    }
}

& $VenvPython -c "import faiss, librosa, transformers, scipy; print('CORE_RVC_IMPORTS_OK')"
if ($LASTEXITCODE -ne 0) {
    Write-Host '[ERROR] Core RVC packages (faiss/librosa/transformers) are still missing.' -ForegroundColor Red
    Read-Host 'Press Enter to close'
    exit 1
}
Write-Host '  Core RVC Python packages ready.' -ForegroundColor Green

# [3/4] Download Applio base models (rmvpe.pt, contentvec, pretraineds)
Write-Host '[3/4] Checking Applio base models (rmvpe.pt, contentvec, pretraineds)...' -ForegroundColor Yellow
Push-Location $ApplioDir
try {
    if (Test-Path (Join-Path $ApplioDir 'backend\infer\infer.py')) {
        & $VenvPython core.py prerequisites --pretraineds-hifigan --models --no-exe
    } else {
        & $VenvPython core.py prerequisites --models True --exe False
    }
} catch {
    Write-Host "  [WARN] Prerequisites step returned warning: $($_.Exception.Message)" -ForegroundColor DarkYellow
} finally {
    Pop-Location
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

# [4/4] Start Studio worker back up so RVC becomes active & voice models auto-pull from Google Drive
Write-Host '[4/4] Starting BandBox AI Worker & pulling voice models from Google Drive...' -ForegroundColor Yellow
try {
    $null = Invoke-WebRequest -Uri 'http://127.0.0.1:8788/api/start' -Method Post -UseBasicParsing -TimeoutSec 10
    Write-Host '  BandBox AI Studio started! Voice models from Google Drive will sync automatically.' -ForegroundColor Green
} catch {
    try {
        $null = Invoke-WebRequest -Uri 'http://127.0.0.1:8788/api/restart' -Method Post -UseBasicParsing -TimeoutSec 10
        Write-Host '  BandBox AI Studio restarted! Voice models from Google Drive will sync automatically.' -ForegroundColor Green
    } catch {
        Write-Host '  Done! Open BandBox AI Studio.exe to start using RVC voice cloning.' -ForegroundColor Green
    }
}

Write-Host ''
Write-Host 'RVC v2 installation finished! You can close this window.' -ForegroundColor Green
Start-Sleep -Seconds 3
