# Architecture decision 0075: desktop GUI surface retirement

Status: accepted. Supersedes the desktop GUI distribution and operator surface of
[ADR 0073](0073-desktop-surface-identity.md); that decision's `desktop` naming rule
continues to govern the retained integration backend.

## Decision

The desktop GUI surface is retired from this repository. Its operator surface and
its packaging authority go with it:

- The `nna desktop` command namespace is removed: lifecycle (`start`, `stop`, `enable`,
  `disable`, `status`), `service` (run, stage, activation, migration recovery, install
  guard), `package` (activate, deactivate, status), and the GUI-activated `serve`.
- The installed-GUI machinery is removed: package registration, bounded activation and
  slot/activation journals, install transactions and storage, migrations, legacy
  takeover and census, the service supervisor, discovery, admission, health, capability
  admission, native principal promotion, and trial admission, with their suites.
- The GUI service capability tokens (`integration-capability.js`, `capability-token.js`)
  and the desktop setup runtime are removed; no kept path constructs them.

The NNO integration child (`nna integration serve`, documented in
[NNO integration](../NNO_INTEGRATION.md)) is retained. It remains the authenticated
loopback backend for hosted operation: its engine host, harness, session, configuration,
workspace-grant, and settings route families keep running under their current `desktop`
module and surface names, because that naming now describes the retained integration
backend rather than an installed GUI. The OpenCode surface is NNA's host-facing surface
for embedding; the Console, headless host protocol, and Telegram gateway are unchanged.

## What this decision does not change

- **Governance.** The mandatory reviewer, authenticated authority, private ledger, and
  denial floor are unchanged. Hosted `desktop`-surface sessions gain no authority from
  presentation, exactly as before.
- **The NNO contract.** `docs/NNO_INTEGRATION.md` is unchanged. The ready frame,
  principal envelope, provider, connection, model, and secret routes behave as documented.
- **Durable evidence.** Journal record types, reviewer ledger entries, and the OpenCode
  wire format are not renamed by this decision.
- **The retained shared helpers.** Modules that serve the Console, OpenCode surface,
  persistence, provider routing, and the hosted browser through kept import paths stay
  in the tree. Their eventual non-desktop naming is a mechanical follow-up, not a
  governance change.

## Compatibility

This is a clean break on the same basis as ADR 0073: no meaningful installed base and
no kept path that reads GUI state. Desktop state documents under `~/.nna` (activation
journals, install slots, service identity, package registrations) are orphaned, not
migrated; the uninstaller's marker-checked deletion of `~/.nna` already covers them.
Stable error codes whose only owners are deleted components are removed from the
failure-domain registration in the same slice. The `bump-version`, release-gate, and
update-smoke desktop mirrors (installed `desktop/VERSION`, `desktop/package.json`,
`desktop/install.cmd`) are removed. Removing these compatibility paths is deliberate;
no recovery path depends on them.

## Consequences

- The repository graph loses the activation, install, migration, and service-supervision
  clusters from the integration component.
- `docs/DESKTOP_INTEGRATION.md` retires with the operator surface it documents.
- Future hosted surfaces follow ADR 0073's identity rule and reach NNA through the
  integration child or the OpenCode surface, not through an installed GUI package.
