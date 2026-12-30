"""Opt-in smoke test against an installed official DSH 0.4.0-rc.2 CLI.

No real provider/Codex login, no user profile, no external SSH host, no tokens
from the user's environment. Only a temporary DSH profile and local HTTP.
Usage: python hosted-dsh-runtime-smoke.py /path/to/dsh /path/to/plugin.tgz
"""
import contextlib
import html
import http.cookiejar
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request


@contextlib.contextmanager
def boot(binary, env, log_path):
    with open(log_path, 'w+', encoding='utf-8', errors='replace') as log:
        proc = subprocess.Popen(
            [*binary, 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'],
            env=env, stdout=log, stderr=subprocess.STDOUT,
        )
        try:
            match = None
            for _ in range(600):
                time.sleep(.1)
                output = log_path.read_text(encoding='utf-8', errors='replace')
                match = re.search(r'dsh web:\s*(https?://\S+)', output)
                if match or proc.poll() is not None:
                    break
            if not match:
                summary = re.sub(r'https?://\S+', '[url]', output[-1500:])
                raise RuntimeError('Isolated DSH web profile did not boot: ' + summary)
            url = match.group(1)
            parts = urllib.parse.urlsplit(url)
            if parts.hostname != '127.0.0.1':
                raise RuntimeError('Unexpected non-loopback DSH address')
            root = urllib.parse.urlunsplit((parts.scheme, parts.netloc, '', '', ''))
            cookies = http.cookiejar.CookieJar()
            owner = urllib.request.build_opener(
                urllib.request.ProxyHandler({}),
                urllib.request.HTTPCookieProcessor(cookies),
            )
            with owner.open(url, timeout=10) as response:
                page = response.read().decode()
                assert response.status == 200
            yield root, owner, page, cookies
        finally:
            proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()


def main(binary, tarball):
    supplied_binary = Path(binary).absolute()
    binary = [str(supplied_binary)]
    if supplied_binary.suffix == '.js':
        binary.insert(0, shutil.which('node'))
    tarball = str(Path(tarball).resolve())
    with tempfile.TemporaryDirectory(prefix='dsh-hosted-smoke-') as directory:
        root = Path(directory)
        home = root / 'home'
        data = root / 'data'
        workspace = root / 'synthetic-workspace'
        for path in [home, data, workspace]:
            path.mkdir()
        marker = {'serverId': 'smoke-server', 'remotePath': '/synthetic/repo'}
        sync = data / 'remote-codex' / 'session-sync.json'
        sync.parent.mkdir(exist_ok=True)
        sync.write_text(json.dumps({'sessions': {'imported': {
            'serverId': 'smoke-server', 'threadId': 'desktop-thread',
            'remoteGoal': {'status': 'active'}, 'pendingTurnId': 'external',
        }}}))
        (workspace / '.codex-workspace.json').write_text(json.dumps(marker))
        bindings = {'schemaVersion': 1, 'bindings': [{
            'workspaceId': 'not-created-yet', **marker,
            'projectId': 'smoke-project', 'remotePort': 17891, 'tokenRef': 'UNAVAILABLE_SMOKE_TOKEN',
        }]}
        binding_file = root / 'bindings.json'
        binding_file.write_text(json.dumps(bindings))
        env = {'PATH': os.environ['PATH'], 'HOME': str(home), 'DSH_HOME': str(data),
               'DSH_REMOTE_CODEX_HOSTED_BINDINGS': str(binding_file)}
        # The published DSH runtime dependency is local to the supplied CLI.
        # NODE_PATH helps the isolated plugin resolve its official Connection SDK.
        node_modules = str(supplied_binary.parent.parent)
        if supplied_binary.suffix == '.js':
            node_modules = str(supplied_binary.parents[3])
        if os.name == 'nt':
            for key in ('SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT'):
                if key in os.environ:
                    env[key] = os.environ[key]
            env.update(USERPROFILE=str(home), APPDATA=str(home / 'Roaming'),
                       LOCALAPPDATA=str(home / 'Local'), TEMP=str(root), TMP=str(root))
        env['NODE_PATH'] = node_modules
        subprocess.run([*binary, 'plugin', '--profile', 'web', 'add', tarball, '--ignore-scripts'],
                       env=env, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        with boot(binary, env, root / 'initial.log') as (base, owner, page, _):
            plain = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            try:
                plain.open(base + '/api/dsh-remote-codex/hosted-bindings', timeout=5)
                raise AssertionError('Unauthenticated request unexpectedly accepted')
            except urllib.error.HTTPError as error:
                assert error.code == 401
            with owner.open(base + '/api/dsh-remote-codex/hosted-bindings', timeout=5) as response:
                assert json.loads(response.read()) == {'ok': True, 'bindings': []}
            dock = base + '/api/dsh-remote-codex/session-'
            with owner.open(dock + 'goal?sessionId=imported', timeout=5) as response:
                assert json.load(response)['goal']['status'] == 'active'
            for _ in range(3):
                with owner.open(dock + 'approvals?sessionId=imported', timeout=5) as response:
                    snapshot = json.load(response)
                    assert snapshot['approvals'] == []
                    assert not snapshot['bridge']['threadId'] and not snapshot['bridge']['error']
            print('PASS: imported active Goal stays passive during repeated DSH dock requests.')
            # Discover the exact shipped bundle URL from the real DSH manifest.
            match = re.search(r'"id":"@local/dsh-remote-codex","url":"([^"]+)"', page)
            assert match, 'Plugin not in actual DSH client manifest'
            with owner.open(urllib.parse.urljoin(base + '/', html.unescape(match.group(1))), timeout=5) as response:
                assert b'installHostedDshBrowser' in response.read()
            payload = {'type': 'client-request', 'rpcId': 'smoke', 'method': 'workspace/create',
                       'payload': {'args': {'request': {'path': str(workspace)}}}}
            req = urllib.request.Request(base + '/api/workspace/create',
                                         data=json.dumps(payload).encode(),
                                         headers={'content-type': 'application/json'})
            with owner.open(req, timeout=5) as response:
                result = json.loads(response.read())['result']
                assert result['ok']
                workspace_id = result['value']['workspace']['workspaceId']
        bindings['bindings'][0]['workspaceId'] = workspace_id
        binding_file.write_text(json.dumps(bindings))
        with boot(binary, env, root / 'restarted.log') as (base, owner, _, cookies):
            with owner.open(base + '/api/dsh-remote-codex/hosted-bindings', timeout=5) as response:
                assert json.loads(response.read()) == {
                    'ok': True, 'bindings': [{'workspaceId': workspace_id, 'projectId': 'smoke-project'}],
                }
            if os.environ.get('DSH_TEST_BROWSER') == '1':
                # Transient credentials for this synthetic loopback profile only.
                payload = {'base': base, 'cookies': [
                    {'url': base, 'name': c.name, 'value': c.value} for c in cookies
                ]}
                subprocess.run([shutil.which('node'), str(Path(__file__).with_name('hosted-browser-smoke.js'))],
                               input=json.dumps(payload), text=True, check=True, timeout=100)
        print('PASS: official DSH web profile boots with packaged plugin; owner-only binding route, unauthenticated denial,')
        print('      actual served client bundle, registered workspace binding after restart all verified.')
        print('      No real DSH account, remote server or Codex provider used.')


if __name__ == '__main__':
    if len(sys.argv) != 3:
        raise SystemExit(__doc__)
    main(sys.argv[1], sys.argv[2])
