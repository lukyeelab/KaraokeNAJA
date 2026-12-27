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
$rvcPackages = @(
    'faiss-cpu',
    'librosa',
    'transformers',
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
& $VenvPython -m pip install --no-cache-dir @rvcPackages
if ($LASTEXITCODE -ne 0) {
    Write-Host '  [WARN] Some optional packages returned warnings; verifying core RVC imports...' -ForegroundColor DarkYellow
}

# Protect CUDA PyTorch: some RVC packages (torchcrepe/audio-separator) can pull CPU-only torch from PyPI!
$gpuName = ''
try {
    $smi = & nvidia-smi --query-gpu=name --format=csv,noheader 2>$null
    if ($LASTEXITCODE -eq 0 -and $smi) {
        $gpuName = ($smi | Select-Object -First 1).ToString().Trim()
    }
} catch {}
if ($gpuName) {
    $cudaOk = & $VenvPython -c "import torch; print(int(torch.cuda.is_available()))" 2>$null
    if ($LASTEXITCODE -ne 0 -or (($cudaOk | Select-Object -First 1).ToString().Trim() -ne '1')) {
        Write-Host "  [FIX] Restoring CUDA PyTorch for $gpuName (--no-cache-dir)..." -ForegroundColor Cyan
        if ($gpuName -match 'RTX\s*50') {
            & $VenvPython -m pip install --no-cache-dir --force-reinstall torch torchaudio --index-url https://download.pytorch.org/whl/cu128
        } else {
            & $VenvPython -m pip install --no-cache-dir --force-reinstall torch==2.5.1 torchaudio==2.5.1 --index-url https://download.pytorch.org/whl/cu124
        }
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
    & $VenvPython core.py prerequisites --models True --exe False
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

# [4/4] Restart Studio worker so RVC becomes active & voice models auto-pull from Google Drive
Write-Host '[4/4] Restarting BandBox AI Worker & pulling voice models from Google Drive...' -ForegroundColor Yellow
try {
    $null = Invoke-WebRequest -Uri 'http://127.0.0.1:8788/api/restart' -Method Post -UseBasicParsing -TimeoutSec 10
    Write-Host '  BandBox AI Studio restarted! Voice models from Google Drive will sync automatically.' -ForegroundColor Green
} catch {
    Write-Host '  Done! Open BandBox AI Studio.exe to start using RVC voice cloning.' -ForegroundColor Green
}

Write-Host ''
Write-Host 'RVC v2 installation finished! You can close this window.' -ForegroundColor Green
Start-Sleep -Seconds 3
