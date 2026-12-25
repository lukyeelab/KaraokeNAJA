$ErrorActionPreference = 'Continue'
$WorkerDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$VenvPythonw = Join-Path $WorkerDir '.venv\Scripts\pythonw.exe'
$VenvPython = Join-Path $WorkerDir '.venv\Scripts\python.exe'
$StudioPy = Join-Path $WorkerDir 'studio_app.py'
$ProfileDir = Join-Path $WorkerDir '.cache\studio_app_profile'
$null = New-Item -ItemType Directory -Force -Path $ProfileDir

# Start Supervisor silently if not already listening on port 8788
$alive = $false
try {
    $r = Invoke-WebRequest -Uri 'http://127.0.0.1:8788/api/state' -UseBasicParsing -TimeoutSec 2
    if ($r.StatusCode -eq 200) { $alive = $true }
} catch {}

if (-not $alive) {
    $pyExe = if (Test-Path $VenvPythonw) { $VenvPythonw } else { $VenvPython }
    Start-Process -FilePath $pyExe `
        -ArgumentList "`"$StudioPy`"" `
        -WorkingDirectory $WorkerDir `
        -WindowStyle Hidden

    for ($i = 0; $i -lt 20; $i++) {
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
        "--window-size=960,720",
        "--user-data-dir=`"$ProfileDir`"",
        "--no-first-run",
        "--disable-extensions"
    )
} else {
    Start-Process $url
}
