# Invoked via python3 -I - with numeric arguments. Fail closed on older kernels
# or Python builds without pidfds. Never signal an unpinned numeric PID.
import os
import base64
import sqlite3
import select
import signal
import sys
from pathlib import Path

port, pid, stamp, expected = map(int, sys.argv[1:5])
home = Path(os.environ.get('CODEX_HOME') or Path.home() / '.codex').resolve()
if home != Path(base64.b64decode(sys.argv[5]).decode()).resolve():
    sys.exit(2)
# Use the server's account store, never a filename supplied by a client.
# An unreadable store or an ambiguous migration cannot authorize an exit.
def store(name):
    file, = home.glob(name + '_[0-9]*.sqlite')
    return sqlite3.connect(file.as_uri() + '?mode=ro', uri=True)

goals = store('goals').execute("SELECT thread_id FROM thread_goals WHERE status IS NOT 'complete'").fetchall()
if goals:
    logs = store('logs')
    for thread in goals:
        owners = logs.execute('SELECT DISTINCT process_uuid FROM logs WHERE thread_id=?', thread).fetchall()
        if not owners or any(not owner or owner.startswith(f'pid:{pid}:') for owner, in owners):
            sys.exit(2)
handle = os.pidfd_open(pid)
proc = Path('/proc') / str(pid)
if (proc.stat().st_uid != os.getuid() or
        int((proc / 'stat').read_text().rsplit(')', 1)[1].split()[19]) != stamp or
        f'DSH_PERSISTENT_PORT={port}'.encode() not in (proc / 'environ').read_bytes().split(b'\0') or
        (proc / 'cmdline').read_bytes().split(b'\0')[-4:] != [
            b'app-server', b'--listen', f'ws://127.0.0.1:{port}'.encode(), b'']):
    sys.exit(2)

sockets = {os.readlink(fd) for fd in (proc / 'fd').iterdir()}
rows = [line.split() for line in Path('/proc/net/tcp').read_text().splitlines()[1:]]
local = [row for row in rows if row[1] == f'0100007F:{port:04X}' and row[3] != '06']
if (sorted(row[3] for row in local) != ['01', '0A'] or
        any(f'socket:[{row[9]}]' not in sockets or int(row[7]) != os.getuid() for row in local)):
    sys.exit(2)
peer = int(next(row[2] for row in local if row[3] == '01').split(':')[1], 16)
if not expected:
    print('DSH_PEER', peer)
elif peer == expected:
    poll = select.poll()
    poll.register(handle, select.POLLIN)
    signal.pidfd_send_signal(handle, signal.SIGTERM)
    if poll.poll(6000):
        print('DSH_RETIRED')
