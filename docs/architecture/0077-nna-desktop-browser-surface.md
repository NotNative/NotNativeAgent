# Architecture decision 0077: NNA Desktop browser surface

Status: accepted.

## Decision

NNA Desktop is the local browser surface for NotNativeAgent, started by `nna ui`. It is a
fresh implementation under `src/desktop/` and does not restore the retired NND packages
from [ADR 0075](0075-desktop-gui-surface-retirement.md).

- One foreground service per `~/.nna` data root owns a loopback HTTP/1.1 + SSE endpoint,
  serves dependency-free static UI assets, and enforces per-launch token exchange,
  same-site cookie credentials, CSRF, JSON content type, and strict loopback `Host` and
  `Origin` checks.
- The service wraps `SessionEngine` and `CanonicalIngress` directly with a session registry
  that loads engines lazily from the durable journal and evicts idle engines. Multiple
  browser windows attach to the same engine through one event stream; each client keeps
  independent selected-session and view state.
- Durable desktop metadata lives under `~/.nna/desktop/`: trusted projects (with optional
  bounded icon and six-digit color customization), session index
  (destination, directory, optional worktree metadata, model, review posture,
  Active/done/archive/pinned/folder assignment, pinned context, goal continuation
  policy/state/draft state), custom sidebar folder definitions, prompt snippet
  definitions, projectless chat roots, preferences, durable scheduled-task records,
  durable bounded per-session queued follow-up messages, recoverable trash, and the
  service lock.
  Provider configuration stays in the shared `~/.nna/config/manifest.json` used by the
  Console.
- Custom sidebar folders are durable service-owned definitions with unique bounded names
  per scope and optional parent links bounded to 8 levels with missing-parent, cross-scope,
  and cycle rejection; sibling order follows stored folder order within a scope. A folder
  optionally belongs to one project (`projectId`, legacy folders are global). Sessions keep
  one optional folder assignment in the session index; global folders may hold any
  session, while project-scoped folders accept only sessions from the same project and
  render inside their project group. Folders render as collapsible nested sidebar sections
  after Pinned, and deleting a folder cascades to its nested subfolders and clears every
  removed folder's assignments without deleting sessions or history; deleting a project
  removes its project-scoped folders and clears their assignments. Sidebar drag and drop
  places folders before, inside, or after another folder in the same scope (or at top
  level) through the durable placement endpoint, and drops session rows onto compatible
  folder headers to file them. Multi-select bulk actions post bounded session identifier
  lists to one authenticated endpoint that applies folder, done, archive, or delete per
  session and reports ordered per-session failures without aborting the batch. Service
  endpoints enforce loopback auth, CSRF, Host/Origin, bounded bodies, and publish
  `folders.changed`, `session.updated`, and `session.deleted` events.
- Project appearance customization lives in the trusted project registry as optional
  bounded icon keys and six-digit colors. Authenticated bounded `PATCH /api/projects/:id`
  updates name, icon, and color together or separately, publishes `projects.changed`, and
  rejects unsupported icons or malformed colors. Sidebar project menus and Settings project
  rows open the customize dialog; the chosen icon and color render in sidebar headings and
  the Settings project list.
- An in-process scheduler fires due scheduled tasks through the same session creation and
  canonical ingress paths as operator prompts. A scheduled run creates a normal session or
  targets an existing idle session; reviewer, journal, waiting, and cancellation stay
  unchanged, and failures are bounded and recorded on the task record. Schedules support
  once, interval, daily local time, and five-field cron expressions. Optional pre-run shell
  checks are bounded and fail closed; optional project worktree isolation creates a managed
  worktree and cleans it up after turn settlement within a bounded wait. Markdown loop
  files supply cron tasks, and project-scope loops require local approval for their current
  content fingerprint. Run history is bounded to the last 10 entries.
- The service owns a durable message queue per session. The composer offers explicit
  Steer and Queue modes while a turn runs; the queue dispatches one follow-up item through
  canonical ingress after the turn settles, keeps ordering, persists items across service
  restarts, bounds content/items/attempts, and publishes `queue.changed` projections.
- Every session owns its provider/model selection and review posture. Sessions are durable
  before the first prompt; a projectless chat receives a managed workspace under the chats
  root.
- Operator waits are indefinite. `InteractivePermissionBroker` accepts `timeoutMs: null`
  and reports a null expiry; `QuestionBroker` already waits without a timeout. Desktop
  surfaces count as interactive for reviewer escalation and tool governance.
- Tool results and transcripts expose structured metadata (activity phase, changed paths,
  per-file line stats, result status, reviewer outcome) so the UI derives grouped activity
  and turn folds without parsing prose.
- The UI is vanilla ES modules and CSS with theme values as CSS custom properties
  (System/Light/Dark plus durable custom color-token themes), OpenChamber-like layout
  and interaction grammar, and no runtime dependency. Custom themes are bounded service
  metadata in `~/.nna/desktop/themes.json` using the NNA-owned `nna-theme` version 1
  JSON format (fixed color token keys and strict hex values only, no CSS text); the
  authenticated `/api/themes` catalog endpoints publish `themes.changed`, and
  `preferences.customThemeId` selects the active theme with built-in fallback when the
  theme is missing or deleted. Keyboard shortcut overrides are bounded preference metadata:
  core actions (new session, command palette, sidebar and workspace-panel toggles,
  diagnostics, and composer send) map to normalized modifier chords validated for known
  action IDs, grammar, and unique assignments; `?` and the sidebar, palette, and Settings
  entries open shortcut help, and Settings → Keyboard records, resets, and persists
  overrides. Global shortcuts keep textarea/IME precedence and pickers handle keys before
  the configurable send binding.
- Prompt snippets are durable service-owned definitions with bounded names,
  descriptions, content, and count. Authenticated snippet endpoints publish
  `snippets.changed`; both composers offer `#` completion without changing `/` skill
  completion, and sending expands known triggers once as bounded prompt text before
  normal ingress. Expansion does not change reviewer, journal, authority, or waiting
  behavior.
- Both composers accept drag/drop and clipboard image paste into bounded attachment
  uploads with preview chips and a retry/remove failure dock. `DELETE
  /api/sessions/:id/attachments/:uploadId` releases unsent uploads without orphan state.
  The `@` file picker searches the session workspace through `/files?search`, inserts
  references as visible chips, and appends a bounded `<file>` evidence block from the
  authenticated read-only `/api/sessions/:id/references` endpoint to the prompt before
  normal ingress; file content stays non-authoritative evidence.
- Workspace Git writes are bounded authenticated service endpoints scoped to the session
  workspace and trusted project metadata. Stage, unstage, and commit run Git through
  argument arrays with literal pathspecs, validated path/message bounds, and a timeout;
  they return the refreshed changes snapshot and publish `workspace.changed`. The Changes
  panel exposes per-file and bulk stage/unstage controls plus a commit box, refreshes open
  diffs, and surfaces non-repository, clean, conflict, identity, unavailable, and timeout
  failures without changing reviewer, journal, or authority behavior.
- Project sessions may bind a managed Git worktree under `~/.nna/desktop/worktrees/<sessionId>`
  on a new branch created from repository HEAD. Session metadata stores the repository,
  worktree path, branch, creation time, and created-branch flag; the session workspace
  directory stays fixed to that worktree until explicit removal returns it to the project
  directory. Authenticated bounded `/api/sessions/:id/worktree` endpoints create, list, and
  remove worktrees through argument-array Git calls with the existing timeout/output bounds
  and trust check. Removal requires an idle session and clean checkout unless forced; Git
  branches are kept unless an NNA-created branch is merged and deletion is requested.
  Sidebar rows, the new-session landing, and the Changes panel show worktree state without
  changing destination or sidebar section rules.
- Global search is a bounded read-only service projection over the durable session index
  and session journals. It matches session titles and destinations, returns bounded message
  snippets with session and turn references, and does not load engines or change authority.
  The sidebar filters sessions locally; the `Ctrl/Cmd+K` command palette navigates commands,
  sessions, and message hits with keyboard controls.
- Pinned context notes and transcript-message snapshots are durable per-session metadata
  owned by the desktop service. Authenticated bounded `/api/sessions/:id/context-pins`
  endpoints add/remove entries and publish `context.pins.changed`; the live engine receives
  the same bounded list and context construction injects it on every turn and compaction as
  non-authoritative context evidence. Pinned snapshots survive restart and compaction, and
  Context details plus transcript pin actions expose the mandatory context to operators.
- Project actions are durable project-scoped saved shell commands stored under
  `~/.nna/desktop/project-actions.json`. Authenticated bounded project action endpoints
  create, update, delete, run, stop, and read bounded logs for saved actions; runs execute
  in the project directory through the platform shell, keep one active run per action,
  stream bounded output events, and stop child processes on service shutdown. Service
  reads for loopback dev servers list bounded listening ports and probe HTTP readiness
  and page titles; discovery does not authorize workspace mutations.
- Desktop attention state is durable per-session metadata (`unread` plus bounded `ready`,
  `waiting`, or `error` attention records) owned by the service. Focused visible clients
  report bounded presence and mark viewed sessions read, so the active session is not
  marked unread. Authenticated `POST /api/attention/presence` and
  `POST /api/sessions/:id/read` endpoints publish `session.updated` and
  `attention.changed`. Clients render unread sidebar markers, a tab title count, and an
  attention favicon; the persisted `browserNotifications` preference opts into the
  browser Notification API with graceful unsupported/denied permission handling, and a
  notification click focuses the window and selects the session.
- Desktop sessions have a durable role, `session` or `lead`. A lead session receives
  deterministic lead guidance in its application policy and installs a governed
  `lead_delegate` tool for creating, listing, and archiving direct child sessions. Child
  sessions are created through normal desktop session creation and submit their task
  through normal canonical ingress, inherit the lead destination, model, and review
  posture, record `parentSessionId`, and keep reviewer, journal, authority, waiting, and
  cancellation behavior. Authenticated bounded `POST /api/sessions/:id/role` and the create
  body `role` field persist role changes; the client offers Lead creation and a session
  menu toggle plus Lead markers.
- The workspace overview is a bounded read-only projection over durable desktop indexes
  and recent session journals, exposed by authenticated `GET /api/overview`. It reports
  session active/waiting/review counts, live attention counts, provider and service
  connection health with safe profile fields only, project and scheduled-task totals, and
  latest-turn token usage from a bounded recent-session scan without loading engines or
  changing authority. Provider configuration failures degrade to an unavailable section.
  The client renders the overview when no session is selected, exposes it from the sidebar
  footer and command palette, and refreshes it on relevant live events.
- Each session has an opt-in durable goal continuation loop owned by the desktop service.
  When enabled, a settled turn with an active durable `ConversationWork` goal sends one
  bounded continuation prompt through normal ingress while the turn budget allows. The
  loop stops and records a reason on goal completion/block/clear, cancellation, failure,
  needs-input outcome, operator waiting, queued message precedence, archive, or the turn
  limit. Authenticated bounded `GET/PUT /api/sessions/:id/goal-loop` endpoints mutate the
  policy, `goal.loop.changed` projects state to clients, and a bounded restart recovery
  re-evaluates a pending persisted turn without bypassing normal governance or journals.
- Context details include a lazily loaded, bounded, redacted read projection from the
  authenticated GET-only `/api/sessions/:id/context-sources` endpoint. It derives per-turn
  files read, aggregated tool calls with failed counts and MCP server attribution,
  attachments, loaded skills, and subagent or lead-child summaries from engine/journal
  transcript evidence, plus current safe MCP server state, skill catalog/loaded counts,
  and attachment facts. No endpoint, command, credential reference, or raw error leaves the
  service; per-turn context, sources, and lists carry explicit truncation flags. Context
  details also render a latest-turn token breakdown, and the context popover adds
  workspace identity, latest token summary, and a compact sources summary while loading
  only on demand. Sources remain non-authoritative evidence.
- The Trajectory view is a bounded evidence explorer over the durable session journal and
  reviewer/governance audit snapshots, exposed by authenticated GET-only
  `/api/sessions/:id/trajectory`. Event families classify journal record types and audit
  entries; bounded `family`, `q`, `limit`, and `cursor` query parameters filter and page
  the newest 2000 scanned journal records and 200 audit entries per source. The endpoint
  preserves raw journal payloads and audit entries unchanged, returns token and measured
  latency totals from recorded evidence only, and marks review decisions for client
  highlighting. The client renders loading, error, empty, and load-more states plus
  selection, clipboard copy, and faithful JSON export; trajectory evidence remains
  non-authoritative.
- Desktop diagnostics are bounded, redacted read projections exposed by authenticated
  `GET /api/diagnostics`, and support bundle export reuses the core `DiagnosticBundle`
  and data-permission health checks. `POST /api/diagnostics/bundle` creates a local
  redacted ZIP under `~/.nna/support` for the selected or most recent active session;
  `GET /api/diagnostics/bundle?name=<filename>` validates the strict filename and streams
  only regular non-symlink files from the support directory. The `Ctrl/Cmd+Shift+L`
  diagnostics dialog shows service, provider, MCP, session, and scheduled health with
  checks and bounded issues, and triggers/redownloads the bundle; no raw transcript,
  prompt, tool, memory, or credential content enters the health summary.
- Transcript message actions reuse the existing idle-only session `fork` and `revert`
  endpoints with a positional message boundary (`sessionId:message:itemIndex`), so forks
  and reverts keep the same journal, authority, and idle checks as the session menu. Copy,
  edit-in-composer, and markdown code-block copy are client conveniences without service
  state.
- Per-turn changed-file review opens from transcript changed-file pills and the turn
  Review action in the Changes panel. It lists only the turn's changed files, steps
  previous/next and next-unreviewed, parses unified diffs into hunks for previous/next hunk
  navigation with active-hunk highlight, and stores local reviewed marks per
  session/turn/path in browser storage (bounded; never service or authority state). Diffs
  come from existing GET `/git/diff` and `/recorded/diff` endpoints without workspace
  mutation; non-repository, Git-missing/timeout, no-diff, loading, and error states are
  explicit. `GET /git/diff` now also reports `unavailableReason` (`git_missing` or
  `git_timeout`) instead of conflating unavailable Git with a non-repository workspace.
- The Changes panel includes a read-only source-control status card backed by
  authenticated GET-only `/api/sessions/:id/source-control`. Local Git refs report the
  branch, upstream ahead/behind/diverged sync, and bounded credential-free remotes. A
  GitHub remote optionally reads a bounded pull request summary through the local `gh`
  CLI with a timeout, sanitized URL, bounded check counts, and explicit unavailable,
  disconnected, and empty states. The projection never mutates Git or persists state.
- The Browser workspace panel previews loopback or HTTPS pages in a sandboxed iframe with
  a per-session address persisted in browser storage. The client validates addresses
  (HTTPS anywhere, HTTP only on `localhost`, `*.localhost`, `127.0.0.1`, or `[::1]`, no
  embedded credentials, at most 2048 characters) and always keeps an Open in new tab link
  as fallback; the static asset Content Security Policy allows only same-origin, HTTPS,
  and those same loopback HTTP `frame-src` targets. The preview remains presentation state
  and does not authorize workspace or session mutations.

## Compatibility

- The existing Console, headless host, OpenCode compatibility surface, NNO integration
  child, and their wire contracts are unchanged.
- Service API is versioned as protocol `1` under `/api/*`; auth token rotates each service
  start. Error responses use `{ "error": { "code", "message", "retryable" } }`.
- Old installed-GUI state remains retired; `nna desktop` is not reintroduced.
- Session records without worktree metadata load with `worktree: null`; managed worktree
  metadata is validated when the session index loads or updates.

## Consequences

- New `src/desktop/{service,client}` modules add HTTP/SSE, session hosting, workspace
  endpoints, and the browser UI.
- `src/permission-broker.js` supports no-deadline pending requests while preserving its
  bounded default for other surfaces.
- `src/reviewer.js` and `src/tools/governor.js` treat the `desktop` engine surface as
  interactive for escalation and operator permission requests.
- Operator documentation lives in [DESKTOP.md](../DESKTOP.md).
