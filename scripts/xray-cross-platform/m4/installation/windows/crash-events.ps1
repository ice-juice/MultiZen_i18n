$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$Application = $env:MULTIZEN_CRASH_APPLICATION
[uint32]$OwnedProcessId = $env:MULTIZEN_CRASH_PID
$StartUtc = $env:MULTIZEN_CRASH_START
$EndUtc = $env:MULTIZEN_CRASH_END
if (-not $Application -or -not $StartUtc -or -not $EndUtc) { throw 'Missing bounded query parameters' }
$start = [DateTimeOffset]::Parse($StartUtc).UtcDateTime
$end = [DateTimeOffset]::Parse($EndUtc).UtcDateTime
if ($end -lt $start -or ($end - $start).TotalSeconds -gt 318 -or $OwnedProcessId -le 1) { throw 'Invalid bounded query' }
$wanted = [IO.Path]::GetFullPath($Application)
$wantedName = [IO.Path]::GetFileName($wanted)
$events = @()
try {
    # FilterHashtable with ProviderName enumerates provider metadata first.
    # Use the native bounded XPath directly; hosted images can stall during
    # metadata discovery even though the exact Application query is cheap.
    $startIso = $start.ToString('yyyy-MM-ddTHH:mm:ss.fffffffZ', [Globalization.CultureInfo]::InvariantCulture)
    $endIso = $end.ToString('yyyy-MM-ddTHH:mm:ss.fffffffZ', [Globalization.CultureInfo]::InvariantCulture)
    $query = "*[System[(EventID=1000 or EventID=1001) and (Provider[@Name='Application Error'] or Provider[@Name='Windows Error Reporting']) and TimeCreated[@SystemTime >= '$startIso' and @SystemTime <= '$endIso']]]"
    $events = @(Get-WinEvent -LogName Application -FilterXPath $query -MaxEvents 32 -ErrorAction Stop)
} catch {
    if ($_.FullyQualifiedErrorId -notlike 'NoMatchingEventsFound*') { throw }
}
function PublicValue($value, $pattern) {
    if ($null -ne $value -and [string]$value -cmatch $pattern) { return [string]$value }
    return $null
}
function EventFields($item) {
    $result = @{}
    # Raw XML remains only in memory; never export message text, user IDs or attachments.
    $xml = [xml]$item.ToXml()
    foreach ($entry in $xml.Event.EventData.Data) { $result[[string]$entry.Name] = [string]$entry.'#text' }
    return $result
}
$rows = [Collections.Generic.List[object]]::new()
$reports = @{}
foreach ($item in $events) {
    if ($rows.Count -ge 8) { break }
    if ($item.ProviderName -ne 'Application Error' -or $item.Id -ne 1000) { continue }
    $data = EventFields $item
    if (-not $data.AppPath -or -not $data.ProcessId) { continue }
    try {
        if (-not [string]::Equals([IO.Path]::GetFullPath($data.AppPath), $wanted, [StringComparison]::OrdinalIgnoreCase)) { continue }
        $eventProcess = if ($data.ProcessId -match '^0x[0-9a-fA-F]+$') { [Convert]::ToUInt32($data.ProcessId.Substring(2),16) } else { [uint32]$data.ProcessId }
    } catch { continue }
    if ($eventProcess -ne $OwnedProcessId -or $item.TimeCreated.ToUniversalTime() -lt $start -or $item.TimeCreated.ToUniversalTime() -gt $end) { continue }
    $reportId = PublicValue $data.IntegratorReportId '^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$'
    $rows.Add([ordered]@{provider='Application Error'; eventId=1000; recordId=[long]$item.RecordId; timeCreatedUtc=$item.TimeCreated.ToUniversalTime().ToString('o');
        reportId=$reportId; processId=[long]$eventProcess; appName=$wantedName;
        appVersion=(PublicValue $data.AppVersion '^[0-9.]{1,32}$'); moduleName=(PublicValue $data.ModuleName '^[A-Za-z0-9_. -]{1,128}$');
        moduleVersion=(PublicValue $data.ModuleVersion '^[0-9.]{1,32}$'); exceptionCode=(PublicValue $data.ExceptionCode '^(?:0x)?[0-9a-fA-F]{1,16}$');
        faultOffset=(PublicValue $data.FaultingOffset '^(?:0x)?[0-9a-fA-F]{1,16}$')})
    if ($reportId) { $reports[$reportId] = $true }
}
foreach ($item in $events) {
    if ($rows.Count -ge 8) { break }
    if ($item.ProviderName -ne 'Windows Error Reporting' -or $item.Id -ne 1001) { continue }
    $data = EventFields $item
    $reportId = PublicValue $data.ReportId '^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$'
    if (-not $reportId -or -not $reports.ContainsKey($reportId) -or $item.TimeCreated.ToUniversalTime() -lt $start -or $item.TimeCreated.ToUniversalTime() -gt $end) { continue }
    $rows.Add([ordered]@{provider='Windows Error Reporting'; eventId=1001; recordId=[long]$item.RecordId;
        timeCreatedUtc=$item.TimeCreated.ToUniversalTime().ToString('o'); reportId=$reportId})
}
$status = if ($rows.Count) { 'QUERY_COMPLETE' } else { 'NO_MATCHING_EVENTS' }
$result = @{status=$status; queried=$events.Count; queryLimitReached=($events.Count -eq 32); events=@($rows.ToArray())} | ConvertTo-Json -Depth 4 -Compress
if ([Text.Encoding]::UTF8.GetByteCount($result) -gt 32768) { throw 'Bounded output exceeded' }
[Console]::WriteLine($result)
