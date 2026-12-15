#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0
import { parseCli, readPrompt } from './cli-options.js';
import { runHeadless } from './headless.js';
import { runPlainText } from './plain-text.js';
import { runTui } from './tui.js';
import { SessionDataManager } from './persistence/session-data.js';
import { join, resolve } from 'node:path';
import { ensureUserDataPaths, userDataPaths, VERSION } from './product.js';
import { runWebSearchCommand } from './web-search-cli.js';
import { loadEffectiveStartupConfiguration, runtimeHookRoots, runtimeSkillRoots } from './startup-configuration.js';
import { StructuredLog } from './structured-log.js';
import { runSkillsCommand } from './skills-cli.js';
import { runGatewayCommand } from './gateway-cli.js';
import { runWebFetchCommand } from './web-fetch-cli.js';
import { loadManagedProviderCredentials, runProviderBootstrapCommand } from './provider/bootstrap.js';
import { loadManagedMcpCredentials } from './mcp-credentials.js';
import { applyLaunchProviderOverrides } from './provider/launch-overrides.js';
import { loadStartupManifestDocument } from './onboarding.js';
import { resolveManifest } from './config.js';
import { runUninstallCommand } from './uninstall-cli.js';
import { runSecretBrokerCommand } from './secret-broker-cli.js';
import { runWebBrowseCommand } from './web-browse-cli.js';
import { runUpdateCommand } from './update-cli.js';
import { runIntegrationCommand } from './integration-cli.js';
import { runOpencodeCommand, opencodeCommandResult } from './opencode/cli-operation.js';
import { runDesktopUiCommand } from './desktop/ui-cli.js';
import { WIRED_OPENCODE_VERSION } from './opencode/version.js';
import { installProcessFatalBoundary } from './process-fatal-boundary.js';
import { cliErrorCode } from './cli-error-code.js';

const fatalBoundary = installProcessFatalBoundary({
  logPath: (() => {
    try {
      return join(userDataPaths().logs, 'fatal.ndjson');
    } catch {
      return null;
    }
  })(), version: VERSION,
});
const RUNTIME_LOG_FILE = 'runtime.ndjson';
const MANIFEST_FILE = 'manifest.json';
const TAB_POOL_FILE = 'pool.json';
try {
  const options = parseCli(process.argv.slice(2));
  if (['help', '--help', '-h'].includes(options.mode)) process.stdout.write(help());
  else if (['version', '--version', '-v'].includes(options.mode)) process.stdout.write(`${contractVersion()}\n`);
  else if (options.mode === 'headless') {
    const paths = await runtimePaths();
    // Why: the operator configuration is memoized as a promise, not a value: two host
    // paths may request it concurrently, and a value memo would run the manifest load
    // twice and let the second assignment win, so a caller could observe a different
    // configuration than the one it awaited. A rejected load stays cached: the same
    // document will fail the same way. The loader's stdin prompts only run when no
    // manifest exists, before runHeadless consumes the stream for protocol frames.
    let operatorConfigPromise = null;
    const loadOperatorConfig = () => operatorConfigPromise ??= (async () =>
      resolveManifest(await loadStartupManifestDocument({
        paths, input: process.stdin, output: process.stderr, diagnostics: process.stderr,
      })))();
    await runHeadless(process.stdin, process.stdout, process.stderr, {
      ...productOptions(paths), providerProfile: options.providerProfile, loadOperatorConfig, fatalBoundary,
    });
  }
  else if (options.mode === 'websearch') {
    const result = await runWebSearchCommand(options.prompt, await runtimePaths());
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
  else if (options.mode === 'skills') {
    await runSkillsCommand(options.prompt, await runtimePaths(), process.stdout);
  }
  else if (options.mode === 'gateway') {
    const result = await runGatewayCommand(options.prompt, await runtimePaths(), { input: process.stdin });
    if (options.prompt?.[0] !== 'run') process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
  else if (options.mode === 'webfetch') {
    const result = await runWebFetchCommand(options.prompt, await runtimePaths());
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
  else if (options.mode === 'webbrowse') {
    const result = await runWebBrowseCommand(options.prompt, await runtimePaths());
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
  else if (options.mode === 'provider') {
    const result = await runProviderBootstrapCommand(options.prompt, await runtimePaths(), { input: process.stdin });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  }
  else if (options.mode === 'uninstall') {
    process.exitCode = await runUninstallCommand(options.prompt, process.stdout);
  }
  else if (options.mode === 'secrets') {
    await runSecretBrokerCommand(options.prompt, await runtimePaths(), { input: process.stdin, output: process.stdout });
  }
  else if (options.mode === 'integration') {
    await runIntegrationCommand(options.prompt, await runtimePaths(), {
      output: process.stdout, diagnostics: process.stderr,
    });
  }
  else if (options.mode === 'opencode') {
    const paths = await runtimePaths();
    const result = await runOpencodeCommand(options, paths, {
      output: process.stdout, diagnostics: process.stderr,
    });
    // Why: the managed run worker blocks via signals and normally never returns; usage
    // errors exit 2, lifecycle results print in the same JSON envelope as `gateway`,
    // and a run/serve worker that does return reports its own exit code explicitly —
    // a non-clean stop (the --stdio lease) must not surface as success.
    const mapped = opencodeCommandResult(options, result);
    if (mapped.output !== null) process.stdout.write(`${mapped.output}\n`);
    if (mapped.exitCode !== 0) process.exitCode = mapped.exitCode;
  }
  else if (options.mode === 'ui') {
    const paths = await runtimePaths();
    process.exitCode = await runDesktopUiCommand(options, paths, {
      output: process.stdout, diagnostics: process.stderr,
    });
  }
  else if (options.mode === 'update') {
    process.exitCode = await runUpdateCommand(options.prompt, await runtimePaths(), {
      input: process.stdin, output: process.stdout, diagnostics: process.stderr,
    });
  }
  else if (options.mode === 'tui') {
    if (!process.stdin.isTTY || !process.stdout.isTTY) throw Object.assign(new Error('interactive terminal required'), { code: 'interactive_terminal_required' });
    const paths = await runtimePaths();
    const startupLog = await new StructuredLog({ path: join(paths.logs, RUNTIME_LOG_FILE) }).initialize();
    const effective = await loadEffectiveStartupConfiguration({
      paths, input: process.stdin, output: process.stdout, diagnostics: process.stderr,
      explicitPath: options.manifestPath, workspaceRoot: process.cwd(), securityAudit: (event) => startupLog.record(event),
    });
    await startupLog.flush();
    const config = applyLaunchProviderOverrides(effective.config, options);
    const configPath = options.manifestPath ? resolve(options.manifestPath) : join(paths.config, MANIFEST_FILE);
    await runTui(process.stdin, process.stdout, process.stderr, {
      ...options, ...productOptions(paths), config, configPath, startupProject: effective.project, fatalBoundary,
      persistedSource: effective.persistedSource, sourceSnapshots: effective.sourceSnapshots,
      configurationLaunchOverrides: config.launchOverrides ?? null,
      hookRoots: runtimeHookRoots(paths, effective.project),
      skillRoots: runtimeSkillRoots(paths, effective.project),
    });
    // Why: the audit trail records for the whole session; a flush only before the TUI
    // starts would leave every event recorded since unflushed and losable at shutdown.
    await startupLog.flush();
  } else if (options.mode === 'text') {
    const paths = await runtimePaths();
    const startupLog = await new StructuredLog({ path: join(paths.logs, RUNTIME_LOG_FILE) }).initialize();
    const loadedConfig = (await loadEffectiveStartupConfiguration({
      paths, input: process.stdin, output: process.stderr, diagnostics: process.stderr,
      explicitPath: options.manifestPath, workspaceRoot: process.cwd(), securityAudit: (event) => startupLog.record(event),
    })).config;
    const config = applyLaunchProviderOverrides(loadedConfig, options);
    await startupLog.flush();
    const prompt = await readPrompt(process.stdin, options.prompt);
    process.exitCode = await runPlainText(prompt, process.stdout, process.stderr, {
      ...options, ...productOptions(paths), config, fatalBoundary,
    });
  } else if (options.mode === 'sessions') {
    await sessionCommand(options.prompt, await runtimePaths());
  } else {
    // Why: unreachable today — parseCli only assigns modes drawn from MODES (plus text),
    // and every one is handled above; the guard exists so a future mode added to
    // cli-options.js cannot silently fall into prompt words, and this stays the one
    // place that names the fallback.
    process.stderr.write('nna: invalid_invocation\n');
    process.exitCode = 2;
  }
} catch (error) {
  process.stderr.write(`nna: ${cliErrorCode(error)}\n`);
  process.exitCode = 2;
} finally {
  // Why: cleanup is guarded so a dispose failure can neither replace the primary
  // failure's code and exit status, nor turn a successful run into a crash.
  try {
    fatalBoundary.dispose();
  }
  catch (cleanup) {
    if (!process.exitCode) {
      process.stderr.write(`nna: ${cliErrorCode(cleanup)}\n`);
      process.exitCode = 2;
    }
  }
}

/**
 * The version this binary reports.
 *
 * Why not the product version alone: a host that spawns NNA as its OpenCode asks
 * `--version` and requires a semantic version at OpenCode's contract level — it
 * rejects `20261111-4` because it cannot compare a date to `2.2.4`. So the answer
 * is the OpenCode API contract NNA implements, with the product build as metadata.
 *
 * Why that is honest rather than a lie: NNA does implement the 2.2.7 surface it
 * advertises on `/api/info`, and semver build metadata is exactly the place for
 * "which build of that contract is this". OpenChamber strips metadata before
 * comparing, so the floor check sees `2.2.7`, and the installer still finds the
 * product version in the line, so one string serves both readers.
 */
function contractVersion() {
  return `${WIRED_OPENCODE_VERSION}+nna.${VERSION}`;
}

function help() {
  return [
    `NotNativeAgent ${VERSION}`,
    'Usage:',
    '  nna [--config PATH] [--session ID]        Launch configured TUI',
    '  nna tui [--config PATH] [--session ID] [--no-color] [--reduced-motion]',
    '  nna -p [PROMPT]                           Run one prompt and exit; stdin is accepted',
    '  nna [-provider PROFILE_ID] [--model NAME]   Select a saved profile for Console or prompt mode',
    '      --provider and --provider-profile remain supported aliases',
    '  nna --provider-endpoint URL --model NAME   Temporary endpoint; never changes saved profiles',
    '      [--provider-credential-env ENV_NAME]   Credential reference; literal secrets are rejected',
    '  nna host [-provider PROFILE_ID]           Structured NDJSON host protocol',
    '  nna headless                              Compatibility alias for host',
    '  nna text [--config PATH] [PROMPT]          Compatibility alias for prompt mode',
    '  nna sessions list                         List sessions with repair status',
    '  nna sessions repair                       Repair every deterministically repairable session',
    '  nna sessions preview SESSION_ID',
    '  nna sessions repair SESSION_ID repair:SESSION_ID',
    '  nna sessions compact SESSION_ID compact:SESSION_ID',
    '  nna sessions export SESSION_ID PATH',
    '  nna sessions delete SESSION_ID delete:SESSION_ID',
    '  nna websearch status|configure URL|add NAME URL|add-hosted PROVIDER [NAME] [KEY_ENV|SECRET_ID FIELD]|promote ID|remove-profile ID|deploy|reset',
    '  nna skills [list] [--json]',
    '  nna gateway status|test|start|stop|enable|disable',
    '  nna gateway token-env NAME|authorize USER_ID|revoke USER_ID|workspace PATH',
    '  nna webfetch status|trust ORIGIN|revoke ORIGIN',
    '  nna webbrowse status|verify               Inspect optional Playwright Chromium runtime',
    '  nna provider status|discover ENDPOINT|configure ENDPOINT MODEL',
    '  nna ui [--port PORT] [--no-open]        Start the NNA Desktop browser surface',
    '  nna integration serve                    Start the ephemeral NNO integration service',
    '  nna opencode start|stop|status',
    '                                           Start or inspect the surface; start also launches OpenChamber',
    '  nna opencode enable [--port P] [--hostname H] | disable',
    '                                           Install or remove login auto-start only',
    '  nna uninstall [--delete-user-data|--keep-user-data]',
    '  nna update --check                     Check the repository for a newer version',
    '  nna update                             Install the latest repository version with rollback',
    '  nna --help | --version',
    '',
  ].join('\n');
}

async function runtimePaths() {
  const paths = await ensureUserDataPaths();
  // Why: parallel — the two managed credential stores are independent, and awaiting
  // them sequentially doubles the keychain wait on every subcommand.
  await Promise.all([loadManagedProviderCredentials(paths), loadManagedMcpCredentials(paths)]);
  return paths;
}

// Why: `paths` is always supplied at the call site; the dead default invited callers to
// skip the ensured data tree.
async function sessionCommand(args, paths) {
  if (!Array.isArray(args) || args.length === 0) {
    throw Object.assign(new Error('sessions command requires an action'), { code: 'session_action_required' });
  }
  const [action, id, value] = args;
  const manager = new SessionDataManager({
    sessionRoot: paths.sessions, reviewerRoot: paths.reviewerLedger, diagnosticsRoot: paths.logs,
  });
  let result;
  if (action === 'list' && !id) result = await manager.list();
  else if (action === 'preview' && id) result = await manager.preview(id);
  else if (action === 'repair' && !id) result = await manager.repairAll();
  else if (action === 'repair' && id && value) result = await manager.repair(id, value);
  else if (action === 'compact' && id && value) result = await manager.compact(id, value);
  else if (action === 'export' && id && value) result = await manager.exportRedacted(id, resolve(value));
  else if (action === 'delete' && id && value) result = await manager.deleteToTrash(id, value);
  else throw Object.assign(new Error('invalid sessions command'), { code: 'invalid_session_command' });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function productOptions(paths) {
  return {
    dataPaths: paths,
    storeRoot: paths.sessions, reviewerRoot: paths.reviewerLedger, tabPoolPath: join(paths.rootTui, TAB_POOL_FILE),
    webSearchConfigPath: paths.webSearchConfig, managedSearxngRoot: paths.managedSearxng,
    webFetchConfigPath: paths.webFetchConfig,
    gatewayConfigPath: paths.gatewayConfig,
    updateState: paths.updateState,
    logPath: join(paths.logs, RUNTIME_LOG_FILE),
    trustedWorkspacesPath: paths.trustedWorkspaces,
    hookRoot: paths.hooks,
    skillRoots: [{ scope: 'user', path: paths.skills }],
  };
}
