$ErrorActionPreference = 'Continue'
$TaskName = 'BandBoxKaraokeWorker'

if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) {
    Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
    Write-Output "Removed Scheduled Task: $TaskName"
} else {
    Write-Output "Scheduled Task $TaskName was not registered."
}

# Stop running BandBox worker python/cloudflared instances
Get-CimInstance Win32_Process | Where-Object {
    $_.ProcessId -ne $PID -and (
        ($_.Name -like 'python*' -and $_.CommandLine -like '*uvicorn*8787*') -or
        ($_.Name -like 'cloudflared*' -and $_.CommandLine -like '*tunnel*')
    )
} | ForEach-Object {
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
    Write-Output "Stopped PID $($_.ProcessId) ($($_.Name))"
}
