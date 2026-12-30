import test from 'node:test'
import assert from 'node:assert/strict'
import { resolveRemoteHome } from '../../src/remote/remote-home.js'

test('remote home detection prefers Windows cmd and falls back to the POSIX shell', async () => {
  const windowsCommands = []
  const windows = await resolveRemoteHome({ host: 'win.example', username: 'user' }, async (_target, command) => {
    windowsCommands.push(command)
    if (command === 'cmd /c echo %USERPROFILE%') return { exitCode: 0, stdout: 'C:\\Users\\demo\\\r\n', stderr: '' }
    return { exitCode: 1, stdout: '', stderr: '' }
  })
  assert.deepEqual(windows, { path: 'C:\\Users\\demo', isWindows: true })
  assert.deepEqual(windowsCommands, ['cmd /c echo %USERPROFILE%'])

  const posixCommands = []
  const posix = await resolveRemoteHome({ host: 'posix.example', username: 'user' }, async (_target, command) => {
    posixCommands.push(command)
    if (command === 'cmd /c echo %USERPROFILE%') return { exitCode: 127, stdout: '', stderr: 'cmd: not found' }
    if (command === 'echo $HOME') return { exitCode: 0, stdout: '/home/demo\n', stderr: '' }
    return { exitCode: 1, stdout: '', stderr: '' }
  })
  assert.deepEqual(posix, { path: '/home/demo', isWindows: false })
  assert.deepEqual(posixCommands, ['cmd /c echo %USERPROFILE%', 'echo $HOME'])
})

test('remote home detection reports no home when both shells fail', async () => {
  const result = await resolveRemoteHome({ host: 'unreachable.example' }, async () => ({
    exitCode: 255,
    stdout: '',
    stderr: 'Connection refused',
  }))
  assert.equal(result, undefined)
})
