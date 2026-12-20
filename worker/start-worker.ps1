param(
    [switch]$QuickTunnel
)

$ErrorActionPreference = 'Continue'
$WorkerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $WorkerDir

# Refresh PATH from Machine + User registry and prepend worker\.venv\Scripts so yt-dlp, ffmpeg, and cloudflared always resolve
$VenvScripts = Join-Path $WorkerDir '.venv\Scripts'
$machinePath = [System.Environment]::GetEnvironmentVariable('Path', 'Machine')
$userPath = [System.Environment]::GetEnvironmentVariable('Path', 'User')
$env:Path = "$VenvScripts;$machinePath;$userPath"

# Keep all AI model weights & temp files on Drive D:
$CacheDir = Join-Path $WorkerDir '.cache'
$LogsDir = Join-Path $WorkerDir 'logs'
$null = New-Item -ItemType Directory -Force -Path $CacheDir, (Join-Path $CacheDir 'torch'), (Join-Path $CacheDir 'huggingface'), (Join-Path $CacheDir 'tmp'), $LogsDir

$env:TORCH_HOME = Join-Path $CacheDir 'torch'
$env:HF_HOME = Join-Path $CacheDir 'huggingface'
$env:XDG_CACHE_HOME = $CacheDir
$env:TMP = Join-Path $CacheDir 'tmp'
$env:TEMP = Join-Path $CacheDir 'tmp'

# Load worker\.env
$EnvFile = Join-Path $WorkerDir '.env'
if (Test-Path $EnvFile) {
    Get-Content $EnvFile | ForEach-Object {
        $line = $_.Trim()
        if ($line -and -not $line.StartsWith('#') -and $line.Contains('=')) {
            $idx = $line.IndexOf('=')
            $key = $line.Substring(0, $idx).Trim()
            $val = $line.Substring($idx + 1).Trim()
            [System.Environment]::SetEnvironmentVariable($key, $val, 'Process')
        }
    }
}

$VenvPython = Join-Path $WorkerDir '.venv\Scripts\python.exe'
if (-not (Test-Path $VenvPython)) {
    Write-Error "Virtualenv not found at $VenvPython"
    exit 1
}

$WorkerLog = Join-Path $LogsDir 'worker.log'
$WorkerErrLog = Join-Path $LogsDir 'worker.err.log'
$TunnelLog = Join-Path $LogsDir 'tunnel.log'
$TunnelErrLog = Join-Path $LogsDir 'tunnel.err.log'

# Guard against duplicate worker instances on port 8787
$alreadyAlive = $false
try {
    $resp = Invoke-WebRequest -Uri 'http://127.0.0.1:8787/health' -UseBasicParsing -TimeoutSec 2
    if ($resp.StatusCode -eq 200) { $alreadyAlive = $true }
} catch {}

if (-not $alreadyAlive) {
    Start-Process -FilePath $VenvPython `
        -ArgumentList '-m', 'uvicorn', 'main:app', '--host', '0.0.0.0', '--port', '8787' `
        -WorkingDirectory $WorkerDir `
        -WindowStyle Hidden `
        -RedirectStandardOutput $WorkerLog `
        -RedirectStandardError $WorkerErrLog
}

# Start Cloudflare Tunnel automatically if CLOUDFLARE_TUNNEL_TOKEN is configured (or -QuickTunnel)
$cloudflared = Get-Command cloudflared -ErrorAction SilentlyContinue
$tunnelToken = $env:CLOUDFLARE_TUNNEL_TOKEN

if ($cloudflared) {
    $runningTunnel = Get-Process -Name 'cloudflared' -ErrorAction SilentlyContinue
    if (-not $runningTunnel) {
        if (-not [string]::IsNullOrWhiteSpace($tunnelToken)) {
            Start-Process -FilePath $cloudflared.Source `
                -ArgumentList 'tunnel', '--no-autoupdate', 'run', '--token', $tunnelToken `
                -WorkingDirectory $WorkerDir `
                -WindowStyle Hidden `
                -RedirectStandardOutput $TunnelLog `
                -RedirectStandardError $TunnelErrLog
        } elseif ($QuickTunnel) {
            Start-Process -FilePath $cloudflared.Source `
                -ArgumentList 'tunnel', '--no-autoupdate', '--url', 'http://localhost:8787' `
                -WorkingDirectory $WorkerDir `
                -WindowStyle Hidden `
                -RedirectStandardOutput $TunnelLog `
                -RedirectStandardError $TunnelErrLog
        }
    }
}
