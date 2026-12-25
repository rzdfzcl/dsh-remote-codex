# dsh-remote-codex

DeepSeek Harness (DSH) plugin that uses **Codex CLI on the remote host of the selected remote workspace as the conversation's model backend**, over the local OpenSSH client. It has no third-party npm dependencies and does not import the `dsh-remote` plugin.

## What it does

When you select a remote workspace in the left sidebar (for example a workspace created by `dsh-remote`), a new or resumed conversation in that workspace automatically switches its DSH model to **Remote Codex / Codex**. Each turn is then executed by Codex CLI **on that remote host, in that remote directory**, using Codex's own `~/.codex/config.toml`, model, approval settings, MCP servers and tools. The conversation feels like using Codex locally, except Codex runs on the remote server.

Concretely, the plugin:

- reads `.dsh-remote-meta.json` from the selected workspace to obtain the SSH host, port, user and remote directory;
- reuses the SSH credential already saved by `dsh-remote` for that machine when available (otherwise the plugin's own credential store or local SSH key/agent);
- runs `codex exec --json` on the remote host with the workspace's remote directory as its working directory, streaming Codex reasoning/text back into the DSH conversation;
- discovers remote Codex's real model list with `codex debug models` and shows it in DSH's model selector (for example GPT-6.3-Astra, GPT-6.2-Sol, ...), auto-selecting the remote configured/recommended default;
- keeps the same Codex thread for later turns of a DSH session (mapping stored in `~/.dsh/remote-codex/threads.json`);
- passes the model chosen in DSH's selector as `--model` (the default is the remote Codex configured/recommended model), while leaving sandbox, approval, MCP and other configuration to remote Codex itself; DSH's own system prompt and tool schemas are not sent.

The original `remote_codex` tool and host settings page remain available as a fallback for local workspaces.

## Requirements

- DSH `0.3.0-rc.5` or newer (`^0.3.0-rc.5`).
- Local OpenSSH client (`ssh`) available on the machine running DSH.
- A remote workspace with `.dsh-remote-meta.json` at its root (such as one created by `dsh-remote`) for automatic selection.
- Codex CLI installed and authenticated on the remote host. On Windows the plugin discovers `codex` on PATH or the installed `OpenAI.Codex` app package (`app\resources\codex.exe`) automatically.

## Install from GitHub

In **Plugins → Add plugin**, enter:

```
github:rzdfzcl/dsh-remote-codex
```

or the repository URL:

```
https://github.com/rzdfzcl/dsh-remote-codex
```

Then install and enable the bundle.

## Use it

1. Select the remote workspace in the sidebar.
2. Start a new conversation (or resume one) in that workspace. The model selector in the conversation area shows the **Remote Codex** provider with the remote Codex models (for example **GPT-6.2-Sol**) and auto-selects the remote default.
3. Send messages normally. Codex does the work on the remote host. The conversation is stored in DSH's session log as usual.
4. If you need a different model for a live conversation, choose it in DSH's model selector. The automatic selection is applied when an agent is created/resumed.

While Codex is working, DSH displays Codex's assistant text and reasoning. Codex's own command/file tool executions happen on the remote host and are not rendered as DSH tool cards.

## Fallback: host settings and the `remote_codex` tool

For local-workspace use (or when you want to call Codex explicitly as a tool), **Settings → 远程 Codex 主机** remains available:

| Field | Meaning |
| --- | --- |
| Host address | Fallback SSH host, e.g. `example.com` |
| Port | SSH port, default `22` |
| Username | SSH login user |
| SSH password | Saved to DSH credential storage; leave blank to keep the current one |
| Private key path | Optional local private key path |
| Timeout (ms) | Maximum duration of one remote run |
| Max output characters | Cap for stdout/stderr returned to the tool |

The `remote_codex` tool takes `prompt` (required), plus optional `cwd`, `model` and `sandbox` overrides. In a remote workspace these resolve to that workspace's host/directory; otherwise they use this fallback host.

## SSH credentials

When the selected workspace's matching `dsh-remote` machine entry is found, its saved password / private key / passphrase is used automatically (the password is never copied into the plugin's config). Otherwise the plugin uses a password saved on its own settings page (`dsh-remote-codex/ssh-password`) or the local SSH key/agent. The plugin's settings password is kept in DSH's credential store, never written to `cordis.patch.yml` and never echoed back to the page.

The settings API routes are registered on the DSH Web server (`/dsh-remote-codex/*`) and on the Desktop `/api` carrier, protected by DSH's normal browser authentication.

## Known limitations

- The automatic Remote Codex selection requires a workspace whose root has `.dsh-remote-meta.json`. Without a remote workspace, only the explicit `remote_codex` tool can reach a host configured on the settings page.
- The model catalog mirrors the remote Codex CLI (`codex debug models`). It is discovered when the plugin loads and refreshed in the background; a remote Codex version without that command falls back to its configured model or a synthetic Codex entry.
- Remote Codex's internal command/file tool activity is not shown as DSH tool cards; only reasoning and assistant messages are streamed back.
- Automatic selection is applied when a top-level agent is created/resumed (subagent sessions are not touched). A manually selected model stays in effect for that live session; the next resume/new agent selects Remote Codex again.
- If the remote Codex account is rate-limited/out of quota, the error appears in the conversation as a model error.

## Development

Plain JavaScript, no build step. Host: `index.js` (plugin entry, model auto-selection, tool, API), `codex-bridge.js` (DSH LLM adapter and Codex JSONL bridge), `remote-models.js` (remote Codex model catalog discovery and cache), `remote-context.js` (workspace/machine resolution and CLI discovery), `remote-ssh.js` (OpenSSH transport, streaming and askpass), `codex-threads.js` (thread mapping), `host-config.js` (settings/credential helpers). Client: `client.js` (settings page only). Bundle row: `cordis.patch.yml`; plugin metadata: `locale/*.json`.

## License

MIT





