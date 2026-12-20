Set fso = CreateObject("Scripting.FileSystemObject")
workerDir = fso.GetParentFolderName(WScript.ScriptFullName)
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & workerDir & "\start-worker.ps1"""
Set shell = CreateObject("WScript.Shell")
shell.Run cmd, 0, False
