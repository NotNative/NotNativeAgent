# Architecture decisions

This directory holds the architecture decision records that remain decision-relevant to the
current repository. Retired desktop activation history and one-off audit notes are local-only
and are not shipped.

Decision records are historical by design. Where a later record supersedes part of an earlier
one, the later record governs. Some retained records still use the historic `desktop` spelling
because route paths, permissions, error codes, and durable records keep that wire vocabulary;
see [ADR 0076](0076-integration-naming-for-retained-backend.md) and
[ADR 0075](0075-desktop-gui-surface-retirement.md).

## Required standards

- [ADR 0016](0016-controlled-technical-language.md) — NNA controlled technical language.
- [ADR 0017](0017-engineering-standards.md) — POWER10 and GUI-POWER10 engineering standards.

## Core runtime

- [ADR 0001](0001-runtime.md) — initial runtime architecture.
- [ADR 0002](0002-reviewer-tool-boundary.md) — mandatory reviewer and structured tool boundary.
- [ADR 0003](0003-recovery.md) — progress-supervised recovery and durable checkpoints.
- [ADR 0004](0004-attachments-memory-mcp.md) — bounded context and extension adapters.
- [ADR 0005](0005-operator-product.md) — operator product and Console.
- [ADR 0006](0006-idle-maintenance.md) — idle maintenance boundary.
- [ADR 0007](0007-governance-engine.md) — evidence-governed runtime.
- [ADR 0008](0008-conversation-work.md) — durable conversation work.
- [ADR 0009](0009-secret-broker.md) — secret broker.
- [ADR 0010](0010-active-context-pressure.md) — active context pressure.
- [ADR 0011](0011-learning-memory-scope.md) — learning and memory ownership.
- [ADR 0012](0012-experience-engine.md) — Experience Engine and surface ownership.
- [ADR 0013](0013-reliability-engine.md) — Reliability Engine ownership.
- [ADR 0014](0014-context-compression-safety.md) — context compression safety and measurement.
- [ADR 0015](0015-model-facing-surface.md) — stable model-facing foundation.

## Persistence, providers, and retained integration contracts

- [ADR 0021](0021-manifest-transactions.md) — native manifest transactions.
- [ADR 0030](0030-raw-manifest-transactions.md) — exact raw manifest transactions.
- [ADR 0032](0032-sse-replay-status.md) — explicit event replay status for the OpenCode event stream.
- [ADR 0036](0036-primary-session-workspace-binding.md) — primary-only integration session workspace binding.
- [ADR 0038](0038-durable-desktop-activity-pages.md) — durable Activity snapshot pages.
- [ADR 0041](0041-durable-activity-live-boundary.md) — durable Activity and live stream boundary.
- [ADR 0042](0042-durable-activity-deletion-tombstones.md) — durable Activity deletion tombstones.
- [ADR 0045](0045-activity-deletion-http-pages.md) — owner-scoped Activity deletion pages.
- [ADR 0055](0055-desktop-external-settings-transaction-prerequisite.md) — shared writer boundary for external-store settings.
- [ADR 0070](0070-nna-install-incarnation-identifier.md) — installation incarnation identifier.
- [ADR 0072](0072-desktop-workspace-conversation-flow.md) — retained workspace and conversation flow contracts.
- [ADR 0074](0074-provider-connection-model-selection.md) — provider connections and model selections.
- [ADR 0075](0075-desktop-gui-surface-retirement.md) — desktop GUI surface retirement.
- [ADR 0076](0076-integration-naming-for-retained-backend.md) — integration naming for the retained backend.
- [ADR 0077](0077-nna-desktop-browser-surface.md) ? NNA Desktop browser surface.
