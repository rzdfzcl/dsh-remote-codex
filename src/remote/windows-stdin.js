// Windows SSH may leave the input pipe open after the client disconnects.
// Console.In synchronizes reads, so use a separate reader for async timeouts.
export function windowsLineReader(timeoutMs) {
  const limit = Math.min(2147483647, Math.max(1, Math.ceil(Number(timeoutMs) || 120000)))
  return [
    "$ErrorActionPreference = 'Stop'",
    '$dshReader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::ASCII)',
    'function Read-DshLine {',
    '  $pending = $dshReader.ReadLineAsync()',
    `  if (!$pending.Wait(${limit})) { throw 'SSH input timed out' }`,
    "  if ($null -eq $pending.Result) { throw 'incomplete SSH input' }",
    '  return $pending.Result',
    '}',
  ].join('\n')
}
