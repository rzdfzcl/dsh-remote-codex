# dsh-remote-codex

DeepSeek Harness (DSH) plugin for using **Codex CLI on remote servers as the conversation model**. It is a **standalone** plugin: it does not depend on or read credentials from `dsh-remote`.

## What you get

- **Own Codex servers**: a **Settings → Codex 服务器** page maintains the server list: server name, host, port, username, password or private key path, and remote directory. There is **no timeout or output configuration**.
- **Server → Codex project → sessions**: each server gets a top-level workspace titled with the **server name from the settings page**. Every Codex project becomes one nested workspace under that server, titled with the project name. The project's source folders from the Codex app project settings are the directories of that workspace (the first is the main directory), and sessions attach to the project workspace. There is no extra `Codex` parent level. No local workspace is mixed in.
- **Automatic project discovery**: the plugin reads the Codex app's project list (name and source folders) and keeps one source folder per workspace directory, so a project such as `world-editor` can own `world-editor`, `buildervillager-server`, and a Minecraft version folder together. For Codex builds without `project/list`, it falls back to the remote Codex `config.toml` project entries, one workspace per entry. The server's remote directory is used as the root/fallback; the project workspace runs Codex in its main remote directory.
- **Server Codex glyph**: server workspaces show a transparent-background Codex glyph on the right side of their sidebar row; it is the **server menu trigger**, and DSH's native ellipsis and **+** are hidden on server rows. Project workspaces under a server keep DSH's native folder icon, **+**, and menu, without a Codex glyph. The normal folder/expand icon stays on the left.
- **Add a local project from the server menu**: choose **Add local project** from the server menu, then pick a folder on the machine running DSH and confirm the directory on the server. The plugin uploads the folder over SSH, registers it in the remote Codex config when needed, and creates a project workspace under the server. Project rows keep DSH's native workspace menu, which also gets **Upload local files to server** and **Sync server changes to local** for projects added this way.
- **Git sync for shared repositories**: when a project's local folder and its remote directory are both Git repository roots with a common remote URL, the project row menu shows **Git sync**. For a project added from a local folder this replaces **Upload local files to server** / **Sync server changes to local**; a Codex project workspace also gets **Git sync** when its local clone is found in a DSH local workspace, a local-project mapping, or a same-named sibling directory of either's parent. It commits changes on both sides, merges and pushes through that repository, and updates the other working tree, so the repository itself is the transport.
- **Server-level menu**: clicking the Codex glyph on a server row, or right-clicking the row, opens a server-only menu with **Add local project**, **Refresh project workspaces**, **Test SSH connection**, **Server settings**, and **Copy server info**. DSH's native workspace menu (edit/show in folder/archive all/delete workspace) is not shown for server rows. Codex project workspace rows keep DSH's native workspace menu and add **Refresh sessions**.
- **Workspace Tree grouping**: the plugin switches the sidebar grouping to DSH's native Workspace Tree once when Codex workspaces exist, so the hierarchy appears as server → Codex project → sessions. The grouping can still be changed in View options.
- **Remote Codex mode only in Codex workspaces**: selecting a server or project workspace enters remote Codex mode; ordinary local workspaces keep the normal DSH model and behavior, and a Remote Codex selection is reverted there.
- **Real remote Codex state**:
  - model list from remote `codex debug models` (for example GPT-6.3-Astra, GPT-6.2-Sol, ...);
  - image input from DSH attachments: models whose remote catalog entry reports `image` in `input_modalities` accept pictures, which are uploaded to the server and sent as app-server `localImage` inputs or CLI `--image` arguments;
  - reasoning depth (`low`, `medium`, `high`, ...) from remote model metadata and config, passed as `--effort`;
  - permissions from remote Codex `sandbox_mode` / `approval_policy` mirrored into DSH's permission preset, and changing DSH's permission selector is passed back to Codex;
  - working directory is the project workspace's main remote directory (the first source folder; the configured remote directory for the server workspace and the server-root fallback).
- **Thread continuity** per DSH session (`~/.dsh/remote-codex/threads.json`).
- **Two-way session content sync**: **Refresh sessions** on a project workspace row imports interactive remote Codex threads under that project's source folders into DSH and maps each imported session to the same remote thread. Later refreshes append remote-only turns to the mapped DSH session. Successful app-server turns are tracked by turn ID. Legacy history and CLI fallback also use prompt/reply matching. DSH's own turns continue the mapped thread through the normal Codex bridge. Codex Goals on imported threads are shown with DSH's native GoalBar; continue, pause, edit and clear are sent to the remote Codex app-server that executes the goal.
- **Live quota icon**: the right edge of the sidebar account row shows a single ring for the latest Codex quota: the upper 2/5 of the ring is the 5-hour quota progress and the remaining lower arc is the 7-day quota progress, with a small gap between the two arcs. The center is a diamond, which becomes a gray exclamation when the 5-hour or 7-day quota is used up. An arc whose remaining quota is below 10% turns red; there are no red-dot warnings. Click the ring to see the 5-hour and 7-day remaining quota, each window's reset time, and the data update time. The value updates from the newest account/session snapshot; sessions do not show a separate quota pill.

## Requirements

- DSH `0.3.0-rc.5` or newer (including the `0.4.x` line).
- Local OpenSSH client (`ssh`).
- Codex CLI installed and authenticated on each remote server. On Windows the plugin discovers `codex` on PATH or the installed `OpenAI.Codex` app package (`app\resources\codex.exe`); on POSIX it uses `command -v codex`.
- A Codex build whose app-server supports `thread/list` and `thread/read` for session synchronization (recent Codex builds do). Project discovery still falls back to `config.toml` on older builds.
- `tar` on the machine running DSH and on each remote server for local-project uploads. Windows 10 and later include `tar.exe`; POSIX systems ship `tar`.
- `git` on the machine running DSH and on each remote server, with working non-interactive credentials for the shared repository, to show **Git sync**.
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
2. To add a local folder, choose **Add local project** from the server menu, pick the local folder, adjust the remote directory if needed, and choose **Add project**. The plugin uploads the local files to the server, adds the project to the remote Codex config, and creates the nested project workspace under the server. The project then appears in the sidebar at `<server> → <project> → sessions`.
3. Expand the server workspace and start a new conversation from the project workspace (the **+** on the project workspace row). On the server row, click the Codex glyph (or right-click the row) for the server menu: add a local project, refresh project workspaces, test the SSH connection, open the server settings, or copy the server info. Server rows hide DSH's native ellipsis and **+**. Right-click a Codex project workspace row to choose **Refresh sessions**.
4. The conversation automatically switches to the **Remote Codex** provider with the remote model, reasoning depth and permission preset. Codex runs on the remote server in the project's remote directory.
5. Local workspaces remain normal. Changing DSH's model or permission for a Codex conversation changes what Codex receives; the deployment default is restored to a local model so Codex mode does not leak into local workspaces.
6. A project added from a local folder keeps a local↔remote mapping. Right-click its project row and choose **Upload local files to server** or **Sync server changes to local** to transfer files manually. Both directions overwrite files with the same name; neither deletes files that exist only on the other side. When the local folder and the remote directory are clones of the same Git repository, those two actions are replaced by **Git sync**, which synchronizes both workspaces through the repository instead. Other Codex project rows also show **Git sync** when the plugin finds a matching local clone (a DSH local workspace directory, a mapped local folder, or a same-named folder next to one of them, confirmed by the Git remote URL).

## Synchronize sessions

Use **Refresh project workspaces** on the server menu to refresh the server's project workspaces. Use **Refresh sessions** on a Codex project workspace row's menu to import and synchronize that project's conversations. Imported sessions appear as children of the project workspace row; expand the row to see them. After a successful session refresh the plugin reloads the DSH session list, so a newly imported session appears without a page reload.

- The plugin lists remote Codex threads (including the source kinds hidden from the Codex app's default list) and reads their turns with the Codex app-server. Interactive threads (`cli`, `vscode`, `appServer`, `unknown`) whose `cwd` exactly matches one of the project's source folders are imported into the project's DSH workspace. Guardian/subagent threads, the plugin's own `exec` sessions, threads outside project source folders (including the server root), and threads without visible messages or a verified active turn are skipped. A first turn still running on a reachable server gets a title-only session until a later refresh imports its completed messages.
- Each imported thread becomes a DSH Session with the remote thread's name as its title (or a fallback derived from the first prompt) and its visible user/assistant messages. The DSH Session is mapped to the remote thread in `~/.dsh/remote-codex/threads.json`, so opening it uses Remote Codex mode and sending a new prompt resumes the same Codex thread.
- A later refresh appends remote-only completed/failed turns to the mapped DSH Session. Already mapped DSH sessions continue receiving content even when their thread source is `exec` or their directory is the server root. A live DSH session with an open turn defers appends until a later refresh.
- A turn produced by DSH's own bridge is identified by matching its prompt and visible reply text against DSH's log and is not imported again. This reconciliation handles the cumulative prompts produced by earlier failed bridge turns without duplicating them.
- When the remote thread has a Codex Goal, the plugin shows it in DSH's **native GoalBar** in the session input dock. It does not create a local DSH Goal. Continue, pause, edit and clear are sent to the remote Codex app-server that owns the thread; that server runs the goal rounds; it keeps running when DSH is closed, but a pending approval must be answered in DSH. Remote `active`, `paused` and `complete` map to the same native phases, while `blocked`, `usageLimited` and `budgetLimited` appear as a blocked bar with the remote reason; a completed goal renders nothing, matching the native component. The bar reads a cached remote snapshot that is updated by **Refresh sessions** and by Goal actions. A local DSH Goal created from a remote goal by an earlier plugin version is cleared on the next session sync; other DSH goals are left untouched.
- Only visible text is synchronized. Codex command/file/reasoning/tool activity is not imported, matching the live bridge, and images become a `[图片]` placeholder. Failed/interrupted turns keep their error or interruption state. A new session imports the remote title; later renames of a DSH session are not written to the Codex thread name.
- Synchronization runs only on refresh, not as a background poll. There is no conflict merge when both sides add messages at the same time; refresh again after a turn finishes.

## How it works

The plugin registers a DSH LLM provider (`remote-codex`). Codex workspaces are local placeholder directories under `~/.dsh/codex-workspaces/`: a server workspace names the configured server, and each nested project workspace has one placeholder folder per source folder of its Codex project, each with a marker naming its remote directory. Those folders are the workspace's directory list. They do not mirror remote files. Codex runs over SSH on the remote server in the project's main directory, so edits and commands happen there; DSH's local file tree/terminal will not show the remote files.

Adding a local project keeps the local folder and the server folder as two copies. The marker under the project workspace records the local path and remote path. **Add project** streams a tar archive of the local folder to the server with `tar` over SSH. **Upload local files to server** and **Sync server changes to local** repeat the transfer in either direction. There is no automatic two-way sync; the server copy is what the remote Codex reads and edits, and DSH's local project workspace is not changed until a pull.

If both copies are Git repository roots that point at a common remote repository, the project menu instead offers **Git sync**. The plugin compares the local and remote repository URLs after normalizing protocol, user name, default port and a trailing `.git`, so an https clone and an ssh clone of one repository match. It uses each side's own URL for authentication. When a project was not added from a local folder, the plugin looks for the local clone in DSH local workspace directories, folders already mapped by local projects, and same-named directories next to their parents; the remote URL comparison confirms the match, and a candidate on the same branch is preferred. **Git sync** then commits both working trees, merges the shared branch into each side, pushes, and brings the other side up to date; merge conflicts abort with a clear error and nothing is force-pushed. After a successful sync, the remote-tracking refs of matching remotes (for example `origin/<branch>`) are updated on both sides, so `git status` does not keep reporting a false ahead/behind state. Before reporting success, the plugin checks that both checkouts are clean and point to the same fetched branch tip. If changes arrive during sync, it retries the commit and push cycle once. Persistent changes are reported with the affected checkout and paths. The two checkouts must be on the same branch, and `.gitignore` rules apply, so ignored files are not transferred.

### Ordinary turns

DSH starts or resumes a thread on the detached loopback app-server and submits the selected model, reasoning effort, sandbox and approval policy. Ordinary tasks on the same SSH server share a WebSocket tunnel. Thread ownership probes, Goal observers and image uploads may open additional SSH connections. Uploaded images use temporary remote paths. Codex executes its own tools. The conversation streams text and reasoning summaries. On hosts with DSH session plugin records and conversation events, app-server commands, tools and file changes appear in the native chat tool rows. Command output (last 4,000 characters) and file diffs are saved in the local session log and replayed when reopened. They may contain sensitive information. These records do not enter model messages or run local tools. The CLI fallback also projects command, file, search and MCP events when present in its JSONL stream. Historical imports remain text-only. The input dock checks for approvals and questions every 1.5 seconds.

The plugin records the acknowledged turn ID in the session sync file. On disconnection it tries to reconnect immediately, then after one and three seconds if connecting fails. It resumes the thread and reconciles the matching turn without resending the prompt. Opening a mapped session subscribes to completion events and checks available history. Use **Refresh sessions** to discover other threads or reconcile deferred imports. A lost start acknowledgement is ambiguous. Check the remote thread before submitting again.

Configure the DSH host process and restart it to change these defaults.

| Variable | Default | Effect |
| --- | --- | --- |
| DSH_REMOTE_CODEX_IDLE_MS | 1800000 | Interrupt after 30 minutes without matching turn events, including time spent waiting for approval. Zero disables the limit. |
| DSH_REMOTE_CODEX_TOTAL_MS | 0 | Optional total execution limit in milliseconds. Zero disables the limit. |
| DSH_REMOTE_CODEX_TRANSPORT | unset | Set to `exec` to force the legacy executor for new turns. |

The legacy executor also handles requests without a session ID, initial connection failures and a missing thread start/resume method. It retains the ten-minute CLI timeout. No automatic CLI replay occurs after a turn submission. Closing DSH ends local observation. Continuation depends on the remote app-server, its subscription lifecycle and any pending approvals. This mode provides no durable job queue or workspace isolation.

For session synchronization the plugin calls the remote Codex app-server's `thread/list` and `thread/read` methods. Imported sessions are written through DSH's `sessionData`/`agents` services and attached to the project workspace; later remote turns are appended through the normal session append path. The local placeholder directory is still what DSH records as the session `cwd`; the marker's remote directory is what Codex uses. Codex Goals are read with `thread/goal/get` and cached in the session sync state. Goal actions use `thread/goal/set` and `thread/goal/clear` through a persistent remote app-server; continue also resumes the thread so Codex starts the Goal continuation turn. They are never imported into DSH's local Goal state.

Use the normal composer for follow-up instructions. During a Codex app-server turn started in DSH, the plugin forwards new user messages from both **Steer** and **Queue** to the running turn via `turn/steer`. This includes busy Enter submissions and screenshots on image-capable models. The plugin watches inbox events and checks every 300 ms if an event is missed. It leaves pre-existing queued messages alone and removes new input only after acknowledgement. If the remote rejects an insertion, the message stays in DSH for the next boundary. For an imported session with a running turn on a reachable Codex app-server, the plugin sends text through `turn/steer` after rechecking the turn ID. Use the native DSH stop button for turns started in this chat. To stop a turn started elsewhere, use the client that started it. Image steering is limited to turns started through this plugin.

Goal control and approvals also look for the loaded thread first. For an unloaded thread, Goal control starts a detached headless `codex app-server --listen ws://127.0.0.1:17890` on the remote server if one is not already listening. On Windows it is created through WMI because Codex's official app-server daemon refuses to start from an elevated session; on POSIX it is detached with `nohup`. DSH reaches it through an SSH loopback tunnel for each action and sends JSON-RPC `thread/goal/*` requests. A persistent approval connection also stays attached while a Goal is active; Codex command, file-change and permission approval requests are shown as DSH cards and the user's decision is sent back to the app-server. The app-server owns the thread writer and continues an active Goal server-side, so closing local DSH does not stop the loop, but a pending approval waits for DSH. It is started on demand, not installed as a boot service. It listens only on loopback and runs as the SSH login user.

Ordinary app-server turns use DSH native approval and question services for basic command requests, turn permissions and non-secret questions. The plugin keeps dedicated controls for file changes, extended choices, secret inputs, background Goals and unavailable native services. CLI fallback runs non-interactively with the selected permissions.

## Notes

- The Codex glyph is a transparent glyph derived from the Codex app icon and is shown only on server workspaces as the server menu trigger; project workspaces under a server do not show it.
- The server menu's **Add local project** adds a local project; it does not start a session in the server-level placeholder. Start conversations from the project workspace rows.
- DSH-side edits to a Codex project workspace (title and source-folder list) are written back to the remote Codex project with `project/update`. Only the fields changed in DSH are sent. Removing a source folder removes it from the Codex project, not from disk. A local directory without a remote mapping added in **Edit workspace** stays local and is not added to Codex; add local projects from the server menu's **Add local project…**. Reverse write-back needs a Codex build that supports `project/list` and `project/update`, and it does not merge concurrent edits of the same field.
- Local-project uploads include the folder's contents as they are (including `.git` and installed dependencies) and `tar` streams the whole tree. A project added earlier is not re-uploaded automatically when its local files change.
- The plugin has no timeout or output configuration; internal SSH command limits are fixed.
- Removing a server from the settings page does not delete already-created workspaces or sessions.
- A Codex project (or one of its source folders) removed from the Codex app or remote config has its standalone workspace registration retired on the next sync; its placeholder directory and session logs remain. A project added from a local folder is kept while its workspace marker remains.
- Removing a project workspace's registration does not delete its local folder or the server copy. A project added from a local folder is recreated by sync while its workspace marker remains; remove the marker and the remote Codex project entry, then use **Refresh project workspaces** on the server menu to stop managing it.
- Session synchronization imports only threads whose `cwd` is exactly a project source folder, not a subdirectory. Assistant-only remote turns are imported with a runtime-context placeholder so DSH does not forward them to Codex as a new user prompt. Codex tool activity and generated images are not imported.
- When the shared daemon does not own the thread, Goal control falls back to the plugin server on loopback port 17890. DSH starts it on demand and reaches it through an SSH tunnel; it keeps running and continuing an active Goal after local DSH closes, but it is not installed as a boot service. Do not open the same thread in the desktop Codex app while the headless app-server is executing it: the desktop app and DSH's control cannot both hold the thread writer. If another Codex process holds the writer, Goal actions fail with a clear message until it releases the thread. Use the composer to steer a running turn.
- Codex app-server can record a Goal as active on an idle thread without starting a turn. The plugin compensates by calling `thread/resume` after setting the Goal active; the app-server then starts the continuation turn. New remote Goal turns are imported into the DSH conversation by **Refresh sessions**, while the native GoalBar updates on Goal actions and after a continue.
- While a remote Goal is active, DSH keeps a persistent approval connection to the app-server. Command, file-change and permission approval requests appear as cards above the GoalBar; approving or denying is sent back to the remote thread. DSH must stay running while an approval is pending. If DSH is closed, the Goal waits at the approval; reopening DSH and refreshing the page reconnects and shows the pending request.
- The remote Codex account must have quota; quota/rate-limit errors appear in the conversation as model errors.

## Development

Plain JavaScript, no build step. `index.js` (plugin entry, auto-selection, default/permission sync), `server-config.js` (server list, credentials, nested workspaces), `local-projects.js` (add/upload/download local projects over SSH), `git-sync.js` (detect a shared Git repository and sync both workspaces through it), `remote-projects.js` (remote Codex project and thread discovery), `server-api.js` (settings/test, session-sync and local-project routes), `codex-bridge.js` (DSH LLM adapter and Codex JSONL bridge), `codex-images.js` (temporary remote image upload and cleanup), `codex-sessions.js` (remote session import, reconciliation and append), `codex-approvals.js` (persistent approval channel for remote Codex commands, file changes and permissions), `remote-models.js` (remote model/reasoning/permission catalog), `dsh-sync.js` (DSH permission/default-model synchronization), `remote-context.js` (server/project resolution and CLI discovery), `remote-ssh.js` (OpenSSH transport), `codex-threads.js` (shared thread mapping), `client.js` (server settings page, workspace tree grouping assist, workspace badge, add-local-project dialog). Bundle row: `cordis.patch.yml`; metadata: `locale/*.json`.

## License

MIT
