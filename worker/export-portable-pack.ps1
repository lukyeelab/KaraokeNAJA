param(
    [switch]$IncludeAiModels
)

$ErrorActionPreference = 'Stop'
$WorkerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$RootDir = Split-Path -Parent $WorkerDir
$PackRoot = Join-Path $RootDir 'portable-helper-pack'
$TargetDir = Join-Path $PackRoot 'BandBox-AI-Helper-PC'
$TargetWorker = Join-Path $TargetDir 'worker'
$LauncherExe = Join-Path $RootDir 'BandBox AI Studio.exe'
$BuildLauncher = Join-Path $WorkerDir 'build-launcher.ps1'

if (-not (Test-Path $LauncherExe)) {
    & $BuildLauncher
}

# Rebuild clean copy-ready directory (tolerates locked Edge profile if user has Studio open from pack)
if (Test-Path $TargetDir) {
    Remove-Item -Recurse -Force $TargetDir -ErrorAction SilentlyContinue
}
$null = New-Item -ItemType Directory -Force -Path $TargetWorker

# 1. Copy portable root launcher executable (embedded icon, zero hardcoded paths)
Copy-Item -Path $LauncherExe -Destination (Join-Path $TargetDir 'BandBox AI Studio.exe') -Force

# 2. Copy lean worker Python source files (no tests, no __pycache__)
Get-ChildItem -Path $WorkerDir -Filter '*.py' -File | ForEach-Object {
    Copy-Item -Path $_.FullName -Destination (Join-Path $TargetWorker $_.Name) -Force
}

# 3. Copy worker UI, scripts, and config templates
$workerFiles = @(
    'studio_ui.html',
    'requirements.txt',
    'launch-studio.ps1',
    'setup-pc.ps1',
    'setup-rvc.ps1',
    'update-studio.ps1',
    'run-studio.vbs',
    'build-launcher.ps1',
    'create-shortcut.ps1',
    'install-autostart.ps1',
    'uninstall-autostart.ps1',
    'README.md'
)
foreach ($f in $workerFiles) {
    $src = Join-Path $WorkerDir $f
    if (Test-Path $src) {
        Copy-Item -Path $src -Destination (Join-Path $TargetWorker $f) -Force
    }
}

# 4. Copy icons, launcher C# source, and cloudflared.exe binary
foreach ($sub in @('assets', 'launcher')) {
    $srcSub = Join-Path $WorkerDir $sub
    if (Test-Path $srcSub) {
        Copy-Item -Path $srcSub -Destination (Join-Path $TargetWorker $sub) -Recurse -Force
    }
}
$cfSrc = Join-Path $WorkerDir 'bin\cloudflared.exe'
if (Test-Path $cfSrc) {
    $cfDstDir = Join-Path $TargetWorker 'bin'
    $null = New-Item -ItemType Directory -Force -Path $cfDstDir
    Copy-Item -Path $cfSrc -Destination (Join-Path $cfDstDir 'cloudflared.exe') -Force
}

# 5. Optional: bundle pre-downloaded AI models (~3.3 GB) if -IncludeAiModels is passed
if ($IncludeAiModels) {
    foreach ($cacheSub in @('torch', 'huggingface')) {
        $srcCache = Join-Path $WorkerDir (Join-Path '.cache' $cacheSub)
        if (Test-Path $srcCache) {
            $dstCacheParent = Join-Path $TargetWorker '.cache'
            $null = New-Item -ItemType Directory -Force -Path $dstCacheParent
            Copy-Item -Path $srcCache -Destination (Join-Path $dstCacheParent $cacheSub) -Recurse -Force
        }
    }
}

# 6. Create sanitized Helper worker\.env (keeps shared Supabase/Drive/Auth keys, removes PC #1 specific overrides)
$srcEnv = Join-Path $WorkerDir '.env'
$dstEnv = Join-Path $TargetWorker '.env'
if (Test-Path $srcEnv) {
    $stripKeys = @('WORKER_ID', 'CLOUDFLARE_TUNNEL_TOKEN', 'CLOUDFLARE_PUBLIC_URL', 'WORKER_TEMP_DIR')
    $outLines = New-Object System.Collections.Generic.List[string]
    $hasVramProfile = $false
    $hasWorkerRole = $false

    foreach ($rawLine in (Get-Content -Path $srcEnv -Encoding UTF8)) {
        $trimmed = $rawLine.Trim()
        if ($trimmed -eq '' -or $trimmed.StartsWith('#') -or ($trimmed -notmatch '=')) {
            $outLines.Add($rawLine)
            continue
        }
        $eqIdx = $trimmed.IndexOf('=')
        $key = $trimmed.Substring(0, $eqIdx).Trim()
        if ($stripKeys -contains $key) {
            continue
        }
        if ($key -eq 'VRAM_PROFILE') {
            $outLines.Add('VRAM_PROFILE=auto')
            $hasVramProfile = $true
            continue
        }
        if ($key -eq 'WORKER_ROLE') {
            $outLines.Add('WORKER_ROLE=helper')
            $hasWorkerRole = $true
            continue
        }
        $outLines.Add($rawLine)
    }
    if (-not $hasVramProfile) { $outLines.Add('VRAM_PROFILE=auto') }
    if (-not $hasWorkerRole) { $outLines.Add('WORKER_ROLE=helper') }

    [System.IO.File]::WriteAllLines($dstEnv, $outLines, (New-Object System.Text.UTF8Encoding($false)))
}

# 7. Write baseline installed_version.json (so OTA updater knows which commit this pack was built from)
$gitCmd = Get-Command git -ErrorAction SilentlyContinue
if ($gitCmd) {
    $curSha = (& $gitCmd.Source -C $RootDir rev-parse --short HEAD 2>$null)
    $curFull = (& $gitCmd.Source -C $RootDir rev-parse HEAD 2>$null)
    if ($LASTEXITCODE -eq 0 -and $curSha) {
        $packCacheDir = Join-Path $TargetWorker '.cache'
        $null = New-Item -ItemType Directory -Force -Path $packCacheDir
        $verPayload = [ordered]@{
            sha       = $curSha.Trim()
            fullSha   = if ($curFull) { $curFull.Trim() } else { '' }
            repo      = 'lukyeelab/KaraokeNAJA'
            branch    = 'main'
            updatedAt = [DateTime]::UtcNow.ToString('o')
        }
        [System.IO.File]::WriteAllText(
            (Join-Path $packCacheDir 'installed_version.json'),
            ($verPayload | ConvertTo-Json -Depth 3),
            (New-Object System.Text.UTF8Encoding($false))
        )
    }
}

# 8. Write concise guides (UTF-8)
$howToRun = @(
    'BandBox AI Studio - Portable Helper PC Pack (PC #2, #3, #4, #5...)',
    '==================================================================',
    '',
    '1. Copy this entire "BandBox-AI-Helper-PC" folder to ANY drive/folder on the new PC.',
    '2. Double-click "BandBox AI Studio.exe" — ZERO manual installation needed!',
    '   - Auto-checks & auto-installs anything missing on this PC:',
    '     Python 3.12 -> .venv -> GPU-matched PyTorch (CUDA/CPU) -> Demucs/Whisper -> FFmpeg -> cloudflared.',
    '   - Auto-detects GPU/VRAM/RAM/CPU, tunes 6GB/12GB profile, generates unique PC ID,',
    '     and joins as Helper PC (Quick Tunnel) to process songs in parallel with PC #1!'
)
[System.IO.File]::WriteAllLines(
    (Join-Path $TargetDir 'README-HOW-TO-RUN.txt'),
    $howToRun,
    (New-Object System.Text.UTF8Encoding($false))
)

$doNotCopy = @(
    'BandBox Folder Guide: What to Copy vs. What Stays on PC #1 Only',
    '===============================================================',
    '',
    '[COPY THIS FOLDER TO PC #2, #3, #4, #5...]',
    '  portable-helper-pack\BandBox-AI-Helper-PC\',
    '    - BandBox AI Studio.exe         (Portable launcher with embedded icon)',
    '    - worker\*.py + studio_ui.html  (AI Worker & Studio Control Center)',
    '    - worker\launch-studio.ps1      (Silent launcher + .venv self-heal)',
    '    - worker\setup-pc.ps1           (1-click first-time PC setup)',
    '    - worker\bin\cloudflared.exe    (Cloudflare HTTPS Tunnel binary)',
    '    - worker\.env                   (Sanitized for Helper PCs: VRAM_PROFILE=auto, WORKER_ROLE=helper)',
    '',
    '[DO NOT COPY THESE FOLDERS FROM THE MAIN REPO]',
    '  - web\                            (Next.js website - deployed on Vercel, not needed on helper PCs)',
    '  - .git\                           (Git history)',
    '  - gas\ & supabase\                (Cloud deployment scripts)',
    '  - worker\.venv\                   (Python env bound to PC #1 username/GPU; PC #2 creates its own)',
    '  - worker\applio\        (~7.3 GB) (RVC voice cloning engine - runs on Primary PC #1 only)',
    '  - worker\.cache\stems\  (~2.3 GB) (Local stem audio cache from PC #1)',
    '  - worker\.cache\voices\ (~369 MB) (Trained RVC voice models - Primary PC #1 only)',
    '  - worker\tmp_jobs\ & worker\logs\ (Temporary working files and logs)',
    '',
    '[OPTIONAL: SKIP MODEL DOWNLOADS ON PC #2]',
    '  To also include pre-downloaded Demucs/Whisper AI weights (~3.3 GB), run:',
    '    .\worker\export-portable-pack.ps1 -IncludeAiModels'
)
[System.IO.File]::WriteAllLines(
    (Join-Path $PackRoot 'DO-NOT-COPY-LIST.txt'),
    $doNotCopy,
    (New-Object System.Text.UTF8Encoding($false))
)

$allFiles = Get-ChildItem -Path $TargetDir -Recurse -File
$totalMb = (($allFiles | Measure-Object Length -Sum).Sum) / 1MB
Write-Output ("EXPORTED_PORTABLE_PACK: {0} ({1} files, {2:N1} MB)" -f $TargetDir, $allFiles.Count, $totalMb)
