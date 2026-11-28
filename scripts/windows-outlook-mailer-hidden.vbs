Option Explicit

' Windows Script Host runs without a console. Keep it alive while the Outlook helper runs.
If WScript.Arguments.Count <> 1 Then WScript.Quit 2

Dim shell, files, powershellPath, helperPath, dataDir, command
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
powershellPath = files.BuildPath(shell.ExpandEnvironmentStrings("%SystemRoot%"), "System32\WindowsPowerShell\v1.0\powershell.exe")
helperPath = files.BuildPath(files.GetParentFolderName(WScript.ScriptFullName), "windows-outlook-mailer.ps1")
dataDir = WScript.Arguments(0)
command = Chr(34) & powershellPath & Chr(34) & " -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " & Chr(34) & helperPath & Chr(34) & " -DataDir " & Chr(34) & dataDir & Chr(34) & " -WatchParent"
WScript.Quit shell.Run(command, 0, True)
