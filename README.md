# dsh-remote-codex

DeepSeek Harness (DSH) plugin that runs **Codex CLI on a remote host over SSH**, using the local OpenSSH client. It does **not** require the `dsh-remote` plugin and has no third-party npm dependencies.

## Features

- `remote_codex` tool for agents: delegate a self-contained task to Codex CLI on a configured SSH host.
- **Settings → 远程 Codex 主机** page for the SSH connection: host, port, username, private key path, SSH password, timeout and output limits.
- **Conversation-area Codex control** in the composer: choose the Codex approval mode and edit the remote Codex command and working directory for each conversation (also remembered as the default for new conversations).
- **Test connection** button.
- SSH password is stored in DSH's credential store (`dsh-remote-codex/ssh-password`), never written to `cordis.patch.yml` and never echoed back to the page.
- Supports Windows and POSIX remote hosts (auto-detected from the configured command/working directory).

## Requirements

- DSH `0.3.0-rc.5` or newer (`^0.3.0-rc.5`).
- Local OpenSSH client (`ssh`) available on the host running DSH.
- Codex CLI installed and authenticated on the remote host.

## Install from GitHub

DSH supports installing plugins directly from a GitHub repository. In **Plugins → Add plugin**, enter:

```
github:rzdfzcl/dsh-remote-codex
```

or the repository URL:

```
https://github.com/rzdfzcl/dsh-remote-codex
```

Then install and enable the bundle. (Requires network access to GitHub; DSH checks the repository with `git ls-remote` before installing.)

## Configure the host

Open **Settings → 远程 Codex 主机** and fill in the connection:

| Field | Meaning |
| --- | --- |
| Host address | Remote SSH host, e.g. `example.com` |
| Port | SSH port, default `22` |
| Username | SSH login user |
| SSH password | Saved to DSH credential storage; leave blank to keep the current one |
| Private key path | Optional local private key path |
| Timeout (ms) | Maximum duration of one remote run |
| Max output characters | Cap for stdout/stderr returned to the agent |

Click **Save password**, then **Save configuration**, then **Test connection**.

Remote Codex command, remote working directory and approval mode are **not** plugin configuration: they are chosen in the conversation composer from the **Codex · …** control next to the permission and model selectors. The selected values are saved per conversation and the latest choice becomes the default for new conversations. The control opens a small menu with:

- Approval mode: `--dangerously-bypass-approvals-and-sandbox`, `--approve-for-me`, or none;
- Remote Codex command (path or name of the Codex CLI executable on the remote host; default `codex`);
- Remote working directory (default: the remote user's home directory).

For Windows remote hosts, point the remote Codex command at the Codex CLI executable, for example:

```
C:\Program Files\WindowsApps\OpenAI.Codex_<version>_x64__<publisher>\app\resources\codex.exe
```

The old plugin config keys `command`, `remoteCwd` and `approvalMode` are read once as initial defaults when no conversation options exist yet; editing them in `cordis.patch.yml` is no longer necessary.

## Tool

The plugin registers `remote_codex`:

| Parameter | Required | Description |
| --- | --- | --- |
| `prompt` | yes | Task instructions for Codex |
| `cwd` | no | Remote working directory override for this call |
| `model` | no | Codex model override |
| `sandbox` | no | `read-only`, `workspace-write`, or `danger-full-access` |

The result returns `exitCode`, `output` (truncated to the configured cap), and `truncated`.

## Security notes

- The SSH password is kept in `~/.dsh/.credentials.yaml` through DSH's credentials service.
- Connection configuration saved from the settings page goes through `ctx.configEditor` into the profile patch, never by rewriting it directly.
- Conversation run options are stored in `~/.dsh/remote-codex/session-options.json`, outside the plugin config.
- The settings API routes are registered on the DSH Web server (`/dsh-remote-codex/*`) and on the Desktop `/api` carrier, protected by DSH's normal browser authentication.
- `--dangerously-bypass-approvals-and-sandbox` runs Codex without approval prompts or sandboxing on the remote host; choose the approval mode that matches your trust in the host and task.

## Development

The plugin is plain JavaScript with no build step: `index.js` (Host tool and API), `host-config.js` (connection config helpers), `session-options.js` (per-conversation run options), `client.js` (settings page and composer control), `cordis.patch.yml` (bundle row) and `locale/*.json` (plugin manager metadata).

## License

MIT