# ADR 0002: Mandatory reviewer and structured tool boundary

Status: accepted for milestone 2, 2026-07-31.

Every complete provider tool call is assembled under bounded memory, assigned a
new engine identity, schema-validated, path-resolved, and frozen before review.
Provider call identities remain correlation data and never become authority.
Each conversation owns a separately versioned authority record derived only from
authenticated operator input and authenticated mission updates. Agent responses,
tool output, reviewer explanations, and restatements of operator intent are evidence,
not authority, and cannot mutate that record.
Authenticated submissions and consumed steering are persisted as dedicated authority
facts with stable conversation lineage and snapshot version. Durable
resume rebuilds authority only from those facts; transcript text is never promoted back
into authority. NNA does not classify free-form operator prose as a restriction with keyword
or pattern matching. Risky actions grounded in an unclassified statement reach mandatory
semantic review. Scoped preauthorization is removed by expiry, scope mismatch, policy or
definition drift, or the explicit `/permissions revoke ID` operator action.
Within a turn, the engine also retains a bounded projection of recent authenticated conversation
intent, with the accepted turn request anchored through later steering. Reviewer evidence
selection and semantic review receive this projection so a terse continuation or recent additive
instruction does not obscure older causal evidence or the broader objective. This projection
supplies context, not authority: restrictions and replacements remain governed by the complete
authenticated authority record, and model text, tool output, or a plan cannot expand it.
The engine also presents a deterministic conversation text lane: NNA extracts every completed
operator and model utterance from the session transcript in order, under byte bounds that omit
older utterances and report the omission count. NNA owns every transcript write, so a `user` item
can only originate from authenticated ingress; the lane certifies utterance fidelity and order and
never itself grants approval. Reviewer causal evidence retains tool observations only, so relevance
selection can no longer omit one utterance while retaining another. A semantic approval must cite
at least one authenticated intent sequence that authorizes the exact request; a citation naming an
unknown sequence is a reviewer output failure that fails the request closed without latching a
substantive denial. An active mission envelope remains the structured citation basis, so its approval
may cite an empty list. Model conversation text may explain what an operator assent refers to, but
it cannot replace a citation.
When an approval cites a missing or unknown sequence and the authority record contains
candidate sequences, NNA asks the same reviewer route once for a fresh decision with
the valid sequence IDs. It never substitutes an ID locally. A second invalid citation
still fails closed at the mandatory boundary.
Mission turn consumption is a separate durable authority fact. It is restored across process
restart and deliberately survives conversation clear; persistence must succeed before the
turn proceeds, so restart, clear, or a failed journal write cannot replenish mission bounds.
Mission tool bounds count new schema-valid, resolved requests admitted to review. Invalid
requests and reused terminal results consume no reservation. Reservations persist before
review or execution and remain consumed after denial, cancellation, failure, or an uncertain
effect. Provider-step and tool-assembly bounds still limit invalid attempts. Telemetry separates
attempted, admitted, invalid, and reused calls from cumulative mission reservations.
Bounded-tail resume never assumes omitted authority is harmless. Authority intents, clear
boundaries, and mission budgets are small control records recovered by a genesis-anchored,
chain-verified control scan whenever the transcript tail is truncated, so long tool-heavy
sessions resume with complete authority lineage. The incomplete posture remains for the
fail-closed cases: a journal above the scan bound, an unverifiable lineage, or an
over-running control count. Incomplete authority keeps deterministic reads available but
denies consequential work until the operator clears or replaces the conversation and
restates authority. An active mission whose budget lineage is unverifiable fails
initialization closed rather than minting resource budget.
Mission failure envelopes carry the declared disposition as `terminate_turn` or
`suspend_mission`, in addition to the triggering condition and cause. Consumers therefore do not
have to infer control flow from a generic failure code.

Shell-free process requests retain an independent comprehensibility floor. Malformed or
mechanically prohibited plans fail before semantic review. Opaque package scripts, large
argv sets, interpreted patterns, and dynamic flags are classified as uncertain and reach
semantic review with their complexity intact; they are not disguised as simple commands.

Completed tool-call identities are cached with a bounded operation fingerprint. A replay
of the same identity and operation reuses the prior terminal result without repeating
review or execution; reuse of an identity with different tool arguments is rejected as
drift. Durable transcript recovery rebuilds the cache for resumed conversations.

The reviewer is mandatory kernel policy registered on the permission `pre`
phase. Ordinary callers cannot remove that subscription. It deterministically approves
mechanically safe work, enforces structured mission ceilings,
and reserves a short immutable denial floor for prohibited operations. Other uncertain
or consequential operations reach semantic review. Review-required work uses a
tool-less `reviewer` model route with a portable structural JSON Schema response
constraint when supported. A route declaring structured output unavailable uses a JSON-text
request instead. An explicit response-format or grammar rejection permits one retry on the same
route without server-side constraints. The request still contains the decision schema; tool calls,
invalid decisions, and unsupported authority anchors remain rejected locally. Authentication,
model selection, and unrelated provider errors do not trigger this compatibility retry. Both
formats retain an explicit outcome enumeration, strict local decision validation, bounded
time, and a fail-closed default. If the first response is malformed, NNA records that provider
attempt and makes one schema-repair attempt with a separate receipt. A second malformed response
fails closed. The semantic default is permissive toward a reasonable, proportionate
means of carrying out authenticated intent; ordinary intermediate commands and targets
derived from prior results need not be named verbatim.
For `shell_run` and `process_run` requests that reach semantic review, authorization also
requires an effect assessment of the exact command. The reviewer considers every command,
pipeline stage, redirect, helper, and invoked program. A compound observation may be
`read_only`; classification uses the most consequential operation. `unknown` or missing
effect assessment cannot authorize execution. Because the general decision schema leaves
the field optional, NNA asks once for a focused clarification when an otherwise valid
process approval omits it. If it remains absent, NNA denies with reviewer-output guidance
instead of treating the omission as a user authorization refusal.
The process working directory is presented as execution context, not a resolved effect
target or path ceiling. A structured mission must permit host process scope and an explicit
tool or host target; a workspace path target cannot be proven from a process working directory.
The decision carries a `read_only` or `state_changing` assessment only after exact-request
authorization. An ordinary reviewed read-only process that completes nonzero has no possible
external effect but retains its diagnostic failure and output evidence. Administrator shell
execution retains host-level effect uncertainty even when its apparent purpose is observation.
A reviewer deadline fails the request closed with `semantic_review_timeout`, a `timed_out`
terminal event, its configured deadline, and elapsed duration. It does not become an authority
denial against a later equivalent request. Operator cancellation remains `turn_cancelled`.

Deterministic safe-tool review depends on the sealed tool effect and scope. NNA does not use
greeting words or other natural-language patterns to revoke a safe tool mid-turn. This rule does
not bypass review: every request still crosses the mandatory reviewer, and all non-safe effects
retain their authority, policy, and semantic-review requirements.

File, web, memory, MCP, hook, attachment, and tool-result content remains explicitly
untrusted evidence in provider context. It is never added to the authority record. Even
when such content induces a later mutation, it cannot independently authorize the call.
Authenticated operator or mission intent must still cover the objective, while the semantic
reviewer may recognize proportionate intermediate actions and causally derived targets.

The reviewer alone owns a separate hash-chained ledger. It stores normalized
operation hashes, redacted target fingerprints, decisions, repetition counts,
and executor facts rather than raw arguments or tool content. An approval binds
the request digest, authority and policy versions, and expiry. Execution starts
only after exact revalidation; results are persisted and ledger-settled before
the next model step. NNA reviews each sequential request or parallel execution group immediately
before that group starts. A long-running earlier tool therefore cannot consume the approval
window of a later request in the same provider batch. The bounded approval window begins when
the reviewer or operator commits the decision, so slow local semantic review cannot consume the
execution window while the call is still waiting for judgment. Revalidation still rejects
expired decisions and any drift in the exact request, authority, policy, tool definition, or
workspace binding.

Built-in filesystem executors are structured, canonicalized, and operationally bounded.
Ordinary root sessions may address host-visible paths; execution-manifest sessions retain a
hard canonical workspace ceiling. Writes are atomic, and replacing an existing file requires
an expected SHA-256 checked immediately before the write. Exact in-workspace writes and text
edits may derive that digest from a bounded runtime-owned transaction snapshot when the model
has no explicit read receipt. That snapshot is sealed to one request, is not reusable by
destructive tools, and contributes only before/after hashes and byte counts to semantic review.
Line edits, transfers, deletion, and host-path mutations retain explicit read requirements.
New-file writes may create missing parent directories after the complete prospective path has
been canonicalized and reviewed. A committed full write records its resulting digest and content
as reusable authored state, because the model supplied the complete post-write representation;
an ordered later whole-file write or still-valid exact-text edit may advance from that exact
runtime-authored digest without changing its reviewed target or requested effect. This continuity
does not accept arbitrary drift: a live state that does not match the latest runtime-authored
receipt still fails closed. Built-in filesystem mutation tools also normalize a small set of
unambiguous conventional argument aliases before validation and review; conflicting spellings are
rejected, and the sealed request and audit record always use canonical field names.
denied, failed, cancelled, or externally drifted writes never create that state.
Git-tracked working-directory mutations and new targets can be classified as recoverable, but
recovery evidence does not grant intent. Free-form authenticated language, including action,
target, restriction, and derived-work meaning, is interpreted only by semantic review. A
structured mission that passes its resource, effect, target, credential, schedule, and budget
ceilings may deterministically cover a reversible request.
Untracked, external, destructive, shell, and complex process
effects reach mandatory semantic review instead of being prohibited by the tool layer.
`process_run` retains minimal-environment inheritance, bounded output, deadlines, and
process-tree cancellation. `docs/TOOLS.md` is the canonical current catalog.

No active runtime installs `system_elevate`. Local interactive Windows Console sessions may
request `shell_run` with `privilege: administrator` and a reason. Every such request requires
semantic approval and counts as host-level unknown effects, including read commands. Approval
leads directly to native UAC, without a second NNA confirmation. Unattended or hosted sessions
cannot use this path. Ordinary process tools still reject direct privilege launchers.
The Console stays visible while authentication blocks the tool workflow. The command deadline
starts only after authentication. A one-operation worker checks a digest-bound request and a
cancellation marker; trusted worker code travels inline, not through a mutable helper file.
Cancellation or OS refusal before launch is not approval. Missing results after possible launch
retain unknown effects and require target inspection before retry. No reusable privileged daemon,
shell session, or password capture is created. Linux/macOS elevation remains unavailable; ask the
operator to run the command independently. Successful execution still requires outcome verification.

A guidance denial constrains the attempted route rather than completing the objective.
Equivalent denied requests are latched within the same authority snapshot; a newer
authenticated operator instruction creates a new snapshot and may reopen review. The engine
directs the agent to try a materially different safer, narrower, or more reversible route and
to ask the operator only after useful alternatives are exhausted. Immutable policy denials
and reviewer unavailability remain distinct and cannot be presented as withheld permission.
Reviewer availability failures do not latch a substantive denial for later requests.
They still fail closed and retain the normal per-turn no-progress and request replay bounds.
Streaming duplicate-stop and execution deduplication share one bounded exact-identity function.
Free-form monitoring words do not enlarge the retry budget. Repeated work retains configured retry and mission limits.

Interactive operation preauthorization fingerprints the complete canonical target set. File
transfers bind source and destination together; process requests bind working directory,
executable, and argv. Workspace-scoped grants remain deliberately broader but still bind the
tool, side-effect class, policy, definition, workspace, and expiry. The retained restriction
epoch field supports structured and legacy authority records; ordinary prose does not mutate it.
