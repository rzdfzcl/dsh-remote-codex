$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$receipts = Join-Path $HOME '.dsh-remote-codex\app-servers'
function Get-Servers($ports = ($first..$last)) {
    $script:free = $null
    # Query only the reserved range. State 2 is Listen, including non-loopback
    # listeners which must still block allocation of that port.
    $listeners = @(Get-CimInstance MSFT_NetTCPConnection -Namespace root/StandardCimv2 -Filter "State=2 AND LocalPort>=$first AND LocalPort<=$last")
    foreach ($port in $ports) {
        $entry = $listeners.Where({ $_.LocalPort -eq $port })
        if (!$entry.Count) {
            if (!$script:free -and $port -ne $skip) { $script:free = $port }
            continue
        }
        if ($entry.Count -ne 1 -or $entry[0].LocalAddress -ne '127.0.0.1') { continue }
        $proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $entry[0].OwningProcess)
        if (!$proc -or $proc.Name -ne 'codex.exe' -or
            $proc.CommandLine -notmatch ('\sapp-server\s+--listen\s+"?ws://127\.0\.0\.1:' + $port + '"?\s*$')) { continue }
        if ((Invoke-CimMethod -InputObject $proc -MethodName GetOwnerSid).Sid -ne $owner) { continue }
        $current = !$probe -and $proc.ExecutablePath -eq $exe.FullName -and
            $proc.CreationDate -ge $exe.LastWriteTime -and (!$helper -or $proc.CreationDate -ge $helper.LastWriteTime)
        Write-Output "DSH_SERVER $port $($proc.ProcessId) $([int]$current)"
        # Only claim the process returned by our WMI Create. Never adopt a
        # listener just because its port, command line and account match.
        $stamp = $proc.CreationDate.ToUniversalTime().Ticks
        $receipt = Join-Path $receipts "$port.owner"
        $identity = "$($proc.ProcessId) $stamp"
        if ($created.ProcessId -eq $proc.ProcessId -and $current -and $port -eq $launchPort) {
            [void][IO.Directory]::CreateDirectory($receipts)
            [IO.File]::WriteAllText($receipt, $identity)
        }
        if ([IO.File]::Exists($receipt) -and [IO.File]::ReadAllText($receipt) -ceq $identity) {
            Write-Output "DSH_OWNED $port $identity"
        } else {
            $adopted = Join-Path $receipts "$port.$stamp.adopted"
            if ([IO.File]::Exists($adopted) -and [IO.File]::ReadAllText($adopted) -cmatch
                ('^' + $identity + ' pid:' + $proc.ProcessId + ':[0-9a-f-]{36}$')) {
                Write-Output "DSH_ADOPTED $port $identity"
            }
        }
        if ($current -and $port -ne $skip) { $script:ready = $true }
    }
}

if (!$probe) {
    $exe = Get-Item -LiteralPath (Get-Command $command -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
    if ($exe.Name -ne 'codex.exe') { throw 'Persistent server requires a native codex.exe' }
    $helperPath = Join-Path $exe.DirectoryName 'codex-code-mode-host.exe'
    if ($exe.FullName -match '\\WindowsApps\\OpenAI\.Codex_' -or (Test-Path -LiteralPath $helperPath)) {
        $helper = Get-Item -LiteralPath $helperPath
        $reader = [IO.BinaryReader]::new($helper.OpenRead())
        try {
            $stream = $reader.BaseStream
            if ($stream.Length -lt 64 -or $reader.ReadUInt16() -ne 0x5A4D) {
                throw 'Invalid codex-code-mode-host.exe'
            }
            $stream.Position = 60
            $stream.Position = $reader.ReadUInt32()
            if ($stream.Position -gt $stream.Length - 24 -or $reader.ReadUInt32() -ne 0x4550) {
                throw 'Invalid codex-code-mode-host.exe PE header'
            }
        } finally { $reader.Dispose() }
    }
    $version = & $exe.FullName --version
    if ($LASTEXITCODE -ne 0 -or "$version" -notmatch '^codex(?:-cli)?\s+(\S+)$') { throw 'Invalid Codex CLI version' }
    Write-Output "DSH_VERSION $($Matches[1])"
}
Get-Servers
if ($probe -or $ready -or $scanOnly) { exit 0 }
if (!$free) { Write-Output 'DSH_FULL'; exit 3 }
$launchPort = $free
$line = '"' + $exe.FullName + '" app-server --listen ws://127.0.0.1:' + $free
$created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $line; CurrentDirectory = $workdir }
if ($created.ReturnValue -ne 0) { throw "WMI returned $($created.ReturnValue)" }
$deadline = (Get-Date).AddSeconds(20)
do {
    Start-Sleep -Milliseconds 500
    Get-Servers $launchPort
    if ($ready) { exit 0 }
} while ((Get-Date) -lt $deadline)
throw 'Codex app-server did not start listening'
