import { readFileSync } from 'node:fs'
import { syncSharedGitWorkspace } from './git-sync.js'
import { runSshCollect } from './remote-ssh.js'

const lines = readFileSync('C:/Users/19235/.dsh/.credentials.yaml', 'utf8').split(/\r?\n/)
let password = ''
for (let i = 0; i < lines.length; i += 1) {
  if (lines[i].trim().startsWith('dsh-remote-codex/server-6cc53bb53c19:')) {
    for (let j = i + 1; j < lines.length; j += 1) {
      const m = lines[j].match(/^\s+password:\s*(.*)$/)
      if (m) { password = m[1].trim().replace(/^['"]|['"]$/g, ''); break }
    }
    break
  }
}
if (!password) throw new Error('server password not found')
const target = {
  host: '81.70.45.215', port: 22, username: 'Administrator', password,
  privateKeyPath: '', passphrase: '', useAgent: false, sshBinary: '', sshOptions: [],
  remotePath: 'C:\\WorkSpace\\dsh-remote-codex', isWindows: true,
}
const localDir = 'D:\\ai_workspace\\dsh-remote-codex'
const remotePath = 'C:\\WorkSpace\\dsh-remote-codex'
const result = await syncSharedGitWorkspace({ localDir, target, remotePath })
console.log('sync result:', JSON.stringify(result))

const script = [
  "$ErrorActionPreference='Continue'",
  "$env:GIT_TERMINAL_PROMPT='0'",
  "$p = 'C:\\WorkSpace\\dsh-remote-codex'",
  "Write-Output '--- remote status'; & git -C $p status -sb 2>&1 | Select-Object -First 4 | ForEach-Object { Write-Output ([string]$_) }",
  "Write-Output '--- remote head'; & git -C $p rev-parse HEAD 2>&1 | ForEach-Object { Write-Output ([string]$_) }",
  "Write-Output '--- remote origin/main'; & git -C $p rev-parse origin/main 2>&1 | ForEach-Object { Write-Output ([string]$_) }",
  "Write-Output '--- remote log'; & git -C $p log -2 --oneline 2>&1 | ForEach-Object { Write-Output ([string]$_) }",
].join('\n')
const encoded = Buffer.from(script, 'utf16le').toString('base64')
const verified = await runSshCollect(target, `powershell -NoProfile -NonInteractive -EncodedCommand ${encoded}`, { timeoutMs: 120000, maxOutputChars: 6000 })
console.log(verified.stdout)
if (verified.stderr) console.error(verified.stderr.split(/\r?\n/).filter((line) => !line.startsWith('#< CLIXML') && !line.includes('<Objs')).join('\n').slice(0, 800))
