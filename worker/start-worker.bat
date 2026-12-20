@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0start-worker.ps1" %*
echo BandBox Karaoke AI Worker started in background on http://127.0.0.1:8787/health
echo Logs: %~dp0logs\worker.log
