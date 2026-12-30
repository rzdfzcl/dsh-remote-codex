import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

// Exercise the actual Linux guard with synthetic /proc and pidfd operations.
// Neither a real signal nor a real /proc read is possible in this fixture.
const python = process.env.DSH_TEST_PYTHON || (process.platform === 'linux' ? 'python3' : null)
test('Linux guard binds SIGTERM to one owned pidfd and refuses a changed process or peer', {skip: !python}, () => {
  const guard = readFileSync(new URL('../../src/remote/retire-server.py', import.meta.url),'utf8')
  const source = `
from unittest.mock import patch
import os, signal, select, sys, sqlite3
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
port, pid, stamp, peer = 17890, 100, 123, 40123
cmd = b'codex\\0app-server\\0--listen\\0ws://127.0.0.1:17890\\0'
env = b'DSH_PERSISTENT_PORT=17890\\0'
def row(state, inode, peer):
    return f'0: 0100007F:45E2 0100007F:{peer:04X} {state} 0 0 0 42 0 {inode}\\n'
tcp = 'header\\n' + row('0A',1,0) + row('01',2,peer)
class Proc:
    def __init__(self, name): self.name = name
    def resolve(self): return self
    def __eq__(self, other): return self.name == other.name
    def glob(self, pattern): return [self]
    def as_uri(self): return 'file:///mock'
    def __truediv__(self, name): return Proc(name)
    def stat(self): return SimpleNamespace(st_uid=42)
    def read_text(self): return data[self.name]
    def read_bytes(self): return data[self.name]
    def iterdir(self): return [1,2]
source = ${JSON.stringify(guard)}
os.environ['CODEX_HOME'] = '/mock'
for mode in ['probe','reused','unowned','extra','wrong-peer','wrong-socket','goal','valid']:
    data = {'stat':'100 (codex) ' + '0 '*19 + ('124' if mode=='reused' else '123'),
            'environ':b'' if mode=='unowned' else env, 'cmdline':cmd,
            '/proc/net/tcp':tcp + (row('01',3,40000) if mode=='extra' else '')}
    sys.argv=['-',str(port),str(pid),str(stamp),str(0 if mode=='probe' else peer + (mode=='wrong-peer')), 'L21vY2s=']
    database = Mock()
    database.execute.return_value.fetchall.side_effect = [[('offline',)], [('pid:100:uuid',)]] if mode=='goal' else [[]]
    sent = Mock()
    with patch('sqlite3.connect',return_value=database), patch('pathlib.Path', Proc), patch.object(os,'getuid',return_value=42,create=True), \\
         patch.object(os,'pidfd_open',return_value=17,create=True), \\
         patch.object(os,'readlink',side_effect=lambda fd: f'socket:[{fd if mode!="wrong-socket" else 3}]'), \\
         patch.object(signal,'pidfd_send_signal',sent,create=True), \\
         patch.object(select,'poll',create=True), patch.object(select,'POLLIN',1,create=True):
        try: exec(source,{})
        except SystemExit as e: assert e.code==2
    if mode=='valid': sent.assert_called_once_with(17,signal.SIGTERM)
    else: sent.assert_not_called()
`
  const result = spawnSync(python,['-I','-'],{input:source,encoding:'utf8'})
  assert.equal(result.status,0,result.stderr)
  assert.equal(result.stdout.trim().replaceAll('\r',''),'DSH_PEER 40123\nDSH_RETIRED')
})
