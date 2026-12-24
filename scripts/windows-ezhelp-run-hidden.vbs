' Start the "DYKIM Portal ezHelp" scheduled task without a console window (registered by windows-ezhelp-no-prompt.ps1).
' If the task is missing, open ezHelpManager directly (Windows then asks as usual).
Option Explicit
Dim shell, files, exe, i
Set shell = CreateObject("WScript.Shell")
If shell.Run("schtasks.exe /Run /TN ""DYKIM Portal ezHelp""", 0, True) <> 0 Then
  Set files = CreateObject("Scripting.FileSystemObject")
  exe = shell.ExpandEnvironmentStrings("%ProgramFiles(x86)%") & "\ezhelp\viewer\ezHelpManager.exe"
  If Not files.FileExists(exe) Then exe = shell.ExpandEnvironmentStrings("%ProgramFiles%") & "\ezhelp\viewer\ezHelpManager.exe"
  If files.FileExists(exe) Then shell.Run """" & exe & """", 1, False
Else
  ' A window started by Task Scheduler can open behind the browser: try to bring it to the front.
  For i = 1 To 10
    WScript.Sleep 500
    If shell.AppActivate("ezHelpManager") Then Exit For
  Next
End If
