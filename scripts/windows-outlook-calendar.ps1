# DYKIM Portal - reads this PC's Outlook calendar once for the notices on the first screen.
# Started by windows-outlook-mailer.ps1 as a separate process, so a slow Outlook never holds up the mail helper.
# Read only: it takes start, end, all-day flag and subject from the default calendar (yesterday to 7 days ahead)
# and writes <DataDir>\mailer\calendar.json. It never reads bodies, attendees or addresses.
param([Parameter(Mandatory = $true)][string]$DataDir)
$ErrorActionPreference = 'Stop'
$Root = Join-Path ([IO.Path]::GetFullPath($DataDir)) 'mailer'
$from = (Get-Date).Date.AddDays(-1)
$to = (Get-Date).Date.AddDays(8)
$outlook = $null
try {
    $outlook = New-Object -ComObject Outlook.Application
    $items = $outlook.GetNamespace('MAPI').GetDefaultFolder(9).Items
    # Sort before IncludeRecurrences: Outlook expands repeating events only in this order.
    $items.Sort('[Start]')
    $items.IncludeRecurrences = $true
    $events = New-Object Collections.ArrayList
    $item = $items.Find("[Start] < '" + $to.ToString('g') + "' AND [End] >= '" + $from.ToString('g') + "'")
    while ($item -and $events.Count -lt 500) {
        [void]$events.Add(@{ start = $item.Start.ToString('yyyy-MM-ddTHH:mm'); end = $item.End.ToString('yyyy-MM-ddTHH:mm'); all_day = [bool]$item.AllDayEvent; title = [string]$item.Subject })
        $item = $items.FindNext()
    }
    $json = @{ at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ'); events = @($events) } | ConvertTo-Json -Depth 4 -Compress
    $path = Join-Path $Root 'calendar.json'
    [IO.File]::WriteAllText($path + '.tmp', $json, (New-Object Text.UTF8Encoding $false))
    Move-Item -LiteralPath ($path + '.tmp') -Destination $path -Force
} finally {
    $item = $null; $items = $null
    if ($outlook) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($outlook) }
    $outlook = $null
    [GC]::Collect(); [GC]::WaitForPendingFinalizers()
}
