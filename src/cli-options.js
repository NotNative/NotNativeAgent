// SPDX-License-Identifier: Apache-2.0
import { open } from 'node:fs/promises';
import { resolveManifest } from './config.js';
import { ContractError } from './ids.js';

const MAX_MANIFEST_BYTES = 1_048_576;
const MAX_PROMPT_BYTES = 131_072;

export function parseCli(argv) {  let mode = 'tui';
  let modeSelected = false;
  const options = {
    mode, manifestPath: null, sessionId: null, prompt: [], providerProfile: null,
    providerEndpoint: null, model: null, providerCredentialEnv: null,
    serveAction: null, serveHostname: null, servePort: null, serveStdioLease: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    // Why: informational output is reachable in any position: `nna tui --help` is what
    // an operator types, and the caller dispatches on these modes explicitly, so their
    // acceptance cannot depend on arriving before the mode word.
    if (value === '--help' || value === '-h') {
      mode = 'help';
      modeSelected = true;
    }
    else if (value === '--version' || value === '-v') {
      mode = 'version';
      modeSelected = true;
    }
    else if (!modeSelected && MODES.has(value)) {
      mode = selectedMode(value, options);
      modeSelected = true;
    }
    else if (value === '-p' || value === '--prompt') {
      ({ mode, modeSelected, nextIndex: index } = promptToken(argv, index, value, mode, modeSelected, options));
    }
    else if (value === '--manifest' || value === '--config') options.manifestPath = requiredValue(argv[++index], value);
    else if (value === '--session') options.sessionId = requiredValue(argv[++index], '--session');
    else if (['-provider', '--provider', '--provider-profile'].includes(value)) {
      options.providerProfile = requiredValue(argv[++index], value);
    }
    else if (value === '--provider-endpoint') options.providerEndpoint = requiredValue(argv[++index], value);
    else if (value === '--model') options.model = requiredValue(argv[++index], value);
    else if (value === '--provider-credential-env') options.providerCredentialEnv = credentialName(argv[++index], value);
    else if (value === '--no-color') options.color = false;
    else if (value === '--reduced-motion') options.reducedMotion = true;
    else if (serveOptionToken(value, argv, index, options)) {
      if (value === '--hostname' || value === '--port') index += 1;
      continue;
    }
    // Why the actions guard excludes an action already chosen by the mode itself: a
    // bare `serve` sets serveAction, and a later word that names an action is a
    // second action — still an error, never silently ignored. Action words stay
    // mode-gated: in every other mode they are ordinary prompt text.
    else if (mode === 'opencode' && OPENCODE_ACTIONS.has(value)) {
      if (options.serveAction) throw new ContractError('invalid_option', 'opencode accepts exactly one action');
      options.serveAction = value;
    }
    else if (value === '--json' && mode === 'skills') options.prompt.push(value);
    else if (value === '--no-open' && mode === 'ui') options.prompt.push(value);
    else if (value === '--check' && mode === 'update') options.prompt.push(value);
    else if (mode === 'uninstall' && ['--delete-user-data', '--keep-user-data'].includes(value)) options.prompt.push(value);
    else if (value.startsWith('-')) throw new ContractError('invalid_option', `unknown option ${value}`);
    else options.prompt.push(value);
  }
  if (mode === 'headless' && [options.providerEndpoint, options.model, options.providerCredentialEnv].some(Boolean)) {
    throw new ContractError('host_override_requires_manifest', 'host endpoint, model, and credential overrides must be supplied by its authenticated initialization manifest');
  }
  assertModeOptions(options, mode);
  return Object.freeze({ ...options, mode });
}

function promptToken(argv, index, value, mode, modeSelected, options) {
  if (modeSelected && mode !== 'text') {
    throw new ContractError('invalid_option', `${value} cannot replace the selected ${mode} mode`);
  }
  // Why: the next token is the prompt text, not configuration, so a dash-prefixed
  // token is a missing value (the prompt was meant to be there), never an option to
  // swallow; a token that is exactly `-` is content. No next token at all is the
  // documented stdin fallback: text mode then reads the prompt from standard input.
  const next = argv[index + 1];
  if (next === undefined) return { mode: 'text', modeSelected: true, nextIndex: index };
  if (next.startsWith('-') && next !== '-') {
    throw new ContractError('option_value_missing', `${value} requires prompt text`);
  }
  options.prompt.push(next);
  return { mode: 'text', modeSelected: true, nextIndex: index + 1 };
}

// Why these are collected regardless of the mode seen so far: a host may order argv
// as `--port 4055 opencode serve`, and the flag would otherwise be unrecoverable
// ("unknown option") purely because of ordering. assertModeOptions checks them
// against the final mode, so the error stays accurate for a non-opencode mode.
// Why: a host that spawns NNA as its OpenCode passes --stdio and closes stdin
// to stop it (OpenChamber does exactly this on Windows, where it has no signal
// to send). Accepting the flag is what lets that stop reach us.
function serveOptionToken(value, argv, index, options) {
  if (value === '--hostname') options.serveHostname = requiredValue(argv[++index], value);
  else if (value === '--port') options.servePort = parseServePort(requiredValue(argv[++index], value));
  else if (value === '--preserve-environment') options.preserveEnvironment = true;
  else if (value === '--stdio') options.serveStdioLease = true;
  else return false;
  return true;
}

/** Mode-bound options that are meaningless anywhere else. */
function assertModeOptions(options, mode) {
  if (options.preserveEnvironment && (mode !== 'opencode' || options.serveAction !== 'stop')) {
    throw new ContractError('invalid_option', '--preserve-environment is only valid with opencode stop');
  }
  if (options.serveStdioLease && mode !== 'opencode') {
    throw new ContractError('invalid_option', '--stdio is only valid with opencode');
  }
  if ((options.serveHostname !== null || options.servePort !== null) && !['opencode', 'ui'].includes(mode)) {
    throw new ContractError('invalid_option', '--hostname and --port are only valid with opencode or ui');
  }
}

/**
 * The mode a leading word selects, and any action that word already implies.
 *
 * Why `serve` maps onto opencode: a host that spawns this binary in place of
 * opencode.exe passes the argv it would give that binary — `serve --hostname H
 * --port P` — with no product prefix. Adopting the spelling is what makes NNA
 * droppable where the host expects an OpenCode, and it selects the same runtime
 * the wiring service calls `nna opencode run`, so the two cannot diverge.
 */
function selectedMode(value, options) {
  if (value === 'serve') {
    options.serveAction = 'serve';
    return 'opencode';
  }
  if (value === 'host') return 'headless';
  if (value === 'session') return 'sessions';
  return value;
}

const MODES = new Set([
  'tui', 'text', 'headless', 'host', 'session', 'sessions', 'websearch', 'skills', 'gateway',
  'webfetch', 'webbrowse', 'provider', 'secrets', 'uninstall', 'help', 'version', '--help', '-h', '--version', '-v',
  // Why `serve` is a mode: it is the argv a host uses when it spawns this binary in
  // place of opencode.exe, so it has to be accepted with no product prefix.
  'update', 'integration', 'opencode', 'serve', 'ui',
]);

// Why: `run` is the managed runtime entry point used by the wiring service's
// detached start and the login startup script; `serve` is the same operation under
// the name an OpenChamber-shaped spawn uses. One implementation, two names, so a
// daemon and a spawned child cannot drift apart. `run` is deliberately absent from
// MODES: it is only reachable as `opencode run` or a bare `serve` spawn, never as
// a top-level `nna run` (which parses as tui prompt text).
export const OPENCODE_ACTIONS = new Set(['status', 'start', 'stop', 'enable', 'disable', 'run', 'serve']);

/** The operator invocation vocabulary the 20261006-15 census pinned as the
 * 23 `invocation:*` operator_action rows (validator parseCli). One row per
 * census flag; aliases enumerate the sibling census rows that share the
 * branch. `modes: '*'` means the flag branch runs in every selected mode;
 * `--prompt`/`-p` may also select text mode when no mode was selected. `headless`
 * records whether the flag survives host/headless. `option` is the parsed option key
 * the branch lands on (null for pure mode selectors). The tests mechanically
 * prove each entry against parseCli behavior, so this table cannot drift
 * from the parser without failing the suite. Sensitivity note: the family is
 * the operator invocation channel; --provider-credential-env references a
 * credential environment NAME (never its value) and --delete-user-data is
 * the destructive uninstall choice. */
export const INVOCATION_VOCABULARY = Object.freeze({
  modes: Object.freeze([...MODES].sort()),
  flags: Object.freeze([
    Object.freeze({ flag: '--manifest', aliases: Object.freeze(['--config']), argument: 'value',
      modes: '*', headless: true, option: 'manifestPath',
      effect: 'selects the user manifest file for this invocation (regular file, at most 1,048,576 bytes)' }),
    Object.freeze({ flag: '--config', aliases: Object.freeze(['--manifest']), argument: 'value',
      modes: '*', headless: true, option: 'manifestPath',
      effect: 'alias of --manifest; selects the user manifest file for this invocation' }),
    Object.freeze({ flag: '--session', aliases: Object.freeze([]), argument: 'value',
      modes: '*', headless: true, option: 'sessionId',
      effect: 'selects the conversation session to resume for this invocation' }),
    Object.freeze({ flag: '-provider', aliases: Object.freeze(['--provider', '--provider-profile']),
      argument: 'value', modes: '*', headless: true, option: 'providerProfile',
      effect: 'selects the provider profile for this invocation' }),
    Object.freeze({ flag: '--provider', aliases: Object.freeze(['-provider', '--provider-profile']),
      argument: 'value', modes: '*', headless: true, option: 'providerProfile',
      effect: 'selects the provider profile for this invocation' }),
    Object.freeze({ flag: '--provider-profile', aliases: Object.freeze(['-provider', '--provider']),
      argument: 'value', modes: '*', headless: true, option: 'providerProfile',
      effect: 'selects the provider profile for this invocation' }),
    Object.freeze({ flag: '--provider-endpoint', aliases: Object.freeze([]), argument: 'value',
      modes: '*', headless: false, option: 'providerEndpoint',
      effect: 'overrides the provider endpoint for this invocation; refused in host/headless mode, which takes its overrides from the authenticated initialization manifest' }),
    Object.freeze({ flag: '--model', aliases: Object.freeze([]), argument: 'value',
      modes: '*', headless: false, option: 'model',
      effect: 'overrides the model for this invocation; refused in host/headless mode' }),
    Object.freeze({ flag: '--provider-credential-env', aliases: Object.freeze([]), argument: 'value',
      modes: '*', headless: false, option: 'providerCredentialEnv',
      effect: 'names the environment variable holding the provider credential for this invocation (an environment-variable name, never its value); refused in host/headless mode' }),
    Object.freeze({ flag: '--no-color', aliases: Object.freeze([]), argument: 'none',
      modes: '*', headless: true, option: 'color',
      effect: 'disables colored terminal output for this invocation' }),
    Object.freeze({ flag: '--reduced-motion', aliases: Object.freeze([]), argument: 'none',
      modes: '*', headless: true, option: 'reducedMotion',
      effect: 'enables reduced terminal motion for this invocation' }),
    Object.freeze({ flag: '--hostname', aliases: Object.freeze([]), argument: 'value',
      modes: Object.freeze(['opencode', 'ui']), headless: false, option: 'serveHostname',
      effect: 'binds the opencode serve listener host for this invocation' }),
    Object.freeze({ flag: '--port', aliases: Object.freeze([]), argument: 'value',
      modes: Object.freeze(['opencode', 'ui']), headless: false, option: 'servePort',
      effect: 'binds the opencode serve listener TCP port (1-65535) for this invocation' }),
    Object.freeze({ flag: '--no-open', aliases: Object.freeze([]), argument: 'none',
      modes: Object.freeze(['ui']), headless: false, option: 'prompt',
      effect: 'starts the NNA Desktop service without opening the default browser' }),
    Object.freeze({ flag: '--check', aliases: Object.freeze([]), argument: 'none',
      modes: Object.freeze(['update']), headless: false, option: 'prompt',
      effect: 'requests the update check for the update subcommand' }),
    Object.freeze({ flag: '--delete-user-data', aliases: Object.freeze([]), argument: 'none',
      modes: Object.freeze(['uninstall']), headless: false, option: 'prompt',
      effect: 'uninstall choice that explicitly deletes all NNA user data (destructive)' }),
    Object.freeze({ flag: '--help', aliases: Object.freeze(['-h']), argument: 'none',
      modes: '*', headless: true, option: null,
      effect: 'informational usage output; no configuration effect (a mode selector)' }),
    Object.freeze({ flag: '--json', aliases: Object.freeze([]), argument: 'none',
      modes: Object.freeze(['skills']), headless: false, option: 'prompt',
      effect: 'requests JSON output for the skills list subcommand' }),
    Object.freeze({ flag: '--keep-user-data', aliases: Object.freeze([]), argument: 'none',
      modes: Object.freeze(['uninstall']), headless: false, option: 'prompt',
      effect: 'uninstall choice that retains user data' }),
    Object.freeze({ flag: '--prompt', aliases: Object.freeze(['-p']), argument: 'prompt-text',
      modes: Object.freeze(['text']), headless: false, option: 'prompt',
      effect: 'selects text mode when no mode was selected; adds conversation input in text mode (the text is content, not configuration)' }),
    Object.freeze({ flag: '--version', aliases: Object.freeze(['-v']), argument: 'none',
      modes: '*', headless: true, option: null,
      effect: 'informational version output; no configuration effect (a mode selector)' }),
    Object.freeze({ flag: '-h', aliases: Object.freeze(['--help']), argument: 'none',
      modes: '*', headless: true, option: null,
      effect: 'short form of --help' }),
    Object.freeze({ flag: '-p', aliases: Object.freeze(['--prompt']), argument: 'prompt-text',
      modes: Object.freeze(['text']), headless: false, option: 'prompt',
      effect: 'short form of --prompt; selects text mode when no mode was selected' }),
    Object.freeze({ flag: '-v', aliases: Object.freeze(['--version']), argument: 'none',
      modes: '*', headless: true, option: null,
      effect: 'short form of --version' }),
  ]),
});

function parseServePort(value) {
  // Why: a strict decimal spelling, not Number(): Number accepts '0x1F90', '1e3' and
  // '+443', and a host-supplied argv port should not bind a different port than it names.
  if (typeof value !== 'string' || !/^\d{1,5}$/u.test(value)) {
    throw new ContractError('invalid_option', '--port requires a TCP port between 1 and 65535');
  }
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new ContractError('invalid_option', '--port requires a TCP port between 1 and 65535');
  }
  return port;
}

export async function loadManifest(path) {
  if (!path) throw new ContractError('manifest_required', '--manifest PATH is required');
  // Why: no pre-flight stat: the byte bound and regular-file check are enforced after
  // open() on the opened file's own stat, which is the race-free order and the real
  // bound enforcement; a pre-open stat describes a file that may already be swapped.
  const bytes = await readBoundedFile(path, MAX_MANIFEST_BYTES);
  let value;
  try {
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new ContractError('manifest_invalid', 'manifest file must contain valid UTF-8 encoded JSON');
  }
  return resolveManifest(value);
}

export async function readPrompt(input, arguments_) {
  if (arguments_.length > 0) {
    let totalBytes = Math.max(0, arguments_.length - 1);
    for (const argument of arguments_) {
      totalBytes += Buffer.byteLength(argument, 'utf8');
      if (totalBytes > MAX_PROMPT_BYTES) throw new ContractError('content_too_large', 'prompt exceeds bound');
    }
    return arguments_.join(' ');
  }
  // Why: the bytes are decoded once, not per chunk: a multibyte UTF-8 sequence that
  // straddles a chunk boundary would become U+FFFD replacement characters in the prompt
  // if each chunk were decoded independently, and a fatal decoder rejects invalid byte
  // sequences instead of silently substituting them into provider-bound content.
  const chunks = [];
  let totalBytes = 0;
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += bytes.length;
    if (totalBytes > MAX_PROMPT_BYTES) throw new ContractError('content_too_large', 'prompt exceeds bound');
    chunks.push(bytes);
  }
  let result;
  try {
    result = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  }
  catch {
    throw new ContractError('invalid_content', 'prompt must be valid UTF-8 text');
  }
  if (!result.trim()) throw new ContractError('invalid_content', 'prompt is required');
  return result;
}

async function readBoundedFile(path, limit) {
  const file = await open(path, 'r');
  const chunks = [];
  let total = 0;
  try {
    const entry = await file.stat();
    if (!entry.isFile()) throw new ContractError('manifest_invalid', 'manifest path must identify a regular file');
    if (entry.size > limit) throw new ContractError('manifest_too_large', 'manifest file exceeds bound');
    while (total <= limit) {
      const buffer = Buffer.allocUnsafe(Math.min(65_536, limit + 1 - total));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      chunks.push(buffer.subarray(0, bytesRead));
      total += bytesRead;
    }
  } finally {
    await file.close();
  }
  if (total > limit) throw new ContractError('manifest_too_large', 'manifest file exceeds bound');
  return Buffer.concat(chunks, total);
}

function requiredValue(value, flag) {
  if (!value) throw new ContractError('option_value_missing', `${flag} requires a value`);
  return value;
}

function credentialName(value, flag) {
  const name = requiredValue(value, flag);
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/u.test(name)) {
    throw new ContractError('credential_reference_invalid', `${flag} requires an environment-variable name`);
  }
  return name;
}
