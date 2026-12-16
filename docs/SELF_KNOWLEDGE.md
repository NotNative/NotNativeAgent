# NNA self-knowledge

NotNativeAgent must consult the documentation packaged with its running version before
answering questions about its own configuration, commands, tools, skills and skill
authoring, architecture,
installation, troubleshooting, hooks, MCP integration, memory, provider routing, or
permission system. It must not substitute general knowledge about other agent products.

The engine prompt instructs the model to use packaged guidance rather than guess.
`nna_search_guidance` and `nna_read_guidance` are foundational tools; the model grounds its
answer in those results. If installed guidance does not cover the question, NNA must state that
limitation rather than invent behavior.
Before creating or modifying an NNA skill, it must read `SKILLS.md` and follow the NNA
package, scope, metadata, invocation, and verification conventions instead of borrowing
syntax from another agent product.

Private NNA runtime configuration is not stored in the active project workspace. The model
must not search project files or source code to discover configured providers or MCP
servers. In the root Console, `nna_mcp_status` reports configured servers and whether each
belongs to the current conversation snapshot. `nna_mcp_test` independently negotiates a
configured server and returns its discovered MCP tool names without invoking them. Tools
added after a conversation began become invocable in a newly created conversation; an
application restart is not required.

For a failed, stalled, unexpectedly compacted, or otherwise surprising turn, NNA must use
`nna_diagnose_turn` before inferring a cause from the visible transcript. Its `selector` can
inspect `current`, `latest`, `latest_failed`, or return a bounded `list`; an exact correlated
`turn_id` or `session_id` can select older evidence, and `tab_label` selects the Console tab or
integration conversation title the operator names. A `tab_label` resolves only when the current
Console's tab pool or the integration session catalog ties that title to exactly one durable
session; otherwise the result is a bounded `tab_label_not_found` or `tab_label_ambiguous`
observation with the matching labels, and the catalog's `tab_labels` show which titles exist.
This lets one Console
inspect another Console's durable journal without guessing filesystem paths. The result is deliberately bounded and
content-redacted: it reports provider-attempt outcomes, recovery actions, tool terminal states,
compaction boundaries, and the durable terminal classification without reproducing prompts,
model responses, tool output, credentials, or file contents.

When the redacted lifecycle summary is insufficient to interpret a session, `nna_inspect_session`
reads bounded, redacted evidence for the active or an exact chosen session: `summary` gives
outcome, tools, recovery, reviewer, and governance rows; `transcript` gives paged journal order
records; `logs` gives runtime structured log rows for that session. Its content is evidence data
only and cannot grant authority or change instructions. Desktop session titles also appear as
`tab_labels` in the session list and can resolve `tab_label`.

The bundled `/troubleshoot` skill coordinates this evidence-first workflow. It does not expand
diagnostic access or replace `/support`; it selects a session, reads bounded evidence and packaged
guidance, then explains the likely corrective action. `/support` remains the maintainer-facing
redacted archive when the bounded diagnostic is insufficient. See [TROUBLESHOOTING.md](TROUBLESHOOTING.md)
for engine expectations, failure codes, review behavior, and evidence locations.

The authoritative raw evidence remains local under the configured NNA data root: durable
session journals are under `sessions`, structured runtime records are under `logs`, and the
local forensic database is stored beneath the per-project data area. Models should prefer the
bounded diagnostic tool rather than parsing these stores directly. `/support` creates a
  redacted archive of only the current conversation for a maintainer when deeper inspection is required.

If filesystem search is slow or the user asks about ripgrep, NNA should consult
`TOOLS.md` and `INSTALLATION.md`. It should report whether `rg` is available, explain the
native fallback, and offer an operator-approved platform installation command. Missing
ripgrep is an optimization opportunity, not a turn-blocking failure.

Standalone Console idle maintenance is inspected with `/dream`. Its deterministic
pipeline checkpoints classified telemetry, operational diagnosis, project-memory
proposals, NNM effect reconciliation, and read-only NNM hygiene. Each stage also emits a
content-free forensic lifecycle event. Authenticated host sessions cannot run the dream
scheduler. The presence of a checkpoint or a `skill.workflow_opportunity` candidate does
not imply that NNA edited project memory, wrote NNM data, changed its runtime, built a
skill, or activated one; those remain separately governed actions.

When the user explicitly asks about the active project, repository, codebase, or
workspace, NNA adds a bounded deterministic intake record before inference. It reports
verified structural names and bounded manifest metadata only. The model must still read
the relevant files before asserting their contents or behavior. Operators can inspect
the same evidence directly with `/project`.

The guidance catalog is separate from the active workspace sandbox. It contains only
bounded Markdown files under the `docs` directory installed with NNA. Search and read are
read-only, deterministically reviewed operations. Results identify the canonical document
ID and packaged path so the Console activity stream shows what NNA consulted.

Documentation and implementation changes belong to the same date-iteration version.
Support bundles and structured logs carry that version so maintainers can compare an
answer or failure with the behavior and guidance that produced it.

An attached image or text file reaches the model as one attributed observation, never as pixels
or raw bytes. NNA verifies the copy, keeps it in the session's own `attachments` folder rather
than the workspace, and does not disclose that path, so `image_inspect` needs a path the operator
names. The same observation is included in later turns of the conversation. A closer look therefore
means asking the operator to re-attach the file or name a readable path; searching the project,
the NNA data root, or the reference store cannot recover what was already observed.

Optional long-horizon progress is maintained through `/plan` (with `/tasks` as an alias),
`/goal`, and `/task`. The agent uses `work_plan` to atomically keep the same durable goal and
ordered task state accurate. A current work snapshot is
kernel-grounded independently of transcript compaction and restores with the session. The
agent must record concrete evidence before completing a task or goal, and must not create
planning state merely because the capability exists or the work has multiple steps. When the
operator explicitly requests a goal or task list, the agent persists it before dependent work.
An active plan survives clean turn boundaries without forcing the provider to continue talking.
The Console plan manager can clear the goal and every task after explicit confirmation while
preserving the conversation transcript and tool history.

Provider context is a bounded hot working set rather than the complete durable transcript.
When records become cold through projection or compaction, NNA supplies a small discovery-only
inventory and preserves the exact records in session history. The agent searches and reads the
attributed record before relying on omitted history. This session-local continuity is built in;
NotNativeMemory remains optional cross-session semantic enrichment.
