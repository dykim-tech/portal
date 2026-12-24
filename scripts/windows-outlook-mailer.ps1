# DYKIM Portal - Outlook mail helper (draft and license reminder mails).
# The portal server runs in the background (no desktop session) and cannot drive Outlook itself.
# This helper runs in the signed-in user's session (scheduled task at logon, see windows-outlook-mailer-install.ps1):
#   1) <DataDir>\mailer\outbox\mail-<id>\job.json  -> send with this PC's Outlook,
#      then write result.json next to it. The portal reads the result and removes the folder.
#   2) <DataDir>\mailer\heartbeat.json every loop, so the portal can show whether the helper is running.
#   3) every 5 minutes while Outlook is open (30 when it is closed) it starts windows-outlook-calendar.ps1 as a
#      separate process, which writes <DataDir>\mailer\calendar.json for the notices on the first screen.
# Run once for a test: powershell -ExecutionPolicy Bypass -File scripts\windows-outlook-mailer.ps1 -Once
param(
    [string]$DataDir = (Join-Path $PSScriptRoot '..\data'),
    [int]$IntervalSeconds = 20,
    [switch]$Once,
    [switch]$WatchParent
)
$ErrorActionPreference = 'Stop'
$DataDir = [IO.Path]::GetFullPath($DataDir)
$Root = Join-Path $DataDir 'mailer'
$Outbox = Join-Path $Root 'outbox'
$Utf8 = New-Object Text.UTF8Encoding $false
foreach ($dir in $Root, $Outbox) { if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null } }
$LogPath = Join-Path $Root 'helper.log'

function Write-Log([string]$message) {
    try {
        if ((Test-Path -LiteralPath $LogPath) -and (Get-Item -LiteralPath $LogPath).Length -gt 1MB) { Move-Item -LiteralPath $LogPath -Destination ($LogPath + '.old') -Force }
        [IO.File]::AppendAllText($LogPath, ('[' + (Get-Date).ToString('s') + '] ' + $message + "`r`n"), $Utf8)
    } catch {}
}
$launcherPid = 0
$launcherStart = $null
if ($WatchParent) {
    $self = Get-CimInstance Win32_Process -Filter "ProcessId = $PID"
    $launcherPid = [int]$self.ParentProcessId
    $launcher = Get-Process -Id $launcherPid -ErrorAction Stop
    if ($launcher.ProcessName -ne 'wscript') { throw 'Unexpected Outlook helper launcher.' }
    $launcherStart = $launcher.StartTime
}
function Test-Launcher {
    if (-not $WatchParent) { return $true }
    $running = Get-Process -Id $launcherPid -ErrorAction SilentlyContinue
    return [bool]($running -and $running.StartTime -eq $launcherStart)
}
function Write-JsonFile([string]$path, $value) {
    $temp = $path + '.tmp'
    [IO.File]::WriteAllText($temp, ($value | ConvertTo-Json -Depth 6 -Compress), $Utf8)
    Move-Item -LiteralPath $temp -Destination $path -Force
}
function Read-JsonFile([string]$path) { return ([IO.File]::ReadAllText($path, [Text.Encoding]::UTF8) | ConvertFrom-Json) }
function Iso([datetime]$value) { return $value.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') }

# In this process Outlook is touched ONLY while a mail is being sent, and the helper never reads address information
# (Namespace.CurrentUser, AddressEntry, Recipient details, ResolveAll). Reading those is what makes Outlook show
# "a program is trying to access e-mail address information" (object model guard). The COM object is released
# after each send, so a closed or restarted Outlook never leaves a stale connection (0x800706BA) behind.
$script:Outlook = $null
function Get-Outlook {
    if (-not $script:Outlook) { $script:Outlook = New-Object -ComObject Outlook.Application }
    return $script:Outlook
}
function Close-Outlook {
    if ($script:Outlook) { try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($script:Outlook) } catch {} }
    $script:Outlook = $null
    [GC]::Collect(); [GC]::WaitForPendingFinalizers()
}
function Send-Job([string]$dir) {
    $jobPath = Join-Path $dir 'job.json'
    $sending = Join-Path $dir 'job.sending'
    try { Move-Item -LiteralPath $jobPath -Destination $sending -ErrorAction Stop } catch { return }   # canceled or taken
    $result = @{ ok = $false; error = '' }
    $job = $null
    try { $job = Read-JsonFile $sending } catch { $result.error = 'Could not read the mail request: ' + $_.Exception.Message }
    # Up to 3 attempts: if Outlook was closed or restarted, attach to it again and retry.
    for ($attempt = 1; $job -and $attempt -le 3; $attempt++) {
        $mail = $null
        try {
            $ol = Get-Outlook
            $mail = $ol.CreateItem(0)
            # Plain SMTP addresses; Outlook resolves them when sending (no address-book lookups here).
            $mail.To = ((@($job.to) | Where-Object { $_ } | ForEach-Object { [string]$_.email }) -join '; ')
            $mail.CC = ((@($job.cc) | Where-Object { $_ } | ForEach-Object { [string]$_.email }) -join '; ')
            $mail.Subject = [string]$job.subject
            $mail.HTMLBody = [string]$job.html
            $mail.ReadReceiptRequested = [bool]$job.read_receipt
            foreach ($a in @($job.attachments)) {
                if (-not $a) { continue }
                $path = [IO.Path]::GetFullPath((Join-Path $dir ([string]$a)))
                if (-not $path.StartsWith($dir, [StringComparison]::OrdinalIgnoreCase)) { throw "Attachment outside job folder: $a" }
                $null = $mail.Attachments.Add($path)
            }
            $mail.Send()
            $result = @{ ok = $true; sent_at = (Iso (Get-Date)); account = '' }
            Write-Log ('sent ' + (Split-Path $dir -Leaf) + ' ' + $job.subject + ' (attempt ' + $attempt + ')')
            break
        } catch {
            $result = @{ ok = $false; error = ('Outlook send failed: ' + $_.Exception.Message) }
            Write-Log ("send attempt " + $attempt + " failed " + $dir + ': ' + $_.Exception.Message)
            if ($mail) { try { $mail.Delete() } catch {} ; $mail = $null }
            Close-Outlook
            if ($attempt -lt 3) { Start-Sleep -Seconds (10 * $attempt) }
        }
    }
    if ($mail) { try { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($mail) } catch {} ; $mail = $null }
    Close-Outlook
    Write-JsonFile (Join-Path $dir 'result.json') $result
}

function Invoke-Outbox {
    foreach ($d in (Get-ChildItem -LiteralPath $Outbox -Directory -ErrorAction SilentlyContinue)) {
        if ($d.Name -notmatch '^(mail|license)-\d+$') { continue }
        $dir = $d.FullName
        if (Test-Path -LiteralPath (Join-Path $dir 'result.json')) { continue }
        if (Test-Path -LiteralPath (Join-Path $dir 'job.json')) { Send-Job $dir; continue }
        # A job taken but never finished (helper stopped while sending): report it so the portal does not wait forever.
        $taken = Join-Path $dir 'job.sending'
        if ((Test-Path -LiteralPath $taken) -and ((Get-Date) - (Get-Item -LiteralPath $taken).LastWriteTime).TotalMinutes -gt 10) {
            Write-JsonFile (Join-Path $dir 'result.json') @{ ok = $false; error = 'The helper stopped while sending. Check Outlook Sent Items before sending again.' }
        }
    }
}

$script:Calendar = $null
$script:CalendarStart = [datetime]::MinValue
function Update-Calendar {
    if ($script:Calendar) {
        if (-not $script:Calendar.HasExited) {
            # Only the reader process that this helper started is stopped, never Outlook itself.
            if (((Get-Date) - $script:CalendarStart).TotalMinutes -gt 3) { $script:Calendar.Kill(); Write-Log 'calendar read stopped after 3 minutes' }
            return
        }
        if ($script:Calendar.ExitCode -ne 0) { Write-Log ('calendar read failed, exit code ' + $script:Calendar.ExitCode) }
        $script:Calendar = $null
    }
    $wait = if (Get-Process -Name OUTLOOK -ErrorAction SilentlyContinue) { 5 } else { 30 }
    if (((Get-Date) - $script:CalendarStart).TotalMinutes -lt $wait) { return }
    $script:CalendarStart = Get-Date
    $reader = Join-Path $PSScriptRoot 'windows-outlook-calendar.ps1'
    $script:Calendar = Start-Process -FilePath (Join-Path $PSHOME 'powershell.exe') -ArgumentList ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + $reader + '" -DataDir "' + $DataDir + '"') -WindowStyle Hidden -PassThru
    $null = $script:Calendar.Handle   # keep the handle so that ExitCode can be read later
}

Write-Log ('helper started, data folder ' + $DataDir)
while ($true) {
    if (-not (Test-Launcher)) { Write-Log 'launcher stopped; helper exiting'; break }
    $beat = @{ at = (Iso (Get-Date)); pid = $PID; account = ''; error = '' }
    try {
        Invoke-Outbox
    } catch {
        $beat.error = $_.Exception.Message
        Write-Log ('loop error: ' + $_.Exception.Message)
        Close-Outlook
    }
    try { Write-JsonFile (Join-Path $Root 'heartbeat.json') $beat } catch {}
    if ($Once) { break }
    try { Update-Calendar } catch { Write-Log ('calendar error: ' + $_.Exception.Message) }
    $remaining = $IntervalSeconds
    while ($remaining -gt 0 -and (Test-Launcher)) {
        $sleep = [Math]::Min(2, $remaining)
        Start-Sleep -Seconds $sleep
        $remaining -= $sleep
    }
}
