# NNA Desktop

NNA Desktop is the local browser surface for NotNativeAgent. One foreground `nna ui`
service owns a loopback HTTP + SSE endpoint, serves the dependency-free UI, and drives the
same `SessionEngine`, reviewer, journals, and provider configuration used by the Console.

## Start

```sh
nna ui
nna ui --port 4310 --no-open
```

`nna ui` acquires one lock per `~/.nna` data root, prints the loopback URL with its
per-launch token, and opens the default browser. Opening the URL exchanges the token for an
HTTP-only same-site cookie and a CSRF token. All API and SSE traffic stays on loopback and
validates `Host`, `Origin`, CSRF header, and JSON content type for mutations.

## Layout

- **Left sidebar** - global **New session** (`Ctrl+N`) and collapsible section headers
  with dropdown arrows. **Active** holds project chats until they are marked complete;
  **Chats** holds projectless chats (header `+` starts a projectless draft); **Projects**
  groups folders (header `+` adds and trusts a local folder) and files completed project
  chats under their project; **Archive** restores archived sessions and **Recently deleted**
  sessions. Each session appears in exactly one section: project chats stay in Active until
  the check action marks them complete, which moves them to their project group; projectless
  chats stay in Chats with completed ones at the bottom. Opening a completed project chat
  does not move it back to Active; only its hover **Track as in work** (eye) action does.
  Rename, fork, compact,
  revert/unrevert, archive, and delete live in the session menu.
- **Center** — the new-session landing, chat transcript, Trajectory view, and Context view.
  The header holds Chat / Trajectory / Context tabs, a session Context summary popover, and
  the workspace panel toggle.
- **New session** — creates a durable draft before the first message. Choose destination
  (`Chats` or a trusted project), attachments, provider/model, review posture (Prompt,
  Auto-review, or Unattended), and an optional durable goal. The draft stays in the sidebar
  and its destination can change until the first prompt is sent.
- **Transcript** — user bubbles, a live working card while a turn runs, OpenChamber-style
  activity groups (`explored`, `Ran commands`, `Changed N files +X −Y`), a turn fold above
  the final answer, markdown rendering, and expandable tool rows with arguments, result,
  reviewer detail, inline diffs, and changed-file links.
- **Waiting dock** — one slot above the composer, in priority order: reviewer
  permission/escalation, NNA question, attachment notice. Operator waits have no fixed
  timeout; they end on answer/decline or when the turn is cancelled or invalidated.
- **Composer** — text, steer while running, cancel, `/` skills completion, attachments,
  per-session model selector, and review-posture selector.
- **Right panel** — **Files** (browse, search, read/edit-save, image preview, new file),
  **Changes** (read-only Git working tree vs `HEAD`, per-file unified diff, recent log, and
  NNA-recorded file changes), and **Terminal** (streaming `child_process` shell console;
  PTY is deferred).
- **Settings** — provider profiles and primary route (shared with the Console), model
  discovery/test, appearance (System / Light / Dark, density, reduced motion), trusted
  projects, service status, and MCP readout.

## Data and configuration

All state stays under `~/.nna` (or `NNA_HOME`):

- `desktop/projects.json` — trusted project registry.
- `desktop/sessions.json` — durable session metadata: destination, directory, model,
  review posture, Active/done/archive state, draft state, and lineage.
- `desktop/chats/<sessionId>/` — managed workspaces for projectless chats.
- `desktop/preferences.json` — theme and density.
- `desktop/trash/` — recoverable deleted session metadata and journal copies.
- `desktop/locks/` — single-service lock.
- `config/manifest.json` — shared provider connections, model selections, routes, and
  settings, including sessions' per-session model overrides.
- `sessions/`, `reviewer-ledger/`, `governance-ledger/` — the same durable engine evidence
  used by the Console and TUI.

## Protocol summary

- Auth: `POST /api/auth/exchange`, `GET /api/auth/session`, `GET /api/info`.
- Projects: `GET/POST /api/projects`, `GET/PATCH/DELETE /api/projects/:id`,
  `POST /api/projects/:id/trust`.
- Sessions: `GET/POST /api/sessions`, `GET/PATCH/DELETE /api/sessions/:id`, actions
  `active`, `rename`, `archive`, `unarchive`, `done`, `reopen`, `compact`, `fork`, `revert`,
  `unrevert`; `GET /api/trash`, `POST /api/trash/:id/restore`.
- Conversation: `GET /api/sessions/:id/messages`, `POST .../prompt`, `POST .../steer`,
  `POST .../interrupt`, `POST .../attachments`; waiting decisions at
  `/api/sessions/:id/waiting/:waitingId/{decision,question,decline}`.
- Session data: `/model`, `/posture`, `/work`, `/work/goal`, `/work/tasks`, `/skills`,
  `/context`, `/trajectory`, `/mcp`.
- Workspace: `/files`, `/file`, `/git/diff`, `/git/log`, `/changes`, `/recorded/diff`,
  `/terminals` (create, input, stop, transcript).
- Providers and settings: `/api/providers`, `/api/providers/primary`,
  `/api/providers/:id/{discover,test}`, `/api/settings`, `/api/preferences`.
- Events: `GET /api/events` SSE with monotonic sequence, replay ring, `Last-Event-ID`
  cursor, and `resync` when the cursor falls outside the ring. Event families include
  `session.*`, `engine.output`, `waiting.changed`, `turn.completed`,
  `transcript.invalidated`, `terminal.*`, `config.changed`, `projects.changed`, and
  `preferences.changed`.

The service is authoritative. Each browser window keeps independent selection/view state
and mirrors the canonical session list, transcript events, waiting items, and workspace
results for the shared service.

## Deferred

Desktop shell/native wrapper and tray, Electron, third-party UI extension SDK, worktrees,
session move, Git staging/commit/branch UI, rich editor, PTY, STT, Lead sessions, agent-type
selection, `@` mentions/message editing/queueing, browser preview, hosted remote/RBAC
clients, custom theme packages, and sidebar customization. Extensibility seams remain in the
engine skill/hook/MCP and protocol boundaries.
