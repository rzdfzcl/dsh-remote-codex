# dsh-remote-codex

DeepSeek Harness (DSH) plugin for using **Codex CLI on remote servers as the conversation model**. It is a **standalone** plugin: it does not depend on or read credentials from `dsh-remote`.

## What you get

- **Own Codex servers**: a **Settings → Codex 服务器** page maintains the server list: server name, host, port, username, and password or private key path. There is **no server-wide remote directory, timeout or output configuration**.
- **Server → Codex project → sessions**: each server gets a top-level workspace titled with the **server name from the settings page**. Every Codex project becomes one nested workspace under that server, titled with the project name. The project's source folders from the Codex app project settings are the directories of that workspace (the first is the main directory), and sessions attach to the project workspace. There is no extra `Codex` parent level. No local workspace is mixed in.
- **Automatic project discovery**: the plugin reads the Codex app's project list (name and source folders) and keeps one source folder per workspace directory, so a project such as `world-editor` can own `world-editor`, `buildervillager-server`, and a Minecraft version folder together. For Codex builds without `project/list`, it falls back to the remote Codex `config.toml` project entries, one workspace per entry. No server-wide remote directory needs to be configured: each project workspace runs Codex in its own main remote project directory.
- **Server Codex glyph**: server workspaces show a transparent-background Codex glyph on the right side of their sidebar row; it is the **server menu trigger**, and DSH's native ellipsis and **+** are hidden on server rows. Project workspaces under a server keep DSH's native folder icon, **+**, and menu, without a Codex glyph. The normal folder/expand icon stays on the left.
- **Add workspace** opens a Local / Remote dialog. Local workspaces use their original folders on the DSH host; the permission dropdown at the right side of the local path chooses whether the selected server may access that folder live (Read only, Read/write, Full access; several levels may be selected and the highest applies; Local only adds an ordinary local workspace). Remote projects use directories on the selected server and show a cloud beside their workspace name.
- **Git sync for shared repositories**: when a project's local folder and its remote directory are both Git repository roots with a common remote URL, the project row menu shows **Git sync**. For legacy mappings this replaces **Sync server changes to local**. A Codex project workspace also gets **Git sync** when its local clone is found in a DSH local workspace, a local-project mapping, or a same-named sibling directory of either's parent. It commits changes on both sides, merges and pushes through that repository, and updates the other working tree, so the repository itself is the transport.
- **Server-level menu**: clicking the Codex glyph on a server row, or right-clicking the row, opens a server-only menu with **Add workspace**, **Refresh project workspaces**, **Test SSH connection**, **Server settings**, and **Copy server info**. DSH's native workspace menu (edit/show in folder/archive all/delete workspace) is not shown for server rows. Codex project workspace rows keep DSH's native workspace menu and add **Refresh sessions**.
- **Workspace Tree grouping**: the plugin switches the sidebar grouping to DSH's native Workspace Tree once when Codex workspaces exist, so the hierarchy appears as server → Codex project → sessions. The grouping can still be changed in View options.
- **Scheduled remote tasks in DSH Automation tasks**: choose a remote Codex project workspace as the task's run location. The plugin prepares the conversation for Remote Codex before each reminder is delivered and fails the delivery when the remote is unavailable. There is no separate Remote tasks settings page; the hosted task panel opens from the project workspace menu and the managed queue stays in the chat task dock.
- **Model routing follows the model and the workspace**: the selected model decides which Agent side runs. A local model runs DSH's local Agent; in a remote project workspace its file, search and shell tools are routed over SSH to the remote project. Remote Codex runs the remote Codex Agent. The workspace kind decides where files live: remote projects stay remote, ordinary local workspaces stay local and reject Remote Codex, and live-mapped local folders accept either model. A new remote project session starts on Remote Codex; a resumed session keeps a local model it already selected.
- **Real remote Codex state**:
  - model list from remote `codex debug models` (for example GPT-6.3-Astra, GPT-6.2-Sol, ...);
  - image input from DSH attachments: direct sessions upload pictures to the server as app-server `localImage` inputs or CLI `--image` arguments. An explicit text-only catalog entry blocks pictures. If input capabilities are missing, remote Codex validates the request;
  - reasoning depth (`low`, `medium`, `high`, ...) from remote model metadata and config, passed as `--effort`;
  - Each new Codex turn, including a turn on a resumed thread, uses the current session in the DSH instance running this plugin. Full access sends `danger-full-access` with approval policy `never`. Interactive approvals go to the user through DSH. Auto uses workspace-write with on-request approval because DSH's local reviewer cannot inspect remote tool calls. Changes take effect on the next turn. Remote defaults apply when DSH session permissions are unavailable.
  - working directory is the project workspace's main remote directory (the first source folder; a server workspace without a project uses the remote user's home directory internally).
- **Thread continuity** per DSH session (`~/.dsh/remote-codex/threads.json`).
- **Two-way session content sync**: **Refresh sessions** on a project workspace row imports interactive remote Codex threads under that project's source folders into DSH and maps each imported session to the same remote thread. Later refreshes append remote-only turns to the mapped DSH session. Successful app-server turns are tracked by turn ID. Legacy history and CLI fallback also use prompt/reply matching. DSH's own turns continue the mapped thread through the normal Codex bridge. Codex Goals on imported threads are shown with DSH's native GoalBar; continue, pause, edit and clear are sent to the remote Codex app-server that executes the goal.
- **Live quota icon**: the right edge of the sidebar account row shows a single ring for the latest Codex quota: the upper 2/5 of the ring is the 5-hour quota progress and the remaining lower arc is the 7-day quota progress, with a small gap between the two arcs. The center is a diamond, which becomes a gray exclamation when the 5-hour or 7-day quota is used up. An arc whose remaining quota is below 15% turns red; there are no red-dot warnings. Click the ring to see the 5-hour and 7-day remaining quota, each window's reset time, and the data update time. The value updates from the newest account/session snapshot; sessions do not show a separate quota pill.

## Requirements

- DSH `0.3.0-rc.5` or newer (including the `0.4.x` line). Running a local model in a remote project workspace needs the DSH 0.4 file API; older DSH releases keep Remote Codex only in remote projects.
- Local OpenSSH client (`ssh`).
- Codex CLI installed and authenticated on each remote server. On Windows the plugin discovers `codex` on PATH or the installed `OpenAI.Codex` app package (`app\resources\codex.exe`); on POSIX it uses `command -v codex`.
- A Codex build whose app-server supports `thread/list` and `thread/read` for session synchronization (recent Codex builds do). Project discovery still falls back to `config.toml` on older builds.
- Only legacy downloads require tar on both the DSH host and the server.
- `git` on the machine running DSH and on each remote server, with working non-interactive credentials for the shared repository, to show **Git sync**.
- Node.js on a remote server to run a local model in that server's remote project workspace (the remote file helper and ripgrep search run there). The helper is cached under `~/.dsh-remote-codex/`.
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

Click **Test connection** to check SSH, then **Save**. Saving creates or updates the server workspace and one nested workspace for each project found in the remote Codex `config.toml` (entries under `[projects.'<directory>']`). The server has no remote-directory setting: project workspace directories come from the remote Codex project list, and the remote folder picker starts from the remote user's home directory while still accepting any absolute remote path. If an older version created a shared **Codex** parent workspace, its empty registration is retired automatically. The old single-host plugin configuration is migrated to the first server entry automatically. If the old host matches an ~/.ssh/config Host alias, that alias becomes the server/host name; otherwise the host address is used. You can rename it.

### SSH host keys

The plugin starts OpenSSH with `StrictHostKeyChecking=accept-new`: a host seen for the first time is recorded in the user's `known_hosts`, while a later key change is rejected. When a server has a saved SSH password and its trusted host key no longer matches, the plugin drops that host's stale `known_hosts` entries (OpenSSH keeps the previous file as `known_hosts.old`), retries through the configured password, and lets the retried connection record the key the server presents. This applies to one-shot commands, streaming commands, tunnels, ports and mount transports. Servers without a saved password keep the OpenSSH rejection and do not auto-recover.

Because this trusts a changed host key whenever a password is configured, verify the new fingerprint with the server administrator or cloud console when you did not rebuild the server yourself. A reinstalled or reset server normally changes all of its host keys.

## Use Codex workspaces

1. The sidebar workspace tree shows `<server> → <Codex project> → sessions`, for example `TencentCloud → dsh-remote-codex → sessions`.
2. Choose **Add workspace** from the server menu. Select **Local** or **Remote**, then choose or type the folder path in the address field. For a local folder, the permission dropdown at the right side of the address field selects any live access for this server; leave it at **Local only** for an ordinary local workspace. **Select folder** runs the system folder picker for a local workspace or opens the remote folder browser; review the path and choose **Add workspace** to finish.
3. For a remote project, expand the server workspace and start a new conversation from the project workspace (the **+** on the project workspace row). On the server row, click the Codex glyph (or right-click the row) for the server menu: add a workspace, refresh project workspaces, test the SSH connection, open the server settings, or copy the server info. Server rows hide DSH's native ellipsis and **+**. Right-click a Codex project workspace row to choose **Refresh sessions**.
4. The conversation automatically switches to the **Remote Codex** provider with the remote model, reasoning depth and permission preset. Codex runs on the remote server in the project's remote directory.
5. Local workspaces remain normal. Changing DSH's model or permission for a Codex conversation changes what Codex receives; the deployment default is restored to a local model so Codex mode does not leak into local workspaces. In a remote project workspace, select a local model to run the local DSH Agent with its file, ripgrep search and `pwsh` tools executed on the remote project over SSH. Selecting Remote Codex switches back to the remote Codex Agent. A new session starts on Remote Codex; a resumed session keeps the model you last selected. Remote shell commands require Full access; see **How it works**.
6. Legacy mappings retain **Sync server changes to local**. Downloads overwrite matching files. Shared Git repositories offer explicit **Git sync** instead.

### Automation tasks (scheduled remote tasks)

DSH's native **Automation tasks** (自动化任务) page is the single place to configure scheduled work, including remote tasks. There is no separate **Remote tasks** settings page.

1. Open **Automation tasks → New → Create manually** (or edit an existing task).
2. Under **Run location**, choose a new conversation (reused or per run) and open the **Workspace** selector. Remote servers and their Codex projects are registered as DSH Workspaces, so choose the remote project workspace instead of a local folder.
3. Save the task. Each run creates or reuses a conversation in that project workspace, and the plugin enters Remote Codex mode before the reminder is delivered. The instruction therefore runs through the configured remote Codex server in the project's remote directory with that server's models and permissions. A task already bound to a remote conversation can keep reusing it.
4. If the remote server or model catalog is unavailable, the delivery fails and the task is not marked delivered. The reminder is never sent to a local model or to the local placeholder directory.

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

The plugin registers a DSH LLM provider (`remote-codex`). Each remote workspace uses a placeholder under `~/.dsh/codex-workspaces/` with a marker pointing to its server directory. Remote Codex edits files and runs commands there over SSH. DSH's local terminal and file tree do not mirror the server.

A remote project placeholder is empty on the DSH host. To let a local model work in that project, the plugin installs a small Node helper on the server (`~/.dsh-remote-codex/agent-fs-<hash>.cjs`) and routes the local Agent's file tools (`read`, `write`, `edit`, `apply_patch`, `read_image`, `glob`, `grep`) and `pwsh` commands to the remote project over SSH. The selected model still determines the Agent side; the workspace kind determines where its files are changed. The helper enforces the session's file sandbox on the remote paths: `read-only` rejects mutations, `workspace-write` allows mutations under the remote workspace root, and `danger-full-access` allows any remote path. Local file mutations inside a remote project session are refused, so use a local workspace for local files. For `glob` and `grep`, the plugin uses the server's `rg` when present, otherwise it uploads the DSH-bundled ripgrep binary when the server matches the host platform and architecture. The helper needs Node.js on the server; `~/.dsh-remote-codex/` is its cache there. When a linked plugin reloads through DSH HMR, a new bridge instance replaces or unwraps an earlier instance's service wrappers instead of layering on them, so a previously mapped path cannot keep rewriting host paths such as workspace canonicalization. Plugin-load and stale-wrapper diagnostics are appended to `~/.dsh/remote-codex/agent-bridge.log`.

Remote shell commands cannot be confined by DSH's local sandbox on the server. They therefore run only in **Full access**; in a `read-only` or `workspace-write` session a remote `pwsh` call fails closed with the normal sandbox denial and can be widened through DSH's approval flow. For a read-only or confined workflow, use Remote Codex in the remote project or open the project's local copy as a local workspace. A live local folder mapped to a server keeps its real files on the DSH host and accepts either model.

### Local and remote workspace folders

Adding a workspace does not copy files. Local folders use the native DSH workspace registry and local tools. A remote workspace stores a directory reference on the DSH host. Adding it does not change remote Codex trust settings or create the directory. The remote picker starts at the remote user's home directory and lists up to 500 subdirectories per level. Browse or enter an absolute path. **New folder** creates a directory on the server immediately, even if you later cancel workspace selection. Choose **Select this folder** to put that path in the address field, then choose **Add workspace**.

### Live local folders for remote Codex (experimental)

1. Choose **Add workspace → Local** from the intended server.
2. Select an existing folder on the DSH host, which may differ from your browser device, and choose live access in the permission dropdown at the right side of the address field before choosing **Add workspace**:
   - **Read only**: the server can list and read the folder but cannot create, change, delete or rename anything.
   - **Read/write**: the server can list, read, create and modify files and folders, but cannot delete or rename them.
   - **Full access**: the server can also delete and rename files and folders.
   - The levels may be multi-selected; the highest selected level applies. Leave the dropdown at **Local only** for an ordinary local workspace. An existing local workspace for that path is reused. Start a fresh conversation after changing the binding. Mappings created by earlier plugin versions keep **Full access**.
   - Some editors save by writing a temporary file and renaming it over the target. Such tools need **Full access**; **Read/write** allows direct creation and modification only.
3. DSH keeps the original folder as the native workspace. The remote app-server uses a private mount under the remote user's home directory. The mount must pass a fresh read-back check before the plugin enables project file operations. No public file server, inbound connection to the DSH host or project upload is needed.
4. To revoke access, choose **Disconnect local folder mapping** on the workspace menu or under **Add workspace → Local** on the same server. Removing a sidebar row alone does not revoke access. Stop active work before disconnecting. The original files and workspace remain.

**Requirements.** Use DSH Connection with owner-only fetch access, local OpenSSH, and a server account that can run both Codex app-server and SSHFS in the same mount namespace. Linux needs SSHFS 3, FUSE and permission to mount under the remote user's home directory. Windows support requires WinFsp and SSHFS-Win with directory mounting and binary stdio support. A server that cannot mount or verify the folder will fail setup. Windows and Linux driver compatibility still needs end-to-end verification.

**Access.** The chosen level is enforced by the SFTP bridge that backs the mount: the remote server reaches the folder only through that bridge, so reads, writes and deletions follow the mapping's access level. Only grant access to a trusted host and account: processes able to reach the mount can read the folder, including hidden files, within the chosen level, and authorized changes and deletions affect the originals. Avoid sensitive directories, keep backups, and avoid concurrent edits. The adapter rejects traversal, symbolic links and multiply linked files. It does not provide snapshots, distributed locking or isolation against concurrent local filesystem changes. This is for direct Codex sessions. Hosted, Managed, isolated worktrees and file synchronization are unavailable for the mapped workspace.

**Recovery.** Keep the DSH host online. The private grant is stored under `DSH_HOME/remote-codex/mappings/`, outside the project. After a DSH restart the next message reconnects using the saved endpoint and directory identity. A changed endpoint or replaced folder requires reauthorization. On disconnection inspect the local files and remote turn before retrying. In-flight writes can be partial. The plugin does not replay them.

If a local folder and a remote directory are Git repository roots that point at a common remote repository, the project menu instead offers **Git sync**. The plugin compares the local and remote repository URLs after normalizing protocol, user name, default port and a trailing `.git`, so an https clone and an ssh clone of one repository match. It uses each side's own URL for authentication. When a project was not added from a local folder, the plugin looks for the local clone in DSH local workspace directories, folders already mapped by local projects, and same-named directories next to their parents; the remote URL comparison confirms the match, and a candidate on the same branch is preferred. **Git sync** then commits both working trees, merges the shared branch into each side, pushes, and brings the other side up to date; merge conflicts abort with a clear error and nothing is force-pushed. After a successful sync, the remote-tracking refs of matching remotes (for example `origin/<branch>`) are updated on both sides, so `git status` does not keep reporting a false ahead/behind state. Before reporting success, the plugin checks that both checkouts are clean and point to the same fetched branch tip. If changes arrive during sync, it retries the commit and push cycle once. Persistent changes are reported with the affected checkout and paths. The two checkouts must be on the same branch, and `.gitignore` rules apply, so ignored files are not transferred.

### Isolated tasks

1. Open an existing isolated session. Its working directory stays the same. The message composer no longer offers a checkbox to start an isolated task.
2. Send a message. The remote directory must be a Git repository root with a commit and a writable parent directory. The plugin creates a sibling worktree named `dsh-task-<id>` on branch `dsh/task-<id>` from the remote HEAD when the request leaves the queue. Uncommitted edits, ignored files and local dependencies from the source checkout stay there.
3. Continue in the same session to reuse its branch. The plugin checks the branch before each new execution and stops if a previously verified worktree disappears.
4. Choose **Review changes** (查看变更) to see the branch, path and base commit. The three views show uncommitted edits, changes already committed on the branch, and the combined difference from the base. **Refresh** takes a new snapshot. Diff and preview sections show up to 100,000 characters. Project Git sync still targets the original checkout.

Worktrees share the server account and Git repository. They provide separate checkouts without a security boundary. Session bindings persist under `$DSH_HOME/remote-codex/tasks` (default `~/.dsh/remote-codex/tasks`). The local plugin process queues isolated requests per server, with two concurrent slots by default. Set `DSH_REMOTE_CODEX_TASK_LIMIT` to a positive integer before starting DSH to change this. Queue positions and completion indicators are in memory. Closing DSH can lose queued requests. After a disconnect, check the remote thread before resubmitting.

### Review and deliver an isolated task

Detailed review needs Node.js and Git on the server. The plugin sends the bundled review helper over SSH for each operation. Servers without Node retain the Git-only read-only view. Use this feature with trusted repositories. Git filters and hooks can execute code as the SSH account.

- In **Uncommitted**, click a path to inspect staged and unstaged changes separately or preview an untracked text file. Binary files are labeled. Symlinks, conflicts, unsupported paths and files larger than 32 MiB are excluded from selection.
- **Discard unstaged edits** restores one tracked file from the index after confirmation. It can permanently discard uncommitted work. It does not remove untracked files.
- Check the files to commit, enter a message and review the confirmation. The commit takes each selected file's full working contents, including unstaged edits and selected deletions. Other staged and unstaged edits remain in place. The helper runs Git commit hooks against a detached index and verifies the commit tree before advancing the task branch. A local commit does not publish anything.
- For a GitHub.com origin, **Committed** offers **Push and create PR**. Inspect the full committed history before publishing. This uploads all commits on the branch, including earlier commits. Confirm the repository, branch and SHA. The SSH account needs Git push access and an authenticated GitHub CLI. The helper checks for a matching PR before pushing, pushes only the reviewed commit to the task branch without force, and reuses an existing PR when possible. If a response is lost, refresh before retrying. The session records the returned PR URL and SHA.

Review confirmations expire after 15 minutes or one attempted change. A changed checkout, busy session or unconfirmed remote turn can block the operation. Refresh and inspect the latest state before proceeding. A separate program can still change the repository during an operation. If an SSH connection fails during delivery, check the branch, index and PR before retrying.

Managed sessions save the confirmed GitHub URL and commit SHA locally before syncing them to the original queue turn. Keep the session open or reopen it to retry a pending sync. Retries only copy receipt metadata. They never invoke Git or GitHub CLI. Upgrade the queue script if sync stays pending. **Project tasks** and the browser console show the latest receipt for each turn. The event history retains earlier publications. Anyone with read access to the task can see the repository name, PR URL and SHA. GitHub controls access to the PR itself.

### Hosted tasks through DSH workspace bindings

The [hosted service guide](docs/HOSTED-TASK-SERVICE.md) describes the opt-in workspace menu, encrypted request storage, daemon and SSH forwarding. Enable it with administrator-controlled bindings on the verified DSH Connection release `0.4.0-rc.2`. This feature needs a running remote loopback Codex app-server. The backend checks the workspace marker and resolved SSH target before reading the hosted token.

The removed settings page's two views remain available in place. **Hosted workspace**: the project workspace menu's **托管任务** item opens the same panel in an in-page dialog, including submission, continuation and delivery. **Managed chat**: **Project tasks** in the chat task dock inspects the queue used by managed sessions. If a workspace is reassigned, the old view closes and you can select the new project explicitly. Their receipts and task IDs are independent. Use one submission path per task. The optional managed browser console and hosted daemon both default to loopback port 17891. If running both on the same host, give the console another port, for example `node managed-access.mjs serve 17892`. Keep the two state directories separate. No automatic migration, daemon installation or external publishing occurs.

### Managed remote tasks (experimental)

Use this opt-in mode for text tasks on a trusted SSH account. The worker owns a Codex app-server over stdio for each active task. It opens no network listener. SSH runs a short-lived queue client for each operation. The service runs independently of DSH and requires Node.js with built-in `node:sqlite` (tested locally on Node 26), Git and authenticated Codex on the server.

1. Copy matching versions of `managed-worker.mjs`, `managed-queue.mjs`, `managed-environment.mjs`, `managed-credentials.mjs` and `thread-history.mjs` from `src/managed/` into `~/.dsh-remote-codex/` on the remote account. Include `thread-history.mjs` when upgrading an existing worker. Restrict the directory to that account. Use a local filesystem supporting SQLite WAL and file locks. Confirm that noninteractive SSH can run `node`.
2. Run `node ~/.dsh-remote-codex/managed-worker.mjs` under a user service on Linux or a scheduled task on Windows. Use the same account and Codex home as SSH. On Windows use absolute paths to Node and the script. Set `DSH_CODEX_BIN` to the Codex executable if needed. Set `DSH_REMOTE_CODEX_TASK_LIMIT` in the service environment for the server-wide limit (default 2). Only one worker can own a queue.
3. Set `DSH_REMOTE_CODEX_MANAGED_SERVERS` in the DSH host environment to a comma-separated list of configured server IDs. Restart DSH. In a new project session choose **Managed remotely (text only)**. Choose read-only or workspace-write permissions. Send a prompt and wait for the queue receipt before closing DSH.
4. Reopen the same session to catch up on events and answer command or file-change requests. Use **Cancel** in the task dock to request cancellation after submission. The ordinary chat stop button cannot retract an accepted queue entry. Subsequent messages reuse the thread and branch.
5. Expand **Recent activity** to see the latest 30 items and reported token counts. The plugin reads event pages of up to 100 entries and saves the activity summary and cursor together. Once the remote turn ends it reads the matching turn from Codex history and imports the assistant reply into the idle session. The worker and SSH reader must share the same Codex home. Missing replies are retried while the session is open. **Refresh sessions** remains available for manual reconciliation.
6. Open **Project tasks** in a session on an enabled server. It shows the queue for that synchronized remote project, including jobs submitted by other clients using that SSH account. Expand a row for its branch, baseline, task ID, usage, checks, PR and latest 100 events. **Earlier events** pages backwards without advancing the chat's replay cursor. The list refreshes every ten seconds. An expanded active turn refreshes every five seconds.
7. From the latest activity page, review the exact command or file request and expiry before confirming a decision. **Cancel this turn** also requires confirmation. Controls bind to the expanded task and turn even when a different chat is open. Each worktree retains its task ID across follow-ups. A turn has its own queue receipt. If a response is lost, check the latest activity for the recorded decision or cancellation before trying again. Update the remote queue script together with the plugin to enable these controls.

The worker checks the Git worktree, claims queued jobs in order and clears the queued prompt from the job row before calling `turn/start`. SQLite, filesystem backups and Codex history may retain sensitive data. The event journal contains state and item metadata. Pending approval details can contain commands. There is no per-user isolation within an SSH account. Treat any person with access to that account as a queue administrator.

On restart, a job still preparing can be requeued. A job with an acknowledged turn ID is reconciled against that exact remote turn. An ambiguous submission stays unknown and reserves a slot. Inspect the remote thread before any manual recovery. Starting the worker again never resends an ambiguous prompt. A worker restart can interrupt its stdio child. Only client disconnection leaves the worker untouched. Remote Windows and Linux end-to-end validation is pending. Images, interactive questions, extended permission requests and live steering remain available through ordinary sessions.

For the optional local integration test, set `DSH_TEST_CODEX=1` and run `node --test tests/managed/managed-codex.test.js`. It needs a working `codex` executable and Git. The test creates a temporary Git checkout, fresh Codex home, and loopback Responses fixture. It checks that a separate worker can complete a turn after the submitting client exits and that another Codex process can read the exact reply. It does not verify SSH, a deployed service, or a real model provider.

### Optional browser console

Install `managed-access.mjs` and `managed-console.html` beside the matching worker files. Run the following from that directory as the queue owner. Use the exact absolute project path recorded by the queue. Replace TASK_ID with the stable task ID from **Project tasks**. The literal `project` grants access to all current and future tasks in that project until expiry.

```sh
node managed-access.mjs grant alice viewer "/srv/project" TASK_ID 8
node managed-access.mjs grant bob approver "/srv/project" project 1
node managed-access.mjs list
node managed-access.mjs revoke GRANT_ID
node managed-access.mjs audit
node managed-access.mjs serve 17891
```

The console listens on 127.0.0.1 only. On the client use a trusted encrypted tunnel such as `ssh -N -L 127.0.0.1:17891:127.0.0.1:17891 tunnel-user@host` and open `http://127.0.0.1:17891/`. Use a forwarding-only account restricted to this destination for delegated access. Keep the queue owner's shell, files and credentials private. Do not expose this HTTP service to the network.

Deliver the single displayed key privately. It is a bearer credential. Anyone holding it can act under the assigned name. The database stores its digest. The console keeps the key in page memory and clears it on logout. Revocation is checked on each request. The default grant lasts eight hours, with a maximum of 168 hours. The audit command shows the last 100 issuance, revocation, decision, cancellation and denied-operation records for recognized grants.

Viewers see status, checks, usage and event metadata. Approvers can also inspect pending command details and accept or decline requests. Operators can additionally cancel turns. Approval may permit code execution under the remote account, so grant these roles only to trusted reviewers. Managed approvals expire after 15 minutes by default. Set `DSH_REMOTE_CODEX_APPROVAL_MS` on the worker to an integer from 1 to 86400000. Expired requests are declined, cancelled or returned as errors according to the supported choices. Drain pending approvals before upgrading the worker and queue together.

### Managed environment profiles

Profiles are optional. On the remote host, the SSH account administrator can create `~/.dsh-remote-codex/environments.json`. Use absolute project paths matching the original repositories. Keep the file outside the repository, limit write access, and omit secrets. An example for a trusted project with Node 26.13.0 follows.

```json
{
  "schema": 1,
  "projects": [{
    "project": "/srv/example",
    "version": "ci-1",
    "runtime": "node@26.13.0",
    "trustedHost": true,
    "network": "host",
    "lockfiles": ["package-lock.json"],
    "setup": ["node", "scripts/setup.mjs"],
    "test": ["node", "--test"],
    "timeoutMs": 600000
  }]
}
```

Use an exact Node version matching both the queue client and worker. Host mode runs the listed Node commands directly as the worker account with host networking, including any code the task has changed. It requires explicit trust and a writable task. Only use it with code and contributors you trust. The child receives a limited environment including `PATH`, temporary-directory settings, `CI`, `DSH_TASK_CACHE` and `npm_config_cache`. It can still access files available to the worker account.

For container steps, omit `trustedHost`, use an existing local Docker image pinned by digest (`registry/repository@sha256:<64 lowercase hexadecimal digits>`), and choose `network` of `none` or `setup-only`. The latter allows bridge networking for setup. Tests use no network. The container runs as a nonroot user with a read-only root filesystem, a temporary `/tmp`, and the task worktree and project cache mounted at `/workspace` and `/cache`. Setup can write these mounts. Tests receive both read-only. Set filesystem permissions accordingly. These controls apply to the two commands only. Codex itself runs with its selected sandbox and approval policy. Actual Docker execution still needs deployment validation.

At least one of `setup` or `test` is required. Each is an argument array. Use `lockfiles: []` when there are no lockfiles. Each step defaults to ten minutes. A read-only task accepts only container tests without setup. Profiles and lockfiles are fingerprinted at submission and checked before execution. The cache key includes the project, host platform and architecture, runtime, profile and lockfile contents. Setup runs on each turn and can reuse cached dependencies. Cold and warm refer to the successful setup marker. A changed lockfile after execution invalidates checks until a fresh turn prepares the new environment.

Setup failure stops submission. After a successful Codex turn, a test failure leaves the reply available. **Task environment** shows the last turn's checks in the session and change review, including exit code and duration where available. Later edits may invalidate that result. Step stdout and stderr are discarded. Restarting a worker records unfinished steps as interrupted without replaying them. Inspect the host for leftover processes after an abrupt worker termination.

### Optional step credentials

Only enable this for trusted code. The selected command reads up to 16 KiB of raw bytes from standard input until EOF, including any trailing newline. A command can copy the input to the checkout, cache, logs or network. Avoid sending credentials to repository scripts that a task can modify. Prefer a pinned container image with an administrator-controlled entrypoint and narrowly scoped, short-lived credentials. Processes running under the same OS account can access that account's credential sources. Use separate service accounts or machines across trust boundaries.

Add `"credentials": {"setup":"registry"}` inside the matching project profile to grant one credential to setup. Test access needs its own `test` reference and separately provisioned value. Names start with a lowercase letter followed by up to 47 lowercase letters, digits, underscores or hyphens. The binding includes the absolute project path, stage and name. Never paste a value into the profile. The worker reads the current value at step launch. Missing credentials fail the step. Setup failure prevents the turn from starting. A failed test preserves the completed turn.

- On Windows, run `node managed-credentials.mjs store "C:\src\example" setup registry` as the worker user with a secure producer piping the exact bytes to stdin. Interactive terminal input is rejected. The helper prints the credential ID and stores the encrypted blob under `~/.dsh-remote-codex/credentials/` with [DPAPI CurrentUser](https://learn.microsoft.com/en-us/dotnet/standard/security/how-to-use-data-protection). Restrict the folder ACL to the worker account. Run the same command with fresh input to rotate. Remove the corresponding blob to revoke.
- On Linux, run `node managed-credentials.mjs id /srv/example setup registry` to obtain the ID. Configure [systemd credentials](https://systemd.io/CREDENTIALS/) in the worker service with `LoadCredentialEncrypted=<ID>:/absolute/path/to/encrypted-credential`. Use the printed ID as the credential name when encrypting. Reload the service definition and restart the worker after draining active tasks to apply changes. The worker reads the named file in the service credential directory. Remove the grant from the unit and restart to revoke.

Only configured setup and test steps receive this input. The plugin does not pass the bytes to Codex or include them in command arguments, environment variables, queue records or activity events. Docker receives the input through its interactive stdin pipe. A changed credential value alone does not invalidate cached dependencies. Bump the profile version if rotation should also discard the existing cache key.

### Ordinary turns

DSH starts or resumes a thread on the detached loopback app-server and submits the selected model, reasoning effort, sandbox and approval policy. Ordinary tasks on the same SSH server share a WebSocket tunnel. Thread ownership probes, Goal observers and image uploads may open additional SSH connections. Uploaded images use temporary remote paths. Codex executes its own tools. The conversation places progress messages and reasoning summaries between the tools they accompany. The final answer streams when Codex identifies its phase. For servers without phase markers, the plugin holds the latest message until the next item or turn completion determines its position. On hosts with DSH session plugin records and conversation events, app-server commands, tools and file changes appear in the native chat tool rows. Command output (last 4,000 characters) and file diffs are saved in the local session log and replayed when reopened. They may contain sensitive information. These records do not enter model messages or run local tools. The CLI fallback also projects command, file, search and MCP events when present in its JSONL stream. Historical imports remain text-only. The input dock checks for approvals and questions every 1.5 seconds.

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

If the plugin stops while a remote turn is running, send a text follow-up in the same chat after the plugin restarts. When the active turn matches the pending ID saved by this chat, DSH reconnects to its original server, sends the follow-up once and streams the reply. This requires the app-server transport.

DSH checks the SSH user's listener, executable and CLI version before assigning a new turn to a persistent server. Windows Store installs also need a readable code-mode host with valid executable headers. Linux uses /proc to match the listening socket and detect replaced binaries. The WebSocket initialization version must match the CLI. If an upgrade leaves a stale server behind, DSH starts a replacement on another free loopback port. Existing turns and approvals remain with their original writer. Reconnection looks for that writer without resubmitting the prompt.

After the replacement connects, DSH checks retired servers that it can prove it launched. The observer requires an empty loaded-thread list and idle process diagnostics twice, at least 15 seconds apart. A loaded thread, an offline Goal still held by the process, a pending approval, another client or an inconclusive check blocks retirement. DSH verifies the process start time and the sole observer connection again before requesting exit. It never escalates to a forced kill.

On Windows the WMI launcher records the PID and creation time under `~/.dsh-remote-codex/app-servers`. Only a private console can receive Ctrl+C. Linux checks the launch environment, process start time and socket ownership, then sends SIGTERM through a pidfd. The exit guard also checks persisted Goals in the server's Codex home. An unreadable or ambiguous store blocks exit. Windows retirement requires Node with `node:sqlite` on the host. Linux retirement requires Python 3 with SQLite and pidfd support. Legacy listeners without ownership evidence remain untouched.

While the plugin runs, busy generations are checked again about once a minute. After a restart, the next persistent connection rediscovers retired processes. If all 16 ports are occupied, DSH retries allocation once after confirming an idle process has exited. If none can be retired safely the launcher reports an error. Separately configured hosted workers remain pinned to their configured `appServerPort`.

#### Adopting a retired Windows Store server

Run `node scripts/legacy-server.mjs audit <pid> <port> <ticks>` on the server under its original Windows account. Obtain the UTC creation ticks from `(Get-CimInstance Win32_Process -Filter "ProcessId=<pid>").CreationDate.ToUniversalTime().Ticks`. An audit checks the exact listener, missing Store executable, account, WMI parent event, startup RPC client and unique Codex log process ID. It reads diagnostics without resuming any thread. A matching command line alone is insufficient.

Use `adopt` in place of `audit` to register that generation for monitoring. An adoption receipt is separate from a new-launch receipt. Adoption never sends an exit signal. Use `watch` with the same arguments for a standalone one-minute polling loop. Its latest status is saved beside the receipt as `<port>.<ticks>.adopted.status`. The watcher ends if the original process exits or its identity changes. It is not a boot service.

#### Moving shared history to a replacement server

Run `node scripts/legacy-server.mjs handoff <pid> <port> <ticks>` on the Windows host after adoption. Both generations must use the same Codex home. The tool checks the replacement against its launch receipt, CLI version and live process. It reads the persisted threads on both servers, compares ordered turn IDs, terminal states, history revisions and Goals, and saves a local `.adopted.handoff.json` receipt without prompts or objectives. Records with no durable history block the handoff unless the logs show a prewarm that exited without starting a turn. A missing or rewritten prior turn also blocks it.

This is a read-only handoff. Running work and approvals stay with their original writer. An interrupted turn remains interrupted even if the saved Goal says active. Use the normal explicit Goal controls to continue it. After a disconnect, DSH can recover the exact terminal turn from shared history without resuming an unloaded thread or repeating its input.

The standalone watcher repeats the live comparison before and after the idle grace period. An existing receipt alone cannot release a Goal. A changed Goal, missing destination, outstanding writer lock, pending approval, live SSH tunnel or inaccessible console defers retirement. Time since the last request never authorizes disconnecting an SSH client. The generic plugin monitor defers to the standalone watcher for a recorded handoff.

Opening an imported conversation reads the cached Goal and polls local approval records. An active Goal or a pending turn ID does not authorize DSH to resume the thread. Handle approvals for external turns in the original client. Explicit Goal actions look for the loaded thread first. For an unloaded thread, Goal control can start a detached Codex app-server on a loopback port through SSH. It runs as the SSH login user and is started on demand.

Ordinary app-server turns use DSH native approval and question services for basic command requests, turn permissions and non-secret questions. The plugin keeps dedicated controls for file changes, extended choices, secret inputs, background Goals and unavailable native services. CLI fallback runs non-interactively with the selected permissions.

## Notes

- The Codex glyph is a transparent glyph derived from the Codex app icon and is shown only on server workspaces as the server menu trigger; project workspaces under a server do not show it.
- The server menu opens **Add workspace**. Local workspaces are independent of the server. Only remote project rows carry the cloud badge.
- Deleting a synced project workspace in DSH also removes the corresponding Codex project through `project/delete`. This applies to the whole project, including all its source folders. Files on disk and session logs are retained. If deletion fails, DSH keeps the project hidden and retries on project refresh. For manually added directories and legacy config entries without a project ID, deletion only removes the DSH registration and prevents automatic re-import. Adding the directory manually makes it visible again.
- DSH-side edits to a Codex project workspace (title and source-folder list) are written back to the remote Codex project with `project/update`. Only the fields changed in DSH are sent. Removing a source folder removes it from the Codex project, not from disk. A local directory without a remote mapping added in **Edit workspace** stays local and is not added to Codex. Reverse write-back needs a Codex build that supports `project/list` and `project/update`, and it does not merge concurrent edits of the same field.
- Project folder uploads are disabled, including requests from older clients.
- The plugin has no timeout or output configuration; internal SSH command limits are fixed.
- Removing a server from the settings page does not delete already-created workspaces or sessions.
- A Codex project (or one of its source folders) removed from the Codex app or remote config has its standalone workspace registration retired on the next sync; its placeholder directory and session logs remain. A manually added remote project or a legacy mapping is kept while its workspace marker remains.
- Removing a workspace registration leaves the original files intact. Manually added remote projects can be rediscovered while their workspace markers remain.
- Session synchronization imports only threads whose `cwd` is exactly a project source folder, not a subdirectory. Assistant-only remote turns are imported with a runtime-context placeholder so DSH does not forward them to Codex as a new user prompt. Codex tool activity and generated images are not imported.
- When the shared daemon does not own the thread, Goal control falls back to the plugin server on loopback ports 17890–17905. DSH starts it on demand and reaches it through an SSH tunnel; it keeps running and continuing an active Goal after local DSH closes, but it is not installed as a boot service. Do not open the same thread in the desktop Codex app while the headless app-server is executing it: the desktop app and DSH's control cannot both hold the thread writer. If another Codex process holds the writer, Goal actions fail with a clear message until it releases the thread. Use the composer to steer a running turn.
- Codex app-server can record a Goal as active on an idle thread without starting a turn. The plugin compensates by calling `thread/resume` after setting the Goal active; the app-server then starts the continuation turn. New remote Goal turns are imported into the DSH conversation by **Refresh sessions**, while the native GoalBar updates on Goal actions and after a continue.
- Sending a message through DSH uses its turn connection for approvals. Explicitly continuing a Goal in DSH enables approval cards on the loaded app-server. Keep the dock open for decisions. The subscription expires after a minute without polling. Reopening a conversation after restart does not reclaim a thread. Writer conflicts stop automatic subscription retries. Approval-bridge connections send `thread/unsubscribe` before closing, so an intentionally released thread starts Codex's normal idle-unload countdown instead of waiting for the socket to be dropped.
- The remote Codex account must have quota; quota/rate-limit errors appear in the conversation as model errors.

## Development

The plugin runs directly from JavaScript. DSH loads the host from `index.js` and the web client from `client.js`. The bundle patch stays in `cordis.patch.yml`, translations in `locale/`, and icons in `assets/`.

| Directory | Responsibilities |
| --- | --- |
| `src/server/` | Server settings, credentials, API routes and DSH defaults |
| `src/remote/` | SSH transport, target resolution, model discovery and remote projects |
| `src/projects/` | Workspace registration, legacy downloads and Git synchronization |
| `src/codex/` | Codex adapter, sessions, threads, turns, approvals, images and activity statistics |
| `src/tasks/` | Task workspaces, change review and delivery over SSH |
| `src/schedule/` | DSH Automation task delivery hook that enters Remote Codex mode for remote project workspaces |
| `src/managed/` | Managed queue, worker, credentials, access control and web console |
| `src/hosted/` | Hosted task service, storage and delivery, with DSH integration in `dsh/` and the panel in `ui/` |

Run `npm install` once to install the pinned test dependency (`ssh2@1.17.0`), then `npm test` from the repository root to discover the tests under `tests/`. The repository pins `ssh2` exactly to `1.17.0`: the live-mapping SFTP test drives `ssh2`'s SFTP protocol class directly, and `ssh2` 2.x changed that internal API. Other optional suites (React, `ws`, official DSH packages) skip themselves when those dependencies are absent. Set `DSH_TEST_SSH=1` to also run the tests that start a real loopback SSH server and drive the local OpenSSH client; they need `ssh` and `ssh-keygen` on `PATH`. After changing the hosted browser code, run `node scripts/build-hosted-browser.js` with esbuild 0.25.12 to refresh the embedded bundle in `client.js`. See the [hosted service guide](docs/HOSTED-TASK-SERVICE.md) for smoke tests.

## License

MIT
