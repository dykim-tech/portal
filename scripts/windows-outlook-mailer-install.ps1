# Register the DYKIM Portal Outlook mail helper as a scheduled task that starts when the current user signs in
# and runs in that user's desktop session (Outlook automation needs the signed-in session).
# No administrator rights are needed. Remove: powershell -File scripts\windows-outlook-mailer-install.ps1 -Remove
param([switch]$Remove, [string]$DataDir = (Join-Path $PSScriptRoot '..\data'))
$ErrorActionPreference = 'Stop'
$taskName = 'DYKIM Portal Outlook Mailer'
if ($Remove) {
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
    Write-Output "$taskName removed."
    exit 0
}
$script = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot 'windows-outlook-mailer-hidden.vbs'))
$data = [IO.Path]::GetFullPath($DataDir)
if (-not (Test-Path -LiteralPath $script)) { throw "Helper script not found: $script" }
$user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing -and $existing.State -eq 'Running') { Stop-ScheduledTask -TaskName $taskName -ErrorAction Stop }
$action = New-ScheduledTaskAction -Execute (Join-Path $env:WINDIR 'System32\wscript.exe') -Argument ('//B //Nologo "' + $script + '" "' + $data + '"')
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description 'Sends DYKIM Portal draft and license reminder mails through Outlook without opening a console window.' -Force | Out-Null
Start-ScheduledTask -TaskName $taskName
Write-Output "$taskName registered for $user and started (data folder: $data)."
