$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$proc = Get-CimInstance Win32_Process -Filter "ProcessId=$serverId"
if (!$proc -or $proc.CreationDate.ToUniversalTime().Ticks -ne $stamp) { Write-Output 'GONE'; exit 0 }
$exe = $proc.ExecutablePath
if ($proc.Name -ne 'codex.exe' -or
    $exe -notmatch '^([A-Z]:\\Program Files\\WindowsApps\\OpenAI\.Codex_[^\\]+\\app\\resources\\codex\.exe)$' -or
    $proc.CommandLine -cne ('"' + $exe + '" app-server --listen ws://127.0.0.1:' + $port) -or
    (Test-Path -LiteralPath $exe) -or
    (Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid).Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) {
    throw 'Refusing an unverified or installed executable'
}
$tcp = @(Get-NetTCPConnection -LocalPort $port -ErrorAction Stop)
$listener = @($tcp | Where-Object State -eq Listen)
if ($listener.Count -ne 1 -or $listener[0].LocalAddress -ne '127.0.0.1' -or $listener[0].OwningProcess -ne $serverId) {
    throw 'Listener identity mismatch'
}
if ($admit) {
    $events = Get-WinEvent -FilterHashtable @{
        LogName='Microsoft-Windows-WMI-Activity/Operational'; Id=5857
        StartTime=$proc.CreationDate.AddSeconds(-30); EndTime=$proc.CreationDate.AddSeconds(1)
    }
    $matched = $false
    foreach ($event in $events) {
        $xml = [xml]$event.ToXml()
        $info = $xml.Event.UserData.Operation_StartedOperational
        if ($info.ProcessID -eq [string]$proc.ParentProcessId -and $info.HostProcess -eq 'wmiprvse.exe' -and
            $info.ProviderName -eq 'CIMWin32' -and $info.Code -eq '0x0') { $matched = $true }
    }
    if (!$matched) { throw 'No matching WMI launch evidence' }
}
$clients = @($tcp | Where-Object { $_.State -notin 'Listen','TimeWait' })
$ssh = 0
foreach ($client in $clients) {
    if ($client.State -ne 'Established' -or $client.RemoteAddress -ne '127.0.0.1') { continue }
    $peers = @(Get-NetTCPConnection -LocalPort $client.RemotePort -RemotePort $port -State Established -ErrorAction SilentlyContinue)
    if ($peers.Count -ne 1) { continue }
    $peer = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $peers[0].OwningProcess)
    if ($peer.Name -eq 'sshd.exe') { $ssh++ }
}
# Connection age and idle counters never authorize closing a forwarded socket.
Write-Output "VERIFIED $($clients.Count) $ssh"
