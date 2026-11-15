# Architecture decision 0073: desktop surface identity

Status: accepted. Supersedes the desktop package framing in
[ADR 0020](0020-ecosystem-integration.md) and the desktop surface framing that precedes
it. The desktop GUI distribution and operator surface are retired by
[ADR 0075](0075-desktop-gui-surface-retirement.md); the naming rule below continues to
govern the retained `desktop`-named integration backend that serves hosted operation.

## Decision

NNA's desktop GUI is NNA's own surface. It carries no separate product name, no separate
product identity, and no separate release identity. The surface is called `desktop`
everywhere: in module names, command namespaces, capability scopes, route paths, error
codes, environment variables, storage documents, and documentation.

The previous `desktop` identity and the name `desktop` are retired from this
repository. They do not name a package that NNA mounts, and they do not name an optional
capability an operator can decline. The GUI is one of NNA's surfaces beside the Console,
headless operation, and the OpenCode wire surface.

## What this decision does not change

- **Governance.** The mandatory reviewer, the authenticated authority model, the private
  ledger, and the denial floor are unchanged. A desktop session has no authority that a
  Console session does not have. Presentation never grants authority.
- **Package isolation.** The desktop surface still installs as a package, still passes
  through NNA's bounded activation and admission contract, and still keeps its build
  toolchain inside `desktop/`. Isolation is a property of packaging, not of identity.
- **Provenance.** The desktop UI remains a cleanroom implementation built from published
  behavior. External harness implementation code is not copied, and the reference
  material stays reference material.
- **Distribution.** The surface is still installed and upgraded through NNA. Installed
  GUI access is never ambient.

## Identity boundaries

NNA owns the words that describe the surface. A consumer of this repository reads
`desktop` and expects one meaning: NNA's GUI surface, its package, and its service.

The identity separation is one-directional. NNA names its own surface; it does not name
another product, and it does not carry a product's brand, sealed-archive pointer, or
product-specific planning corpus path in shipped documentation.

## Compatibility

This decision takes a clean break. NNA is under active development with no meaningful
installed base. Legacy `desktop` state documents, migration commands, legacy takeover paths,
and their tests are removed rather than translated. The repository does not read old
identity state, does not write it, and does not claim to migrate it.

Removing a compatibility path is a deliberate outcome of this decision, not an oversight.
No recovery path depends on the retired identity.

The version identifier changes with the rename. A version stamp is a release identity, and
the retired identity must not appear in a release identifier for the new shape.

## Consequences

- Operators who install after this decision see one product: NotNativeAgent.
- Documentation describes one surface family and no ecosystem package roster.
- The `desktop/` subtree stays in this repository and shares the repository version stamp,
  quality gates, and commit cadence.
- Future surfaces added to NNA follow this rule. A surface gets a noun that names what it
  is. A surface does not get a second product name.

## Related

- [ADR 0020](0020-ecosystem-integration.md) for the integration contract that the desktop
  surface continues to use.
- [ADR 0016](0016-controlled-technical-language.md) for the terminology contract that
  governs the surface's names.
- [NNO integration](../NNO_INTEGRATION.md) for the retained integration child's operator
  contract; the GUI-specific `DESKTOP_INTEGRATION.md` retired with
  [ADR 0075](0075-desktop-gui-surface-retirement.md).
