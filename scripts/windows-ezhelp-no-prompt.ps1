# Open ezHelpManager from the portal without the Windows administrator (UAC) prompt.
# Registers one scheduled task that runs only ezHelpManager with the highest privileges of the current user,
# and points the portal-ezhelp: address at it. The Windows UAC setting itself is not changed.
# The script asks for administrator rights once (needed to register the task).
# Undo: powershell -ExecutionPolicy Bypass -File scripts\windows-ezhelp-no-prompt.ps1 -Remove
param([switch]$Remove, [string]$ForUser)
$ErrorActionPreference = 'Stop'
$taskName = 'DYKIM Portal ezHelp'
$me = [Security.Principal.WindowsIdentity]::GetCurrent()
$elevated = ([Security.Principal.WindowsPrincipal]$me).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $elevated) {
    $list = "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -ForUser `"$($me.Name)`""
    if ($Remove) { $list += ' -Remove' }
    Start-Process -FilePath 'powershell.exe' -ArgumentList $list -Verb RunAs
    exit 0
}
try {
    # The address is stored per user, so the approval must come from the same Windows account.
    if ($ForUser -and $ForUser -ne $me.Name) { throw "Approved with another account ($($me.Name)). Run it as $ForUser." }
    $protocol = Join-Path $PSScriptRoot 'windows-ezhelp-protocol.ps1'
    if ($Remove) {
        Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue | Unregister-ScheduledTask -Confirm:$false
        & $protocol
        Write-Output 'OK: task removed. Windows will ask again when ezHelp opens.'
    } else {
        $ezhelp = @("${env:ProgramFiles(x86)}\ezhelp\viewer\ezHelpManager.exe", "$env:ProgramFiles\ezhelp\viewer\ezHelpManager.exe") |
            Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
        if (-not $ezhelp) { throw 'ezHelpManager.exe was not found on this PC.' }
        $action = New-ScheduledTaskAction -Execute $ezhelp -WorkingDirectory (Split-Path $ezhelp)
        $principal = New-ScheduledTaskPrincipal -UserId $me.Name -LogonType Interactive -RunLevel Highest
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances Parallel -Priority 4 -ExecutionTimeLimit ([TimeSpan]::Zero)
        Register-ScheduledTask -TaskName $taskName -Action $action -Principal $principal -Settings $settings -Force | Out-Null
        & $protocol
        $runner = Join-Path $PSScriptRoot 'windows-ezhelp-run-hidden.vbs'
        $command = "`"$env:SystemRoot\System32\wscript.exe`" //B //Nologo `"$runner`""
        Set-Item -LiteralPath 'HKCU:\Software\Classes\portal-ezhelp\shell\open\command' -Value $command
        Write-Output 'OK: ezHelp opens from the portal without the Windows prompt.'
    }
} catch { Write-Output ('FAILED: ' + $_.Exception.Message) }
Read-Host 'Press Enter to close'
