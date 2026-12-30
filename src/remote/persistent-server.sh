set -eu
if [ "$probe" = 0 ]; then
  exe=$(command -v "$command")
  exe=$(readlink -f "$exe")
  helper=$(dirname "$exe")/codex-code-mode-host
  if [ -e "$helper" ] && { [ ! -s "$helper" ] || [ ! -x "$helper" ]; }; then
    echo 'Invalid codex-code-mode-host' >&2
    exit 1
  fi
  version=$("$exe" --version </dev/null)
  case "$version" in
    "codex-cli "*|"codex "*) echo "DSH_VERSION ${version#* }" ;;
    *) echo 'Invalid Codex CLI version' >&2; exit 1 ;;
  esac
fi

# Check the actual listening socket, not just the presence of a /readyz URL.
# A deleted executable remains readable via /proc but has a different inode.
uid=$(id -u)
[ -r /proc/net/tcp ] || { echo 'Linux /proc is required for server ownership checks' >&2; exit 1; }
scan() {
  free=
  ready=0
  listeners=$(awk '$4=="0A" {print $2,$8,$10}' /proc/net/tcp)
  port=$first
  while [ "$port" -le "$last" ]; do
    hex=$(printf '%04X' "$port")
    entry=$(printf '%s\n' "$listeners" | awk -v p=":$hex" '$1 ~ p"$" {print}')
    if [ -z "$entry" ]; then
      if [ -z "$free" ] && [ "$port" != "$skip" ]; then free=$port; fi
    else
      inode=$(printf '%s\n' "$entry" | awk -v p="0100007F:$hex" -v u="$uid" '$1==p && $2==u {print $3}')
      if [ -n "$inode" ]; then
        for proc in /proc/[0-9]*; do
          bin=$(readlink "$proc/exe" 2>/dev/null) || continue
          bin=${bin% (deleted)}
          case "$bin" in */codex|*/codex-*) ;; *) continue ;; esac
          args=$(tr '\000' ' ' < "$proc/cmdline" 2>/dev/null) || continue
          case "$args" in *" app-server --listen ws://127.0.0.1:$port ") ;; *) continue ;; esac
          ls -l "$proc/fd" 2>/dev/null | grep -Fq "socket:[$inode]" || continue
          current=0
          helper=$(dirname "$bin")/codex-code-mode-host
          if [ "$probe" = 0 ] && [ "$proc/exe" -ef "$bin" ] &&
             { [ "$bin" -ef "$exe" ] || [ "$(head -c 2 "$exe")" = '#!' ]; } &&
             { [ ! -e "$helper" ] || { [ -s "$helper" ] && [ -x "$helper" ]; }; }; then
            current=1
            if [ "$port" != "$skip" ]; then ready=1; fi
          fi
          echo "DSH_SERVER $port ${proc##*/} $current"
          if grep -zqx "DSH_PERSISTENT_PORT=$port" "$proc/environ" 2>/dev/null; then
            birth=$(awk '{print $22}' "$proc/stat") || continue
            echo "DSH_OWNED $port ${proc##*/} $birth"
          fi
          break
        done
      fi
    fi
    port=$((port+1))
  done
}
scan
if [ "$probe" = 1 ] || [ "$ready" = 1 ] || [ "$scanOnly" = 1 ]; then exit 0; fi
[ -n "$free" ] || { echo DSH_FULL; exit 3; }
export DSH_PERSISTENT_PORT="$free"
if command -v setsid >/dev/null 2>&1; then
  nohup setsid "$exe" app-server --listen "ws://127.0.0.1:$free" >/dev/null 2>&1 </dev/null &
else
  nohup "$exe" app-server --listen "ws://127.0.0.1:$free" >/dev/null 2>&1 </dev/null &
fi
# The initial inventory is already on stdout. Poll only the new listener.
first=$DSH_PERSISTENT_PORT
last=$first
i=0
while [ "$i" -lt 30 ]; do
  sleep 0.5
  scan
  if [ "$ready" = 1 ]; then exit 0; fi
  i=$((i+1))
done
echo 'Codex app-server did not start listening' >&2
exit 1
