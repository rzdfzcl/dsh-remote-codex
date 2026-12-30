$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$receipt = Join-Path $HOME ".dsh-remote-codex\app-servers\$port.owner"
if ($legacy) {
    $receipt = Join-Path $HOME ".dsh-remote-codex\app-servers\$port.$stamp.adopted"
    if ([IO.File]::ReadAllText($receipt) -cnotmatch ("^$serverId $stamp pid:" + $serverId + ':[0-9a-f-]{36}$')) { exit 2 }
    if ($newPid) {
        $owner = Join-Path $HOME ".dsh-remote-codex\app-servers\$newPort.owner"
        $next = Get-CimInstance Win32_Process -Filter "ProcessId=$newPid"
        $listener = @(Get-NetTCPConnection -LocalPort $newPort -State Listen)
        if ([IO.File]::ReadAllText($owner) -cne "$newPid $newStamp" -or !$next -or
            $next.CreationDate.ToUniversalTime().Ticks -ne $newStamp -or
            $listener.Count -ne 1 -or $listener[0].OwningProcess -ne $newPid -or
            $listener[0].LocalAddress -ne '127.0.0.1') { exit 2 }
    } elseif (Test-Path -LiteralPath "$receipt.handoff.json") { exit 2 }
} elseif ([IO.File]::ReadAllText($receipt) -cne "$serverId $stamp") { exit 2 }
$proc = Get-CimInstance Win32_Process -Filter "ProcessId=$serverId"
if (!$proc -or $proc.Name -ne 'codex.exe' -or $proc.CreationDate.ToUniversalTime().Ticks -ne $stamp -or
    $proc.CommandLine -notmatch ('\sapp-server\s+--listen\s+ws://127\.0\.0\.1:' + $port + '\s*$') -or
    (Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid).Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) { exit 2 }
$process = Get-Process -Id $serverId
if ($legacy -and (!$proc.ExecutablePath -or (Test-Path -LiteralPath $proc.ExecutablePath))) { exit 2 }
# Hold the process handle across console attachment. A Ctrl+C broadcast is
# safe only in a private console shared exclusively with this short-lived helper.
[void]$process.Handle
if ($process.StartTime.ToUniversalTime().Ticks - $stamp -notin (0..9)) { exit 2 }
$tcp = @(Get-NetTCPConnection -LocalPort $port -ErrorAction Stop | Where-Object State -ne TimeWait)
if ($tcp.Count -ne 2 -or @($tcp | Where-Object { $_.OwningProcess -ne $serverId -or $_.LocalAddress -ne '127.0.0.1' }).Count -or
    @($tcp | Where-Object State -eq Listen).Count -ne 1 -or @($tcp | Where-Object State -eq Established).Count -ne 1) { exit 2 }
$peer = ($tcp | Where-Object State -eq Established).RemotePort
if (!$expected) { Write-Output "DSH_PEER $peer"; exit 0 }
if ($peer -ne $expected) { exit 2 }
Add-Type -Name ConsoleSignal -Namespace Dsh -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern bool FreeConsole();
[DllImport("kernel32.dll", SetLastError=true)] public static extern bool AttachConsole(uint pid);
[DllImport("kernel32.dll")] public static extern uint GetConsoleProcessList(uint[] ids, uint size);
[DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
[DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint signal, uint group);
'@
[void][Dsh.ConsoleSignal]::FreeConsole()
if (![Dsh.ConsoleSignal]::AttachConsole($serverId)) {throw "No console $([Runtime.InteropServices.Marshal]::GetLastWin32Error())"}
try {
  $ids = New-Object uint32[] 3
  if ([Dsh.ConsoleSignal]::GetConsoleProcessList($ids,3) -ne 2 -or $ids -notcontains $PID -or $ids -notcontains $serverId) {throw "shared console $ids"}
  if (![Dsh.ConsoleSignal]::SetConsoleCtrlHandler([IntPtr]::Zero,$true)) {throw 'Cannot isolate control handler'}
  $peers = @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpConnections() |
      Where-Object { $_.LocalEndPoint.Port -eq $port -and $_.State -ne 'TimeWait' })
  if ($peers.Count -ne 1 -or $peers[0].RemoteEndPoint.Port -ne $expected -or
      $process.HasExited -or [Dsh.ConsoleSignal]::GetConsoleProcessList($ids,3) -ne 2 -or $ids -notcontains $serverId) { exit 2 }
  if (![Dsh.ConsoleSignal]::GenerateConsoleCtrlEvent(0,0)) {throw 'Signal failed'}
} finally { [void][Dsh.ConsoleSignal]::FreeConsole() }
if (!$process.WaitForExit(6000)) { exit 2 }
Write-Output 'DSH_RETIRED'
