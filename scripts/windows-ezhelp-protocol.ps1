# Register the portal-ezhelp: address for the current Windows user so the portal's remote support button can
# open ezHelpManager installed on this PC. No administrator rights are needed (HKCU only).
# Remove: powershell -File scripts\windows-ezhelp-protocol.ps1 -Remove
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$key = 'HKCU:\Software\Classes\portal-ezhelp'
if ($Remove) {
    if (Test-Path -LiteralPath $key) { Remove-Item -LiteralPath $key -Recurse -Force }
    Write-Output 'portal-ezhelp: address removed.'
    exit 0
}
$ezhelp = @("${env:ProgramFiles(x86)}\ezhelp\viewer\ezHelpManager.exe", "$env:ProgramFiles\ezhelp\viewer\ezHelpManager.exe") |
    Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
if (-not $ezhelp) { throw 'ezHelpManager.exe was not found on this PC.' }
New-Item -Path $key -Force | Out-Null
Set-Item -LiteralPath $key -Value 'URL:DYKIM Portal ezHelp'
New-ItemProperty -LiteralPath $key -Name 'URL Protocol' -Value '' -PropertyType String -Force | Out-Null
New-Item -Path "$key\DefaultIcon" -Force | Out-Null
Set-Item -LiteralPath "$key\DefaultIcon" -Value "`"$ezhelp`",0"
New-Item -Path "$key\shell\open\command" -Force | Out-Null
# The address text is not passed to the program (no %1).
Set-Item -LiteralPath "$key\shell\open\command" -Value "`"$ezhelp`""
Write-Output ('portal-ezhelp: address registered -> ' + $ezhelp)
