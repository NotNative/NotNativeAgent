# Public package API

NotNativeAgent is primarily a CLI application, but it also exposes one supported Node.js API
surface through its package root:

```js
import { SessionEngine, resolveManifest } from 'not-native-agent';
```

The supported subpaths are exactly:

- `not-native-agent` → `src/index.js`, the named exports listed there;
- `not-native-agent/package.json` → package metadata.

Files under `src/` are internal modules. Do not import them as `not-native-agent/src/...`; a new
supported subpath requires an `exports` entry, documentation in this file, and a test. The package
manifest enforces this boundary so an internal refactor cannot silently become consumer-facing.

## Compatibility policy

- Adding a named export to `src/index.js` is compatible.
- Removing or renaming a named export, changing its required arguments, or changing its observable
  result shape is a breaking change. Record it in this document and the release notes for the new
  date-iteration version.
- Historical aliases are not retained unless this file lists them; ADR 0013 records that the
  package entry exports current names only.
- Consumers should pin an installed release version rather than depend on internal `src/` paths.
