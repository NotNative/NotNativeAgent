# NNA platform update lifecycle

The updater resolves `main` to a GitHub commit, reads that commit's `VERSION`, and downloads that
exact commit's archive. It never installs an older repository version over a newer installed build.
The check command reports that distinction explicitly. The update replaces the NNA runtime payload
as one component; the retired desktop component (ADR 0075) is no longer part of any update step.

## Installation and service ownership

An installed CLI selects its own adjacent `install.json`, including custom installation roots.
The descriptor must name that same installation. Source/development invocations retain the normal
per-user installation lookup. The installer receives the selected install and data roots explicitly.

Before reporting update success, the updater independently verifies:

- the installed CLI version and descriptor version;
- unchanged install/data roots and an existing installation incarnation.

The normal installer retains the separate Telegram and OpenCode lifecycle owners. The installed
acceptance below requires Telegram to be stopped and disabled and verifies that both services retain
their original states. It never starts Telegram for verification.

OpenCode uses its public `service.autostart_enabled` field to refresh enabled sign-in wiring.
Its runtime restart decision is independent of that setting: a manually running runtime restarts
even when sign-in is disabled, and a stopped runtime stays stopped. Unknown state or a failed
login refresh fails installation instead of reporting preserved state. Behavior tests cover all
four sign-in/running combinations; installed acceptance keeps the operator's OpenCode stopped
and disabled.

The OpenChamber binding is never stored in the user profile and never acted on by
`nna opencode start`. Because `enable` installs a login script that runs
`opencode start`, a launch there would open the GUI at every sign-in; the surface
start is the service alone. `start` reports the binding (`OPENCODE_HOST`,
`OPENCODE_SKIP_START`, and the generated credential) only as a description of what
an operator may hand to a client they launch themselves, alongside
`openchamber: { launched: false, reason: 'manual_launch_required' }`. In spawn
mode, `enable` also records the NNA launcher as the host's OpenCode
(`OPENCODE_BINARY`) and clears the attach-mode binding names, so OpenChamber
spawns NNA instead of attaching; the login script and that switch are removed
together by `disable`. An upgraded
installation whose profile still carries a binding written by an earlier build
clears it on the next `opencode stop`, and the ownership comparison keeps a
binding that another product has changed.

## Failure and recovery

An installer failure or failed final verification is not success. The updater retains the selected
source and a copy of the previous NNA payload. Its error identifies the source installer to use for
repair and the previous payload location. It does **not** copy only the old NNA files over a newer
descriptor. Such a partial rollback can leave the payload and descriptor disagreeing and cannot
undo data migrations.

Repair with the retained source installer and the same install/data roots. A failed installation may
leave background services stopped; resolve the reported failure before starting them. Previous
payload copies are recovery evidence, not a complete platform or user-data backup. Three retained
recovery copies block another installation until the operator reviews them, bounding repeated
failure storage.

An existing `update.lock` can mean a running or interrupted update. Check installer processes and logs
before clearing it; the absence of the original updater process does not prove its installer child
has stopped. The updater does not infer ownership from a PID or remove that lock automatically.

## Repeatable installed acceptance

Run from this checkout on Windows with a real installation and a fresh, ignored evidence
directory. This intentionally installs a previous-version acceptance baseline in the selected real
installation, then upgrades it. It interrupts that installation's background service.

```powershell
node scripts/installed-update-smoke.mjs ABSOLUTE_NNA_INSTALL_ROOT ABSOLUTE_FRESH_EVIDENCE_DIRECTORY
```

The baseline contains the candidate updater and installer code, stamped at the immediately preceding
version. This exercises the new updater, rather than relying on a previously shipped updater to
contain new verification logic. No mock installation root or installer is used.

The acceptance first fetches GitHub's actual immutable commit/archive, checks its embedded
`VERSION`, and records the result. For the unpublished candidate, a loopback HTTP feed
substitutes only the three acquisition responses through a test-only Node preload. The installed
CLI, version comparison, archive streaming, real `tar` validation/extraction, main installer, and
final verification all run normally. No test feed option is added to the
production updater. The feed checks the exact commit-pinned request sequence.

The acceptance must update NNA to the candidate version, preserve the installation identity,
selected roots, credential files and trust bytes, and preserve Telegram/OpenCode state. It also
asserts that no retired desktop step appears in the installer output. A real GitHub check replaces
the temporary feed's update cache afterward. Evidence includes the installer and update logs and
`result.json`.

## Verification record

The `20261017-2` record below predates the ADR 0075 retirement of the desktop surface. The
desktop legs it describes (component stamping, service observation, `desktop/install.cmd`) are no
longer exercised; the record is kept as history for the surviving updater machinery.

The final source installer passed with an initially stopped background service. Telegram remained
stopped and disabled. GitHub `main` advertised `20261014-12` at commit
`903c1f0bd82489e7451911f80c66baf11270eb8f`. Its actual archive was fetched and inspected. Installing
the new candidate directly from GitHub still requires publishing the candidate commit; the local
candidate acceptance must not be described as a published-release installation.

Failure tests use actual tar archives and stateful installer outcomes. They cover invalid downloads,
failed installers, unchanged installed versions, wrong descriptors, foreign data roots, changed
incarnations, concurrent update locks, and a custom CLI selecting its own installation. Failed
installation preserves the reached state and repair evidence; it never claims that an unverified
rollback succeeded.
