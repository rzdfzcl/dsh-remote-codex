# dsh-remote-codex

DeepSeek Harness (DSH) plugin for using **Codex CLI on remote servers as the conversation model**. It is a **standalone** plugin: it does not depend on or read credentials from `dsh-remote`.

## What you get

- **Own Codex servers**: a **Settings → Codex 服务器** page maintains the server list: server name, host, port, username, password or private key path, and remote directory. There is **no timeout or output configuration**.
- **Server → Codex project → sessions**: each server gets a top-level workspace titled with the **server name from the settings page**. Every project registered in the remote Codex config becomes a nested workspace under that server, titled with the project folder name, and sessions attach to the project workspace. There is no extra `Codex` parent level. No local workspace is mixed in.
- **Automatic project discovery**: the plugin reads the remote Codex `config.toml` project entries and creates one workspace per project. The server's remote directory is used as the root/fallback; the project workspace runs Codex in that project's remote directory.
- **Server Codex glyph**: server workspaces show a transparent-background Codex glyph on the right side of their sidebar row; it is the **server menu trigger** and DSH's native ellipsis/new-session controls are hidden. Project workspaces under a server keep DSH's native folder icon and row actions, without a Codex glyph. The normal folder/expand icon stays on the left.
- **Server-level menu**: clicking the Codex glyph on a server row, or right-clicking the row, opens a server-only menu with **Refresh Codex projects**, **Test SSH connection**, **Server settings**, and **Copy server info**. DSH's native workspace menu (edit/show in folder/archive all/delete workspace) is not shown for server rows. Project rows keep DSH's native workspace menu.
- **Workspace Tree grouping**: the plugin switches the sidebar grouping to DSH's native Workspace Tree once when Codex workspaces exist, so the hierarchy appears as server → Codex project → sessions. The grouping can still be changed in View options.
- **Remote Codex mode only in Codex workspaces**: selecting a server or project workspace enters remote Codex mode; ordinary local workspaces keep the normal DSH model and behavior, and a Remote Codex selection is reverted there.
- **Real remote Codex state**:
  - model list from remote `codex debug models` (for example GPT-6.3-Astra, GPT-6.2-Sol, ...);
  - reasoning depth (`low`, `medium`, `high`, ...) from remote model metadata and config, passed as `--effort`;
  - permissions from remote Codex `sandbox_mode` / `approval_policy` mirrored into DSH's permission preset, and changing DSH's permission selector is passed back to Codex;
  - working directory is the project workspace's remote directory (the configured remote directory for the server workspace and the server-root fallback).
- **Thread continuity** per DSH session (`~/.dsh/remote-codex/threads.json`).

## Requirements

- DSH `0.3.0-rc.5` or newer (including the `0.4.x` line).
- Local OpenSSH client (`ssh`).
- Codex CLI installed and authenticated on each remote server. On Windows the plugin discovers `codex` on PATH or the installed `OpenAI.Codex` app package (`app\resources\codex.exe`); on POSIX it uses `command -v codex`.
- SSH access to each server. The plugin uses the password or private key configured on its own settings page (or the local SSH agent). It does not read `dsh-remote` machines or mirrors.

## Install from GitHub

In **Plugins → Add plugin**, enter:

```
github:rzdfzcl/dsh-remote-codex
```

or use the repository URL. Install and enable the bundle.

## Configure servers

Open **Settings → Codex 服务器** and add one entry per remote server:

| Field | Meaning |
| --- | --- |
| Server name | Shown as the first-level server workspace title in the sidebar, e.g. `TencentCloud` |
| Host | SSH host address |
| Port | SSH port, default `22` |
| Username | SSH login user |
| Private key path | Optional local private key path |
| SSH password | Stored in DSH credential storage; leave blank to keep the saved password |
| Remote directory | Root containing the remote Codex projects, e.g. `C:\WorkSpace` |

Click **Test connection** to check SSH, then **Save**. Saving creates or updates the server workspace and one nested workspace for each project found in the remote Codex `config.toml` (entries under `[projects.'<directory>']`). The server's own remote directory is used as the root and is not duplicated as a project workspace. If an older version created a shared **Codex** parent workspace, its empty registration is retired automatically. The old single-host plugin configuration is migrated to the first server entry automatically. If the old host matches an ~/.ssh/config Host alias, that alias becomes the server/host name; otherwise the host address is used. You can rename it.

## Use Codex workspaces

1. The sidebar workspace tree shows `<server> → <Codex project> → sessions`, for example `TencentCloud → dsh-remote-codex → sessions`.
2. Expand the server workspace and start a new conversation from the project workspace (the **+** on the project workspace row). On the server row, click the Codex glyph (or right-click the row) for the server menu: refresh Codex projects, test the SSH connection, open the server settings, or copy the server info. The server row has no native ellipsis or new-session button.
3. The conversation automatically switches to the **Remote Codex** provider with the remote model, reasoning depth and permission preset. Codex runs on the remote server in the project's remote directory.
4. Local workspaces remain normal. Changing DSH's model or permission for a Codex conversation changes what Codex receives; the deployment default is restored to a local model so Codex mode does not leak into local workspaces.

## How it works

The plugin registers a DSH LLM provider (`remote-codex`). Codex workspaces are local placeholder directories under `~/.dsh/codex-workspaces/`: a server workspace names the configured server, and each nested project workspace contains a marker naming the server and the project's remote directory. They do not mirror remote files. Codex runs over SSH on the remote server in the project directory, so edits and commands happen there; DSH's local file tree/terminal will not show the remote files.

On each Codex turn the plugin runs `codex exec --json` on the remote host with the selected `--model`, `--effort`, `sandbox_mode` and `approval_policy`, streaming Codex reasoning/text into the DSH conversation. DSH's own system prompt and tool schemas are not sent; Codex uses its own tools. Codex's internal command/file tool activity is not rendered as DSH tool cards.

Codex runs non-interactively through `codex exec`, so approval requests do not have an interactive prompt; set the remote Codex `approval_policy`/`sandbox_mode` (or DSH's permission preset, which is forwarded) according to your trust.

## Notes

- The Codex glyph is a transparent glyph derived from the Codex app icon and is shown only on server workspaces as the server menu trigger; project workspaces under a server do not show it.
- The plugin has no timeout or output configuration; internal SSH command limits are fixed.
- Removing a server from the settings page does not delete already-created workspaces or sessions.
- A project removed from the remote Codex config has its workspace registration retired on the next sync; its directory and session logs remain.
- The remote Codex account must have quota; quota/rate-limit errors appear in the conversation as model errors.

## Development

Plain JavaScript, no build step. `index.js` (plugin entry, auto-selection, default/permission sync), `server-config.js` (server list, credentials, nested workspaces), `remote-projects.js` (remote Codex project discovery), `server-api.js` (settings/test routes), `codex-bridge.js` (DSH LLM adapter and Codex JSONL bridge), `remote-models.js` (remote model/reasoning/permission catalog), `dsh-sync.js` (DSH permission/default-model synchronization), `remote-context.js` (server/project resolution and CLI discovery), `remote-ssh.js` (OpenSSH transport), `codex-threads.js` (thread mapping), `client.js` (server settings page, workspace tree grouping assist, workspace badge). Bundle row: `cordis.patch.yml`; metadata: `locale/*.json`.

## License

MIT
