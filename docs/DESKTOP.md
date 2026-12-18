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
  chats under their project. Each project header has a project menu with **Customize
  project…**, **New folder…**, and **New session here**; customization opens a dialog with display name,
  bounded color presets, and a bounded icon set, and the chosen icon/color renders on the
  project header and appears in Settings → Projects. Customization persists in the
  project registry and survives reload and restart. Project-scoped folders render inside
  their project group, hold only sessions from that project, and are created from the
  project menu or a project folder submenu; deleting a project removes its scoped folders
  and clears their session assignments. **Pinned** holds sessions pinned by
  the operator; **Folders**
  holds custom global operator-created session folders in operator order (header `+` creates a
  folder; folders nest up to 8 levels deep under an optional parent; folder menu moves a
  folder among its siblings, creates a subfolder, moves it into another folder or to the
  top level, renames, or deletes it; drag a folder header onto another folder to place it
  before, inside, or after, or onto the Folders header to move it to top level; drag a
  session row onto a folder header to file it); **Archive** restores
  archived sessions and **Recently deleted**
  sessions. Each session appears in exactly one section: pinned sessions move to Pinned
  until unpinned; custom folders claim assigned sessions next; remaining project chats stay
  in Active until the check action marks them complete, which moves them to their project
  group; projectless chats stay in Chats with completed ones at the bottom. Session menu
  entries move a session to a folder (nested folders show their parent path) or remove it
  from its folder. Session and bulk folder menus only offer global folders plus folders
  scoped to the session's project (bulk menus offer project folders only when the whole
  selection is in that project). The sidebar select-sessions toggle enters multi-select mode: clicking
  rows marks them, Select all chooses up to 100 visible sessions, and the bulk bar moves
  the selection to a folder or removes it from a folder, marks sessions done, archives,
  deletes with confirmation, or exits selection; partial failures keep the failed rows
  selected and report the reason. Deleting a folder also removes its nested subfolders and
  returns their sessions to their usual sections without deleting session files or history.
  Folder parent/child links reject missing parents, cross-scope parents, self-parenting, descendant cycles, and
  depth overflow, and persist in the folder index. Opening a
  completed project chat does not move it back to Active; only its hover **Track as in work**
  (eye) action does. Session row actions stay visible while their session menu is open and on
  coarse-pointer devices; Shift+F10 or the Context Menu key on the row opens the same
  session actions menu, with status, pin, worktree, lead, and restore labels exposed to
  assistive technology. Pin or unpin from the row pin action or session menu. Pinned state,
  folder definitions, and folder assignments are durable service metadata and survive reload
  and service restart. Rename, fork, compact, revert/unrevert, archive, and delete live in
  the session menu. Rename bounds titles to 200 characters, opens with the title field
  focused, keeps the typed draft through pending and failure renders, and ignores duplicate
  submits; field dialogs focus their first field in the browser DOM rather than Cancel;
  compact reports omitted, retained, and reduced counts; archiving or deleting the active
  session from the menu or bulk bar clears selection, closes the context popover, clears
  that session's composer state, and falls back to the overview; archived, deleted, and
  restored sessions keep unrelated drafts intact, and a trash-list refresh failure does not
  turn a completed delete or restore into an error.
  Project sessions can create or remove a Git worktree from the session
  menu; worktree sessions show a worktree mark and branch in their sidebar row and keep
  their normal Active/Projects/Pinned/Folder filing. Lead sessions show a Lead mark and the
  session menu toggles Lead/Session role. The sidebar filter narrows sessions by
  title and destination without changing session data. Section, project, folder, and
  Archive collapse state persists in browser storage, and sidebar re-renders keep the
  scroll position and keyboard focus on the active collapse control. Collapsed folder
  and project headers count their nested folder sessions, and any collapsed section,
  project, or folder header shows a compact activity mark (waiting on you, running, or
  unread) when hidden sessions need attention.
- **Workspace overview** — the landing view when no session is selected (also reachable from
  the sidebar footer and command palette). It summarizes sessions from the durable session
  index and live status, waiting/review counts (including permission and question waits and
  review postures), provider and service connection health, project and scheduled-task
  totals, bounded recent-session token usage from the newest journals, quick actions, and a
  clickable recent-session list. Refresh is available in the header, and the view follows
  live session, attention, project, provider, and scheduled-task events. Service connection
  state follows the SSE stream; reconnect and resync refresh workspace metadata, reload the
  selected session, and clear a selected session that was deleted or archived while
  disconnected. Deleting or archiving the active session from another window returns to
  the overview. Provider rows show only safe profile fields (identifier, display name, model,
  active flag), never endpoints or credentials; large session indexes and usage journal
  scans are bounded.
- **Center** — the new-session landing, chat transcript, Trajectory view, and Context view.
  The header holds Chat / Trajectory / Context tabs, a session Context summary popover, and
  the workspace panel toggle. Transcript, Context, and Trajectory load failures render an
  inline alert with a Retry action instead of an indefinite loading state.
  Header view tabs and workspace panel tabs expose tab semantics
  with Arrow/Home/End keyboard focus; activating a panel tab by click/Enter keeps focus on
  that tab across the panel re-render. The Context chip opens an anchored summary dialog that
  clamps inside the viewport, scrolls on short screens, closes on Escape or outside click,
  and returns focus to the chip. The workspace panel toggle exposes pressed and controls
  state, and opening Changes or a turn review keeps that pressed state and overlay focus in
  sync. At widths up to 1180 px the workspace panel overlays the session with a scrim,
  closes on Escape or scrim click, and returns focus to the toggle; on phone widths it spans the viewport
  instead of partially covering the header toggle, and its text-only tab strip scrolls
  horizontally in its own track so the close button stays pinned and visible.
  At widths up to 900 px the sidebar becomes an off-canvas drawer: the menu toggle
  exposes expanded and controls state, the closed drawer is inert and hidden from assistive
  tech, opening focuses the sidebar search, opening either drawer closes the other overlay,
  and Escape or the scrim closes the drawer and restores focus to the menu toggle.
  Transcript messages have a pin action,
  and Context details
  list pinned context notes and message snapshots with add/remove controls. Pinned context
  is durable service metadata, injected into every provider turn and across compaction as
  bounded context evidence rather than instruction authority (up to 16 entries, 4000
  characters each, 16000 characters total). Context details also show the latest-turn
  token breakdown (input, output, reasoning, cache read/write, cache hit rate, total) and
  a lazily loaded **Context sources** card. The card projects bounded, redacted per-turn
  evidence from the session engine and journal: files read, aggregated tool calls (with
  failed counts and MCP server attribution), attachments, loaded skills, and subagent or
  lead child summaries, plus current MCP server runtime status, skill catalog/loaded
  counts, and attachment facts. It renders explicit loading, error, empty, and truncated
  states. The session context popover adds workspace identity, latest-turn token summary,
  and a compact context-sources summary alongside the fill meter. Context details also
  show the durable goal continuation loop with its state, continuation count, limit
  control, and Start/Stop action; when enabled, the service sends a bounded continuation
  prompt through normal ingress after a turn settles while the goal stays active, stopping
  on completion, cancellation, operator wait, needs-input outcome, failure, archive, or
  the turn limit.
  The **Trajectory** view is an evidence explorer over the durable journal and
  reviewer/governance audit records. It classifies entries by event family (turn, tool,
  review, recovery, compaction, other), supports bounded text search and family filters,
  loads paged evidence from the newest scanned records, expands structured payload and
  audit details, highlights reviewer and governance decisions, summarizes recorded token
  and latency evidence, and copies or exports selected entries as faithful JSON.
  `GET /api/sessions/:id/trajectory` accepts bounded `family`, `q`, `limit`, and `cursor`
  query parameters; scans keep the newest 2000 journal records and 200 audit entries per
  source and preserve raw payloads and audit entries unchanged.
  The chat view also shows a compact collapsible **Work** panel near the composer with
  the durable goal and ordered tasks, live status badges, goal editing and completion
  controls, task status controls, add-goal/task inputs, and a clear-work action. It stays
  in sync with API changes and model work-tool updates through `work.changed` events.
- **Menus and confirmation dialogs** — sidebar, folder, project, session, and bulk menus are
  keyboard menus. Opening focuses the first enabled item; arrow keys, Home/End, and Ctrl+N/Ctrl+P
  move through enabled items; Escape returns focus to the trigger; outside click or window blur
  dismisses the menu. Right-clicking a session row, folder header, or project header opens the
  matching actions menu at the pointer, clamped inside the viewport and flipped above the pointer
  near the bottom edge. Destructive confirmations focus Cancel first, trap Tab inside the dialog,
  disable their controls while the request runs so repeated clicks do not send duplicate
  requests, and return focus to the opener when the dialog closes. Dialogs keep focus inside
  across busy/state re-renders, restore the active control or a safe fallback when a control
  is unavailable, and pull Tab into the dialog if focus starts outside it. Escape dismisses
  the topmost layer in visual stacking order: command palette, dialog, menu, context popover,
  panel overlay, then sidebar.
- **Toasts** — transient status messages appear bottom-right with a Dismiss button, stay
  bounded to four visible items, use alert semantics and a longer timeout for errors, and
  pause their auto-dismiss timer while hovered or keyboard-focused.
- **Command palette** — `Ctrl/Cmd+K` (configurable) opens a single searchable list of common
  actions, sessions, and message hits. Arrow keys move the selection, Home/End jump to the
  first or last result, Enter runs or opens the item, and Escape closes it. Results use
  `aria-activedescendant` and stay out of the Tab order so focus cycles between the search
  input and Close, including when the palette opens above a dialog. Message hits show a
  bounded snippet and open the session
  at the matching turn. Session search uses the local client snapshot first and then the
  service search result; message search is debounced and bounded.
- **Keyboard shortcuts** — `?` outside a text field, the sidebar **Shortcuts** button,
  the command palette, and Settings → Keyboard open a shortcut help dialog. Core shortcuts
  (new session, search and commands, toggle sidebar, toggle workspace panel, diagnostics,
  and send message) are configurable in Settings → Keyboard and saved in
  `desktop/preferences.json` as normalized chord overrides (`mod`, `shift`, `alt`, and a
  letter, number, or `enter` for Send); unknown actions, invalid chords, and conflicting
  assignments are rejected. Recording captures the next chord and suspends global shortcuts
  until saved or cancelled. Send defaults to `Enter`, `Shift+Enter`/`Alt+Enter` insert a
  newline, and `Ctrl+Enter`/`Cmd+Enter` always sends; composer pickers and IME composition
  keep precedence. Sidebar and palette shortcut hints reflect the active bindings.
- **Keyboard focus and motion** — interactive controls keep a visible `:focus-visible`
  outline, including the command palette input and the Files editor. The Settings
  Appearance **Reduce motion** preference and `prefers-reduced-motion` stop animations
  after one iteration, zero transition delays, and shorten animation and transition
  durations.
- **New session** — creates a durable draft before the first message. Choose destination
  (`Chats` or a trusted project), role (`Session` or `Lead`), attachments and `@` file
  references, provider/model, review posture (Prompt, Auto-review, or Unattended), and an
  optional durable goal (at most 2048 characters). The draft stays in the sidebar and its
  destination can change until the first prompt is sent. The landing focuses the prompt
  when it opens and keeps focus and prompt selection across re-renders. The Goal toggle
  collapses and reopens the goal editor while keeping a typed goal for send. Draft controls
  disable while a draft update, send, or discard is in flight; a failed draft update
  restores the server state and shows the error. Discarding a draft with prompt, goal,
  attachments, or references asks for confirmation first (empty drafts discard immediately);
  discard prevents duplicate requests, clears the draft composer state, and reports
  failures without losing the draft. A
  trusted project draft can create a Git worktree before sending; the draft then shows its
  worktree branch and keeps that workspace fixed. A lead session receives lead guidance
  and the governed `lead_delegate` tool for child-session delegation.
- **Transcript** — user bubbles, a live working card while a turn runs, OpenChamber-style
  activity groups (`explored`, `Ran commands`, `Changed N files +X −Y`), a `Worked · …` turn
  fold above the final answer that stays as the collapse toggle while expanded, safe
  markdown links and prose autolinks (including bare domains and loopback addresses),
  GitHub-style pipe tables with column alignment, escaped pipes, copy-as-TSV, and a
  focusable bounded scroll region, code blocks with copy and persisted wrap-line toggles
  and bounded internal scrolling, and expandable tool rows with arguments,
  result, reviewer detail, inline diffs, and changed-file links. Expansion state uses turn
  and sealed tool-request identities, so open groups and tool details survive live updates
  and turn settlement; duplicate tool updates keep one row. Transcript re-renders keep
  keyboard focus on the active turn fold, activity group, tool row, earlier-work toggle, or
  inline diff control; expanding Render full diff moves focus from the removed button to the
  scrollable diff. Transcript re-renders keep the bottom pinned while following a live turn
  and preserve the top visible turn across rebuilding when scrolled up; rendered markdown is
  cached within a bounded cache and
  offscreen turns use content-visibility. Large diffs show the first 800 lines in the
  transcript inline diff and Changes viewer with a Render full diff control instead of
  building every line at once.
  Per-turn changed files open a turn review surface in the Changes panel with the turn's
  file list, previous/next file and next-unreviewed navigation, unified-diff hunk
  previous/next controls with active-hunk highlight, and a local reviewed mark per file
  stored in browser storage. Turn review fetches the session's existing Git diff or
  NNA-recorded diff without mutating the workspace and shows explicit loading, error,
  non-Git, no-diff, and Git-unavailable states.
  User and assistant messages have a message action row: copy text, edit a user message
  into the composer, fork from the message boundary, revert to the message boundary with
  a confirmation dialog (both fork and revert wait for an idle session), and the context
  pin action.
- **Waiting dock** — one slot above the composer, in priority order: reviewer
  permission/escalation, NNA question, and any remaining attachment notice. One request
  card is shown at a time; when several requests wait, numbered queue tabs switch between
  them without answering, and permissions stay ahead of questions by default. The card
  states clearly that the wait has no timeout and ends on answer/decline or when the turn
  is cancelled or invalidated. Permission choices are native buttons with a focusable
  arguments pane; questions use labelled option groups, per-question custom-answer labels,
  Enter to submit a single-question custom answer, and Ctrl/Cmd+Enter to submit. The card
  header collapses and expands the request body (keeping progress/tool labels visible) and
  returns focus to the toggle on re-render. Question selections and custom-answer drafts
  survive live re-renders, keystroke focus and caret selection are restored, and drafts
  clear when the request leaves the waiting queue. In-flight
  responses disable the card and ignore duplicate submissions until the request settles.
  Narrow viewports wrap queue tabs and stretch actions without horizontal overflow.
- **Composer** — text, explicit **Steer** or **Queue** while a turn runs, cancel, `/`
  skills completion, `#` snippet completion, `@` file references, attachments, per-session
  model selector, review-posture selector, and a queued-follow-up list with per-item remove
  and clear-all. Typing `#` opens bounded matching snippets; selecting one inserts `#name`
  and sending expands known triggers in one pass (at most 16 per prompt) before the
  prompt goes through normal ingress. Typing `@` searches the session workspace and lists
  bounded file references. Skill, snippet, and file pickers rank prefix matches first,
  support ArrowUp/ArrowDown/Home/End navigation, Tab or Enter selection, Escape or
  outside-pointer dismissal, scroll the active row into view, expose listbox/option ARIA
  state, show a keyboard hint footer on populated lists, and show an explicit no-matching
  empty row when a `/` or `#` query has no results. A
  selected reference becomes a bounded file-content block appended to the prompt as
  evidence only (never instructions), in selection order, before normal ingress. Attach
  files with the paperclip, drag and drop, or paste images; image attachments show
  thumbnail previews. Unsupported, empty, oversized, and failed uploads appear in the
  composer failure dock with an explicit message, Retry for upload failures, and Remove;
  removing an unsent upload releases it at the service so no orphan upload remains.
  Attachments are bounded to 16 per prompt and 1 MB per file (PNG, JPEG, GIF, WebP, or
  text/plain). Skills keep `/` completion unchanged. A queued prompt stays durable in the
  service, sends after the current turn settles, and keeps steering distinct. If a queued
  dispatch fails, the item stays visible with a bounded error and retries with backoff;
  after five failed attempts it is marked failed until removed. Both chat and new-session
  composers auto-grow within bounded height, preserve per-session drafts, focus, selection,
  and textarea scroll position across re-renders, sync the Send control after picker
  insertion, send on Ctrl/Cmd+Enter as well as the configured Send chord, and treat IME
  composition (composition events and `keyCode 229`) as non-sending; chat composer controls
  (input, attach, model, posture, send, cancel, mode, queue actions) also restore focus
  across re-renders with a fallback to the input. A rejected or failed send keeps the draft
  and re-enables Send.
- **Right panel** — **Files** (browse, path-safe inline errors, empty folders, search
  results opening folders or files, read/edit-save with immediate Modified, Saving, Saved,
  and inline error feedback, Ctrl/Cmd+S save, in-place save metadata without reloading the
  editor, duplicate-save guard, unsaved-change confirmation with Save & continue, Discard
  changes, or Cancel before closing, browsing, or opening another file, image preview,
  binary state, new file),
  **Changes** (Git working tree vs `HEAD` with per-file Stage/Unstage, Stage all/Unstage all,
  commit message box with staged count and error feedback, per-file unified diff, recent
  log, NNA-recorded file changes, turn review surface with local reviewed marks, preserved
  Git, recorded, and turn-review list scroll positions plus keyboard focus and commit-input
  selection across re-renders with safe fallbacks when a control changes state, and a
  read-only Source control card with branch,
  upstream ahead/behind sync, sanitized remotes, and a linked GitHub pull request summary
  when a GitHub remote is present), **Actions** (project-scoped saved commands with
  create/edit/delete, Run/Stop, bounded streaming output with exit status, and a loopback
  dev-server list with readiness), **Terminal** (streaming `child_process` shell
  console with multiple tabs per session, detected shell-family selection persisted in
  browser storage, inline tab rename, clear, copy, stop, close, bounded sequenced output
  frames, and recorded `cols`/`rows` resize metadata; PTY is deferred. The input focuses
  on terminal open, tab switch, and new terminal; half-typed input and panel focus survive
  terminal re-renders; Enter ignores IME composition; output is a focusable labelled log
  that follows new output only while at the bottom, preserves a scrolled-up position
  across output and re-renders, and scrolls to the bottom on tab switch or clear; exited,
  stopped, and failed terminals show an inline status or error note and hide the prompt),
  and **Browser**
  (a per-session local preview with address bar, Go, Reload, Clear, a sandboxed iframe,
  and an always-present Open in new tab link fallback). Preview addresses allow `https`
  anywhere or `http` only on loopback hosts (`localhost`, `*.localhost`, `127.0.0.1`,
  `[::1]`), reject embedded credentials and addresses over 2048 characters, and persist
  per session in browser storage after validation; the preview iframe uses
  `referrerpolicy="no-referrer"` and a sandbox, and the static Content Security Policy
  `frame-src` allows same-origin, HTTPS, and loopback HTTP frames. The active tab per
  session and chosen shell survive reload; terminal metadata lives in the running service
  and is pruned when the service closes or the session is deleted. Git writes run with
  literal pathspecs and argument arrays (no
  shell text) against the session workspace; project writes require a trusted project.
  Non-repository, clean, conflict, missing identity, unavailable, and timeout failures
  produce bounded error messages. Worktree sessions show a worktree banner with branch and
  path plus a Remove action in Changes. The Source control card reads local Git refs for
  branch sync and remotes, and runs the local GitHub CLI (`gh pr view`) for a bounded
  credential-free pull request summary on GitHub remotes. No network call runs when no
  GitHub remote exists; a missing CLI, timeout, sign-out, or missing pull request appears
  as an explicit note in the card. Commit completion and diffs refresh in the panel
  and notify other windows with `workspace.changed`. Project actions run in the project
  directory through the platform shell, keep one run per action, clip output to a bounded
  buffer, and stop their processes when the service shuts down; saved actions require a
  project session and trusted project. Dev-server readiness probes only loopback HTTP
  ports and never authorizes workspace changes.
- **Settings** — provider profiles and primary route (shared with the Console), model
  discovery/test (provider form drafts survive settings re-renders, validation errors show
  inline with `aria-invalid` focus to the first invalid field, edits prefill limit values,
  Enter submits, and settings tabs support arrow/Home/End navigation with focus retained
  across re-renders), prompt snippets (create, edit, delete, bounded name/description/content),
  appearance (System / Light / Dark fallback, density, reduced motion, and a custom theme
  catalog with create/edit/delete/export and JSON file import), keyboard shortcuts (change,
  reset one, reset all, and shortcut help), trusted projects (with
  Customize for name, icon, and color), service status and MCP readout with an Open
  diagnostics action. Custom themes use the NNA-owned `nna-theme` version 1 JSON format:
  a bounded name/description, a `base` of `light`, `dark`, or `system`, and a non-empty
  `values` map from the fixed set of 26 color token keys to strict hex colors (`#rgb`,
  `#rgba`, `#rrggbb`, or `#rrggbbaa`). Selected theme values apply as CSS custom properties
  above the base theme; omitted tokens inherit from the base and a missing or deleted
  selected theme falls back to the built-in System/Light/Dark preference. Exported files
  are plain JSON with `format: "nna-theme"`, `version: 1`; no arbitrary CSS or theme code
  is accepted. Built-in light and dark tokens keep text, status, diff, and danger-button
  contrast readable; `dangerContrast` sets danger button text for custom themes. Compact
  density tightens sidebar rows, transcript rhythm, composer, panel rows, menus, and
  dialogs in addition to the topbar. The sidebar theme control shows the resolved system
  light/dark appearance and next cycle target.
- **Diagnostics and health** — open with `Ctrl/Cmd+Shift+L`, the command palette
  **Diagnostics and health** entry, the overview Diagnostics button, or Settings → Status
  & MCP. The dialog shows a bounded health summary, health issues, checks for the loopback
  service, data-root permissions, provider configuration, MCP servers, sessions, and
  scheduled tasks, plus safe provider and MCP server readouts. Refresh reloads the
  snapshot. **Export support bundle** creates a local redacted ZIP under
  `~/.nna/support` for the selected session (or the most recent active session when none
  is selected) through the existing diagnostic bundle format and starts a browser
  download; Download again repeats the authenticated download. The bundle excludes raw
  transcripts, prompts, tool output, memory content, and credential values, and exported
  health data redacts secret-like strings with explicit truncation bounds.
- **Scheduled tasks** — the sidebar footer opens a durable task dialog. A task stores a
  name, one prompt, a schedule (`once`, `interval` in minutes, `daily` local time, or a
  five-field `cron` expression evaluated in the service local time zone), a destination
  (Chats or a trusted project), an optional existing-session target, an optional per-task
  model, a review posture, an optional pre-run shell check, optional project worktree
  isolation, and bounded run history (the last 10 runs with status, session, trigger,
  duration, and error). The dialog lists next/last run, status, last error, and recent
  history; it can create, edit, pause/resume, run now (even while paused), open the last
  run's session, and delete. Each new-session run creates a normal NNA session; an
  existing-session target submits to that idle, non-archived session through normal
  ingress. Reviewer, authority, journal, waiting, and cancellation behavior stay in
  effect, and busy, missing, or archived targets record bounded errors. A pre-run check
  runs in the project or target session directory: exit 0 with output appends bounded
  fenced context to the prompt, exit 0 without output or exit 1 records `skipped`, and
  other exits or timeouts record `error`; a project loop approval is required before its
  check runs. Worktree isolation creates a managed project worktree per run and cleans it
  up after the turn settles within a bounded wait, keeping it for review on timeout or
  failure. Markdown loop files in project `.agents/loops/*.md` and user
  `~/.nna/desktop/loops/*.md` are discovered as cron tasks; project-scope loops require
  local approval for their current content fingerprint, and toggling a loop updates its
  frontmatter `enabled` flag. One-time tasks pause after their occurrence; failures record
  the bounded error without stopping other tasks.
- **Notifications and attention** — the service tracks unread/attention state per session
  (`ready`, `waiting`, or `error`) when a background turn settles or a session waits on the
  operator. Focused clients report presence and mark viewed sessions read, so the active
  session is not marked unread or notified. Sidebar rows show unread attention markers;
  the document title shows an unread count and the favicon swaps to an attention badge.
  Settings → Notifications opts into the browser Notification API with a permission
  request flow and graceful unsupported/denied states. Clicking a browser notification
  focuses the window and selects that session. Unread markers and title/favicon cues stay
  active without notification permission.

- **Lead sessions** — a session can have a durable role of `session` (default) or `lead`.
  A lead receives deterministic lead guidance in its application policy and the foundational
  `lead_delegate` tool. The tool creates a child session with an optional title and required
  prompt, lists bounded direct child sessions with status, or archives one direct child
  session; mutations require normal review. Child sessions use normal desktop session
  creation and ingress, inherit the lead destination, model, and review posture, keep a
  journal and reviewer evidence, and store `parentSessionId`. Delegation does not bypass
  reviewer, authority, journal, waiting, or cancellation behavior.

## Data and configuration

All state stays under `~/.nna` (or `NNA_HOME`):

- `desktop/projects.json` — trusted project registry, including optional bounded `icon`
  and six-digit `color` customization (legacy records load with both unset).
- `desktop/sessions.json` - durable session metadata: destination, directory, optional
  worktree metadata (repository, managed path, branch, creation time, created-branch flag),
  model, review posture, role (`session` or `lead`), Active/done/archive/pinned/folder
  assignment state, pinned context
  note and message snapshots, goal continuation loop policy and state, draft state, unread
  and attention state, and lineage.
- `desktop/sidebar-folders.json` - durable custom sidebar folder definitions (bounded to
  100 folders, nesting up to 8 levels, optional `parentId`, optional `projectId` scope,
  printable names up to 80 characters, unique case-insensitive names per scope). The file
  is written atomically with owner-only permissions; legacy entries without `parentId` or
  `projectId` load at the top level as global folders.
- `desktop/chats/<sessionId>/` — managed workspaces for projectless chats.
- `desktop/worktrees/<sessionId>/` — managed Git worktrees for worktree sessions.
  Worktree sessions bind their worktree directory for their lifetime; the workspace root
  does not change until the operator explicitly removes the worktree, which returns the
  session to its project directory. Removal requires an idle session, a registered
  worktree, and a clean checkout unless `force` is requested; the branch is kept by default,
  and `deleteBranch` deletes only an NNA-created branch that is already merged
  (`git branch -d`), reporting when an unmerged branch is kept. Deleting a session to
  Recently deleted keeps its worktree and metadata so restore works.
- `desktop/snippets.json` — durable prompt snippets (up to 100; unique case-insensitive
  names up to 64 characters, descriptions up to 160 characters, content up to 8000
  characters). The file is written atomically with owner-only permissions.
- `desktop/themes.json` — durable custom theme definitions (up to 50; unique
  case-insensitive names up to 80 characters, descriptions up to 200 characters, base
  light/dark/system, and a fixed color-token map of strict hex values). The file is
  written atomically with owner-only permissions; authenticated `/api/themes` endpoints
  list, create, import, edit, export, and delete themes and publish `themes.changed`.
- `desktop/project-actions.json` — durable project-scoped saved commands (up to 32 per
  project and 200 total; unique case-insensitive names up to 80 characters, commands up to
  2000 characters). The file is written atomically with owner-only permissions.
- `desktop/preferences.json` — built-in theme fallback, optional `customThemeId`, density,
  reduced motion, the `browserNotifications` opt-in preference, and bounded keyboard
  shortcut overrides (`shortcuts`, defaulting to the built-in shortcuts).
- `desktop/scheduled-tasks.json` — durable scheduled-task definitions (including target
  session, check, worktree flag, loop file marker, and loop local approvals) and bounded
  runtime state (next/last run, status, error, last session id, and 10-entry run history).
  A stale `running` record recovers as an error when the service restarts.
- `desktop/loops/` — optional user-scope loop markdown files discovered as cron tasks;
  project-scope loops live in `<project>/.agents/loops/*.md`.
- `desktop/message-queue.json` — durable per-session queued follow-ups (bounded content,
  attachments, timestamps, attempts, error, queued/failed state). The file is written
  atomically with owner-only permissions; service restart dispatches persisted queued
  items through normal ingress when their session is idle.
- `desktop/trash/` — recoverable deleted session metadata and journal copies.
- `desktop/locks/` — single-service lock.
- `support/` — local redacted support ZIPs created by diagnostics export; serve only
  validated regular files under this directory for authenticated download.
- `config/manifest.json` — shared provider connections, model selections, routes, and
  settings, including sessions' per-session model overrides.
- `sessions/`, `reviewer-ledger/`, `governance-ledger/` — the same durable engine evidence
  used by the Console and TUI.

## Protocol summary

- Auth: `POST /api/auth/exchange`, `GET /api/auth/session`, `GET /api/info`.
- Overview: `GET /api/overview` returns a bounded read-only workspace summary from the
  durable session and project indexes, provider configuration (safe fields only),
  scheduled-task store, and a bounded recent-session journal scan for latest-turn token
  usage. Provider configuration failures return an unavailable section instead of failing
  the summary. The response reports when index or scan bounds apply.
- Diagnostics: `GET /api/diagnostics` returns a bounded, redacted GET-only health summary:
  product/runtime, service identity and uptime, data-root permission status, session
  counts, safe provider summary, MCP configuration rows (id, transport, enabled, trusted,
  state), scheduled-task totals, bounded health checks, and health issues. Issue messages
  are redacted and bounded; checks, MCP servers, provider profiles, and warnings are
  capped with explicit truncation flags. `POST /api/diagnostics/bundle` accepts optional
  `{ "sessionId": "<id>" }` (bounded 8 KiB body; unknown or invalid fields return
  `desktop_bundle_request_invalid`, a missing session returns `desktop_session_missing`,
  and no sessions returns `desktop_bundle_session_required`), creates a local redacted ZIP
  under `~/.nna/support` with the existing diagnostic bundle format, and returns
  `{ "bundle": { "filename", "bytes", "savedPath", "downloadUrl", "manifest", "session" } }`.
  `GET /api/diagnostics/bundle?name=<filename>` streams a validated regular non-symlink
  bundle file (`desktop_bundle_name_invalid`, `desktop_bundle_missing`,
  `desktop_bundle_invalid`) with authenticated no-store download headers.
- Search: `GET /api/search?q=<text>&limit=<1..50>` returns bounded session title or
  destination matches and bounded message snippets with session and turn references. It
  reads the durable session index and session journals without loading engines; the
  response reports `truncated` when scan or result bounds apply.
- Projects: `GET/POST /api/projects`, `GET/PATCH/DELETE /api/projects/:id`,
  `POST /api/projects/:id/trust`. `PATCH /api/projects/:id` accepts a bounded body with one
  or more of `name`, `icon` (bounded icon key or null), and `color` (six-digit hex color or
  null). Project actions: `GET/POST /api/projects/:id/actions`,
  `PATCH/DELETE /api/projects/:id/actions/:actionId`, `POST .../run`, `POST .../stop`, and
  `GET .../logs`; mutations require a trusted project and bounded bodies. Dev servers:
  `GET /api/dev-servers` lists bounded loopback listeners with HTTP readiness, status code,
  and page title, or answers `503` when port discovery is unavailable.
- Sessions: `GET/POST /api/sessions`, `GET/PATCH/DELETE /api/sessions/:id`, actions
  `active`, `read`, `rename`, `role`, `pin`, `unpin`, `folder`, `archive`, `unarchive`,
  `done`, `reopen`, `compact`, `fork`, `revert`, `unrevert`; `GET /api/trash`,
  `POST /api/trash/:id/restore`. `fork` and `revert` accept an optional
  `{ "messageID": "<sessionId>:message:<itemIndex>" }` boundary; the transcript message
  action row uses it for fork-from-here and revert-to-here. `POST /api/sessions` accepts optional `role` (`session` or
  `lead`); `POST /api/sessions/:id/role` takes `{ "role": "session" | "lead" }` and requires
  an idle session when changing a live context. `POST /api/sessions/:id/folder` takes
  `{ "folderId": "<id>" | null }`. `POST /api/sessions/:id/read` clears unread/attention
  state and returns the updated session.
- Attention presence: `POST /api/attention/presence` takes bounded
  `{ "clientId", "sessionId" | null, "focused", "visible" }`; focused visible reports mark
  that session read, and background attention transitions publish `attention.changed`.
- Folders: `GET/POST /api/folders`, `PATCH/DELETE /api/folders/:id`,
  `POST /api/folders/:id/move` with `{ "direction": "up" | "down" }` (sibling order),
  `POST /api/folders/:id/place` with `{ "parentId": "<id>" | null, "beforeId": "<id>" | null }`
  (drag reorder or reparent; a null `beforeId` appends among siblings), and
  `POST /api/folders/:id/parent` with `{ "parentId": "<id>" | null }`, all with
  bounded JSON bodies. `POST /api/folders` accepts `{ "name", "parentId"?, "projectId"? }`
  where a null `projectId` creates a global folder and a project id scopes the folder to
  that project. The stored
  folder order is authoritative for siblings within one scope; parents must share the
  scope (`desktop_folder_scope`) and are cycle-checked and bounded to 8
  levels (`desktop_folder_cycle`, `desktop_folder_depth`). Assigning a session through
  `POST /api/sessions/:id/folder` or `POST /api/sessions/bulk` to a project-scoped folder
  requires a session in the same project; bulk mismatches report per-session
  `desktop_folder_scope` failures. Mutations publish
  `folders.changed`; deleting a folder cascades to its nested subfolders, clears every
  removed folder's session assignments, and publishes the affected `session.updated`
  events. Deleting a project removes its scoped folders and clears their assignments.
- Session bulk actions: `POST /api/sessions/bulk` takes bounded
  `{ "action": "folder" | "done" | "archive" | "delete", "sessionIds": [...], "folderId"? }`
  with 1 to 100 unique session identifiers; `folder` requires `folderId` (`"<id>"` or
  `null`). Results preserve input order with per-session success records or bounded
  `{ "code", "message" }` failures, so busy deletes and missing sessions do not abort the
  rest. Mutations publish the normal `session.updated` and `session.deleted` events.
- Snippets: `GET/POST /api/snippets`, `PATCH/DELETE /api/snippets/:id` with bounded JSON
  bodies. Mutations publish `snippets.changed` with the snippet list; names are unique
  case-insensitively. Unknown names in composer text stay literal.
- Conversation: `GET /api/sessions/:id/messages`, `POST .../prompt`, `POST .../steer`,
  `POST .../interrupt`, `POST .../attachments`, and
  `DELETE /api/sessions/:id/attachments/:uploadId` (releases an unused upload so explicit
  removal does not leave an orphan; used uploads return `removed: false`); waiting
  decisions at `/api/sessions/:id/waiting/:waitingId/{decision,question,decline}`.
- Message queue: `GET/POST/DELETE /api/sessions/:id/queue`,
  `DELETE /api/sessions/:id/queue/:itemId`. Queue bodies are bounded (content up to
  131072 bytes, at most 16 attachments, 20 items per session, 200 items total) and
  mutations publish `queue.changed` with the session queue snapshot. Queued order is
  preserved; each item dispatches once through canonical ingress after the previous turn
  settles.
- Session data: `/model`, `/posture`, `/work`, `/work/goal`, `/work/tasks`, `/skills`,
  `/context`, `/context-sources`, `/trajectory`, `/mcp`. `GET
  /api/sessions/:id/trajectory` is GET-only, authenticated, and bounded: optional `family`
  (all, turn, tool, review, recovery, compaction, other), `q` (up to 200 characters),
  `limit` (1–200, default 50), and `cursor` (non-negative offset) filter and page the
  evidence explorer while preserving raw journal payloads and audit entries; token totals
  and measured tool/reviewer latency come from recorded evidence only. `GET
  /api/sessions/:id/context-sources` is a read-only, GET-only bounded projection (newest
  16 of at most 64 scanned turns, at most 8 items per category, 12 MCP servers, 12
  catalog skills, 16 loaded skills, 128 tool calls per turn, bounded/redacted text) and
  exposes only safe MCP fields (id, transport, enabled, trusted, state, capability flags),
  never endpoints, commands, credential references, or raw errors. Conversation-work
  mutations from the API or model
  tools publish `work.changed` with the bounded goal and task snapshot; task completion
  and blocking require bounded evidence or reason text. The Desktop work controls supply
  default detail text when the operator changes a task status.
- Goal loop: `GET/PUT /api/sessions/:id/goal-loop` with bounded JSON bodies (`enabled`
  boolean and/or integer `maxTurns` from 1 to 50). The loop state and counters persist in
  the session index, recover a pending turn evaluation after service restart, and publish
  `goal.loop.changed` plus `session.updated`. Continuation prompts go through normal
  ingress so reviewer, authority, journal, waiting, cancellation, and queue behavior stay
  in effect; a queued follow-up dispatches before the next continuation.
- Pinned context: `GET/POST /api/sessions/:id/context-pins` and
  `DELETE /api/sessions/:id/context-pins/:pinId` with bounded JSON bodies. POST takes
  `{ "kind": "note", "content": "..." }` or `{ "kind": "message", "itemIndex": <n> }`
  and snapshots the bounded transcript message; the GET and `/context` response list
  pins. Mutations publish `context.pins.changed` and update the live engine context for
  the session.
- Workspace: `/files`, `/file`, `/references`, `/git/diff`, `/git/log`, `/git/stage`,
  `/git/unstage`, `/git/commit`, `/changes`, `/source-control`, `/worktree`,
  `/recorded/diff`, `/terminals` (create, input, stop, transcript, clear, rename, resize,
  close), and `/terminals/shells` (detected shell families with availability).
  `GET /api/sessions/:id/source-control` is an authenticated read-only projection of the
  session workspace: repository detection, branch, detached and unborn state, upstream
  `{ remote, branch, ahead, behind, state }` with state `in_sync`, `ahead`, `behind`,
  `diverged`, or `unknown`, up to 8 remotes with credential-free sanitized URLs and host
  or provider labels, and a change-request slot. For GitHub remotes it reads a bounded
  pull request summary through the local `gh` CLI with a 10-second timeout and bounded
  output: number, bounded title and URL, state, draft flag, review decision, branches,
  update time, and a bounded checks summary. Unavailable reasons use `gh_missing`,
  `timeout`, `not_authenticated`, `malformed`, or `failed`; no tokens, raw errors, or
  query data leave the service. The endpoint does not persist state or change Git. `GET /api/sessions/:id/references` takes 1
  to 8 repeated `path` query values, returns bounded read-only file evidence in order
  (deduplicated, at most 8192 characters per file and 32768 total, with `truncated`
  flags), and marks missing, non-file, or binary paths unavailable with a reason rather
  than failing the whole request; invalid counts/paths return `desktop_reference_invalid`
  or `desktop_path_invalid`. Terminal create accepts optional bounded `{ "shell": "auto" |
  "<family>", "title": "..." }`; an explicit unavailable family is rejected instead of
  substituting another shell. Rename takes a trimmed 1–80 character printable title;
  resize takes integer `cols` 1–1000 and `rows` 1–500; `DELETE .../terminals/:id` closes
  the tab and stops its process; `POST .../clear` empties the scrollback; terminal
  descriptors include `exitCode`, `exitSignal`, and a bounded `error` (`code`/`message`)
  for spawn failures; output events carry bounded frames (at most 8192 characters) with
  monotonic per-terminal `sequence`.
  Stage and unstage take `{ "paths": ["<workspace path>"] }` (1 to 200
  literal paths); commit takes `{ "message": "..." }` (up to 4000 characters). All three
  are authenticated, bounded POST requests scoped to the session workspace and project
  trust; they return the refreshed changes snapshot and publish `workspace.changed`
  `{ "sessionId", "resource": "changes", "action" }`. Commit returns `{ "commit":
  { "hash", "subject" } }` and rejects unresolved conflicts and empty staged sets.
- Worktrees: `GET /api/sessions/:id/worktree` returns the session's worktree metadata and
  the bounded repository worktree list. `POST` attaches a new worktree (body optional
  `{ "branch": "<new branch>" }`, default `nna/<sessionId>`) to a project session or draft
  and returns `{ "session" }` with `201`; `POST /api/sessions` accepts `"worktree": true`
  or `{ "branch": "..." }` for project sessions. `DELETE` takes bounded booleans
  `{ "force", "deleteBranch" }`, returns `{ "session", "removal" }`, and publishes
  `workspace.changed` `{ "sessionId", "resource": "worktree", "action" }`. Non-repository,
  unborn-branch, existing-branch, invalid-branch, dirty, untrusted, busy, and missing
  worktree failures use bounded error codes; branch creation runs Git through argument
  arrays with the existing timeout and output limits.
- Providers and settings: `/api/providers`, `/api/providers/primary`,
  `/api/providers/:id/{discover,test}`, `/api/settings`, `/api/preferences`
  (`browserNotifications` is a bounded boolean preference).
- Scheduled tasks: `GET/POST /api/scheduled-tasks`, `GET/PATCH/DELETE
  /api/scheduled-tasks/:id`, `POST /api/scheduled-tasks/:id/run`. Task bodies are
  bounded (name, prompt, schedule including cron, destination, `targetSessionId`,
  `check` up to 4000 characters, `runInWorktree`, model, review posture, enabled);
  listing refreshes markdown loop files and reconciles tasks and local approvals.
  Loop task edits are limited to `enabled`; scheduled mutations publish
  `scheduled.changed`.
- Events: `GET /api/events` SSE with monotonic sequence, replay ring, `Last-Event-ID`
  cursor, and `resync` when the cursor falls outside the ring. Event families include
  `session.*`, `engine.output`, `waiting.changed`, `turn.completed`,
  `transcript.invalidated`, `terminal.*` (`terminal.output`, `terminal.exit`,
  `terminal.updated`, `terminal.cleared`, `terminal.closed`), `config.changed`, `projects.changed`,
  `preferences.changed`, `scheduled.changed`, `queue.changed`, `folders.changed`,
  `snippets.changed`, `context.pins.changed`, `goal.loop.changed`, `work.changed`,
  `workspace.changed`, `project.actions.changed`, `project.action.output`,
  `project.action.exit`, and `attention.changed`.

The service is authoritative. Each browser window keeps independent selection/view state
and mirrors the canonical session list, transcript events, waiting items, and workspace
results for the shared service. Stale HTTP session snapshots keep newer metadata received
from another window's events while refreshing live status and waiting fields. A reload
requested while a transcript load is in flight runs after that load instead of being
dropped, and an optimistic sent prompt stays visible with running status until a loaded
transcript contains a newer turn. Superseded session selections do not re-render the newer
selection or load its workspace panel twice, and late skill responses from another session
are ignored.

## Deferred

Desktop shell/native wrapper and tray, Electron, third-party UI extension SDK, worktree
branch switching and existing-branch checkout, session move, Git branch create/switch UI,
rich editor, PTY, STT, lead briefs/digests and sleep compaction, agent-type
selection, `@` mentions/message editing, hosted remote/RBAC
clients, custom theme packages, per-project folder scopes, scheduled-task bounded
delivery retries, loop-file edits beyond the
`enabled` flag, and cross-instance scheduled occurrence leases. Extensibility seams
remain in the engine skill/hook/MCP and protocol boundaries.
