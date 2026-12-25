Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
workerDir = fso.GetParentFolderName(WScript.ScriptFullName)
scriptPath = fso.BuildPath(workerDir, "launch-studio.ps1")
shell.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File """ & scriptPath & """", 0, False
