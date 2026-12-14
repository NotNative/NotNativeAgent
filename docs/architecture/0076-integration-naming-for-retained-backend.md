# Architecture decision 0076: integration naming for the retained backend

Status: accepted. Completes the naming follow-up deferred by
[ADR 0075](0075-desktop-gui-surface-retirement.md) and supersedes the earlier
`desktop` naming rule for the retained backend.

## Decision

The retained NNO integration backend is named for what it serves, not for the
retired GUI that once hosted it:

- Modules move from `desktop-*` to `integration-*` (`src/desktop-engine-host.js`
  becomes `src/integration-engine-host.js`, and so on for the shared session,
  activity, harness, browser, goal, workspace, and operator modules and their
  suites).
- Exported symbols follow the same rule: `DesktopEngineHost` becomes
  `IntegrationEngineHost`, `dispatchDesktopHarnessRequest` becomes
  `dispatchIntegrationHarnessRequest`, `DESKTOP_CONFIGURATION_OPTIONS` becomes
  `INTEGRATION_CONFIGURATION_OPTIONS`, and likewise for the rest.
- The integration child's internal child-environment names move from
  `NNA_DESKTOP_*` to `NNA_INTEGRATION_*`. The child sets and reads them itself;
  no client supplies them.

## What does not change

The wire vocabulary stays exactly as it was, because clients and durable
records already depend on it:

- Route paths, including `/v1/desktop/sessions/...`,
  `/v1/desktop/activity-tombstones`, `/v1/desktop/{pending,mcp,skills,agents}`,
  and `/internal/desktop/browser-callback`.
- Permission scopes such as `desktop.read`, `desktop.session.submit`, and
  `desktop.browser.manage`.
- Stable error codes with a `desktop_*` identifier.
- Telemetry event names with a `desktop.` prefix.
- The session payload key `metadata.desktop`, which carries goal, governance,
  work, turn-state, and projection evidence.
- The engine surface literals `desktop` and `desktop_subagent`.

Renaming any of these is a contract change, not a naming change, and needs its
own decision with client coordination.

## Compatibility

The [NNO contract](../NNO_INTEGRATION.md) is unchanged: same routes, same
principal envelope, same permissions, same error codes. Existing clients need
no change. Durable journal, catalog, and ledger records keep their current keys.

## Consequences

- The repository no longer calls its retained backend a desktop surface; only
  that wire vocabulary and the historical ADRs keep the word "desktop".
- Repository-graph ownership for the renamed modules stays in the integration
  component.
