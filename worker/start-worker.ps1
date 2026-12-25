$ErrorActionPreference = 'Continue'
$WorkerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $WorkerDir

# Ensure supervisor (BandBox AI Studio on port 8788) is running silently in background at Windows logon.
# Supervisor manages BOTH the GTX 1060 GPU Worker (8787) AND the automatic Cloudflare HTTPS Tunnel + Supabase presence!
$alive = $false
try {
    $resp = Invoke-WebRequest -Uri 'http://127.0.0.1:8788/api/state' -UseBasicParsing -TimeoutSec 2
    if ($resp.StatusCode -eq 200) { $alive = $true }
} catch {}

if (-not $alive) {
    $VenvPythonw = Join-Path $WorkerDir '.venv\Scripts\pythonw.exe'
    $VenvPython = Join-Path $WorkerDir '.venv\Scripts\python.exe'
    $StudioPy = Join-Path $WorkerDir 'studio_app.py'
    $pyExe = if (Test-Path $VenvPythonw) { $VenvPythonw } else { $VenvPython }
    if (-not (Test-Path $pyExe)) {
        Write-Error "Virtualenv not found at $pyExe"
        exit 1
    }
    Start-Process -FilePath $pyExe `
        -ArgumentList "`"$StudioPy`"" `
        -WorkingDirectory $WorkerDir `
        -WindowStyle Hidden
}
