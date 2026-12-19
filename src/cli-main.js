// SPDX-License-Identifier: Apache-2.0
import { join, resolve } from 'node:path';
import { parseCli, readPrompt } from './cli-options.js';
import { ensureUserDataPaths, userDataPaths, VERSION } from './product.js';
import { installProcessFatalBoundary } from './process-fatal-boundary.js';
import { cliErrorCode } from './cli-error-code.js';

const RUNTIME_LOG_FILE = 'runtime.ndjson';
const MANIFEST_FILE = 'manifest.json';
const TAB_POOL_FILE = 'pool.json';

export async function main(argv, io = {}) {
  const context = cliContext(io);
  const fatalBoundary = io.fatalBoundary ?? installProcessFatalBoundary({
    logPath: fatalLogPath(),
    version: VERSION,
  });
  context.fatalBoundary = fatalBoundary;
  try {
    const options = parseCli(argv);
    await dispatch(options, context);
  } catch (error) {
    context.stderr.write(`nna: ${cliErrorCode(error)}\n`);
    context.setExitCode(2);
  } finally {
    disposeFatalBoundary(fatalBoundary, context);
  }
}

async function dispatch(options, context) {
  if (['help', '--help', '-h'].includes(options.mode)) {
    context.stdout.write(help());
    return;
  }
  if (['version', '--version', '-v'].includes(options.mode)) {
    const { WIRED_OPENCODE_VERSION } = await context.load('./opencode/version.js');
    context.stdout.write(`${WIRED_OPENCODE_VERSION}+nna.${VERSION}\n`);
    return;
  }
  const handler = MODE_HANDLERS[options.mode];
  if (!handler) {
    // Why: unreachable today — parseCli only assigns modes drawn from MODES (plus text),
    // and every one is handled above; the guard keeps a future mode from falling into prompt words.
    context.stderr.write('nna: invalid_invocation\n');
    context.setExitCode(2);
    return;
  }
  await handler(options, context);
}

async function runHeadlessCommand(options, context) {
  const [{ runHeadless }, { loadStartupManifestDocument }, { resolveManifest }] = await Promise.all([
    context.load('./headless.js'), context.load('./onboarding.js'), context.load('./config.js'),
  ]);
  const paths = await runtimePaths(context);
  // Why: the operator configuration is memoized as a promise, not a value: two host
  // paths may request it concurrently, and a value memo would run the manifest load
  // twice and let the second assignment win, so a caller could observe a different
  // configuration than the one it awaited. A rejected load stays cached: the same
  // document will fail the same way. The loader's stdin prompts only run when no
  // manifest exists, before runHeadless consumes the stream for protocol frames.
  let operatorConfigPromise = null;
  const loadOperatorConfig = () => operatorConfigPromise ??= (async () =>
    resolveManifest(await loadStartupManifestDocument({
      paths, input: context.stdin, output: context.stderr, diagnostics: context.stderr,
    })))();
  await runHeadless(context.stdin, context.stdout, context.stderr, {
    ...productOptions(paths), providerProfile: options.providerProfile, loadOperatorConfig,
    fatalBoundary: context.fatalBoundary,
  });
}

async function runWebSearchCommandHandler(options, context) {
  const { runWebSearchCommand } = await context.load('./web-search-cli.js');
  const result = await runWebSearchCommand(options.prompt, await runtimePaths(context));
  context.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

async function runSkillsCommandHandler(options, context) {
  const { runSkillsCommand } = await context.load('./skills-cli.js');
  await runSkillsCommand(options.prompt, await runtimePaths(context), context.stdout);
}

async function runGatewayCommandHandler(options, context) {
  const { runGatewayCommand } = await context.load('./gateway-cli.js');
  const result = await runGatewayCommand(options.prompt, await runtimePaths(context), { input: context.stdin });
  if (options.prompt?.[0] !== 'run') context.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

async function runWebFetchCommandHandler(options, context) {
  const { runWebFetchCommand } = await context.load('./web-fetch-cli.js');
  const result = await runWebFetchCommand(options.prompt, await runtimePaths(context));
  context.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

async function runWebBrowseCommandHandler(options, context) {
  const { runWebBrowseCommand } = await context.load('./web-browse-cli.js');
  const result = await runWebBrowseCommand(options.prompt, await runtimePaths(context));
  context.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

async function runProviderCommandHandler(options, context) {
  const { runProviderBootstrapCommand } = await context.load('./provider/bootstrap.js');
  const result = await runProviderBootstrapCommand(options.prompt, await runtimePaths(context), { input: context.stdin });
  context.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

async function runUninstallCommandHandler(options, context) {
  const { runUninstallCommand } = await context.load('./uninstall-cli.js');
  context.setExitCode(await runUninstallCommand(options.prompt, context.stdout));
}

async function runSecretsCommandHandler(options, context) {
  const { runSecretBrokerCommand } = await context.load('./secret-broker-cli.js');
  await runSecretBrokerCommand(options.prompt, await runtimePaths(context), {
    input: context.stdin, output: context.stdout,
  });
}

async function runIntegrationCommandHandler(options, context) {
  const { runIntegrationCommand } = await context.load('./integration-cli.js');
  await runIntegrationCommand(options.prompt, await runtimePaths(context), {
    output: context.stdout, diagnostics: context.stderr,
  });
}

async function runOpencodeCommandHandler(options, context) {
  const { runOpencodeCommand, opencodeCommandResult } = await context.load('./opencode/cli-operation.js');
  const paths = await runtimePaths(context);
  const result = await runOpencodeCommand(options, paths, {
    output: context.stdout, diagnostics: context.stderr,
  });
  // Why: the managed run worker blocks via signals and normally never returns; usage
  // errors exit 2, lifecycle results print in the same JSON envelope as `gateway`,
  // and a run/serve worker that does return reports its own exit code explicitly —
  // a non-clean stop (the --stdio lease) must not surface as success.
  const mapped = opencodeCommandResult(options, result);
  if (mapped.output !== null) context.stdout.write(`${mapped.output}\n`);
  if (mapped.exitCode !== 0) context.setExitCode(mapped.exitCode);
}

async function runUiCommandHandler(options, context) {
  const { runDesktopUiCommand } = await context.load('./desktop/ui-cli.js');
  const paths = await runtimePaths(context);
  context.setExitCode(await runDesktopUiCommand(options, paths, {
    output: context.stdout, diagnostics: context.stderr,
  }));
}

async function runUpdateCommandHandler(options, context) {
  const { runUpdateCommand } = await context.load('./update-cli.js');
  context.setExitCode(await runUpdateCommand(options.prompt, await runtimePaths(context), {
    input: context.stdin, output: context.stdout, diagnostics: context.stderr,
  }));
}

async function runTuiCommand(options, context) {
  if (!context.stdin.isTTY || !context.stdout.isTTY) {
    throw Object.assign(new Error('interactive terminal required'), { code: 'interactive_terminal_required' });
  }
  const [
    { StructuredLog },
    { loadEffectiveStartupConfiguration, runtimeHookRoots, runtimeSkillRoots },
    { applyLaunchProviderOverrides },
    { runTui },
  ] = await Promise.all([
    context.load('./structured-log.js'), context.load('./startup-configuration.js'),
    context.load('./provider/launch-overrides.js'), context.load('./tui.js'),
  ]);
  const paths = await runtimePaths(context);
  const startupLog = await new StructuredLog({ path: join(paths.logs, RUNTIME_LOG_FILE) }).initialize();
  const effective = await loadEffectiveStartupConfiguration({
    paths, input: context.stdin, output: context.stdout, diagnostics: context.stderr,
    explicitPath: options.manifestPath, workspaceRoot: context.cwd,
    securityAudit: (event) => startupLog.record(event),
  });
  await startupLog.flush();
  const config = applyLaunchProviderOverrides(effective.config, options);
  const configPath = options.manifestPath
    ? resolve(context.cwd, options.manifestPath) : join(paths.config, MANIFEST_FILE);
  await runTui(context.stdin, context.stdout, context.stderr, {
    ...options, ...productOptions(paths), config, configPath, startupProject: effective.project,
    fatalBoundary: context.fatalBoundary, persistedSource: effective.persistedSource,
    sourceSnapshots: effective.sourceSnapshots,
    configurationLaunchOverrides: config.launchOverrides ?? null,
    hookRoots: runtimeHookRoots(paths, effective.project),
    skillRoots: runtimeSkillRoots(paths, effective.project),
  });
  // Why: the audit trail records for the whole session; a flush only before the TUI
  // starts would leave every event recorded since unflushed and losable at shutdown.
  await startupLog.flush();
}

async function runTextCommand(options, context) {
  const [
    { StructuredLog },
    { loadEffectiveStartupConfiguration },
    { applyLaunchProviderOverrides },
    { runPlainText },
  ] = await Promise.all([
    context.load('./structured-log.js'), context.load('./startup-configuration.js'),
    context.load('./provider/launch-overrides.js'), context.load('./plain-text.js'),
  ]);
  const paths = await runtimePaths(context);
  const startupLog = await new StructuredLog({ path: join(paths.logs, RUNTIME_LOG_FILE) }).initialize();
  const loadedConfig = (await loadEffectiveStartupConfiguration({
    paths, input: context.stdin, output: context.stderr, diagnostics: context.stderr,
    explicitPath: options.manifestPath, workspaceRoot: context.cwd,
    securityAudit: (event) => startupLog.record(event),
  })).config;
  const config = applyLaunchProviderOverrides(loadedConfig, options);
  await startupLog.flush();
  const prompt = await readPrompt(context.stdin, options.prompt);
  context.setExitCode(await runPlainText(prompt, context.stdout, context.stderr, {
    ...options, ...productOptions(paths), config, fatalBoundary: context.fatalBoundary,
  }));
}

async function runSessionsCommand(options, context) {
  const { SessionDataManager } = await context.load('./persistence/session-data.js');
  const paths = await runtimePaths(context);
  const args = options.prompt;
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
  else if (action === 'export' && id && value) result = await manager.exportRedacted(id, resolve(context.cwd, value));
  else if (action === 'delete' && id && value) result = await manager.deleteToTrash(id, value);
  else throw Object.assign(new Error('invalid sessions command'), { code: 'invalid_session_command' });
  context.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

const MODE_HANDLERS = Object.freeze({
  headless: runHeadlessCommand,
  websearch: runWebSearchCommandHandler,
  skills: runSkillsCommandHandler,
  gateway: runGatewayCommandHandler,
  webfetch: runWebFetchCommandHandler,
  webbrowse: runWebBrowseCommandHandler,
  provider: runProviderCommandHandler,
  uninstall: runUninstallCommandHandler,
  secrets: runSecretsCommandHandler,
  integration: runIntegrationCommandHandler,
  opencode: runOpencodeCommandHandler,
  ui: runUiCommandHandler,
  update: runUpdateCommandHandler,
  tui: runTuiCommand,
  text: runTextCommand,
  sessions: runSessionsCommand,
});

function cliContext(io) {
  let exitCode = null;
  return {
    stdin: io.stdin ?? process.stdin,
    stdout: io.stdout ?? process.stdout,
    stderr: io.stderr ?? process.stderr,
    cwd: io.cwd ?? process.cwd(),
    load: io.load ?? ((specifier) => import(specifier)),
    runtimePaths: io.runtimePaths,
    getExitCode: () => exitCode,
    setExitCode: (code) => {
      exitCode = code;
      if (typeof io.setExitCode === 'function') io.setExitCode(code);
      else process.exitCode = code;
    },
  };
}

function disposeFatalBoundary(fatalBoundary, context) {
  // Why: cleanup is guarded so a dispose failure can neither replace the primary
  // failure's code and exit status, nor turn a successful run into a crash.
  try {
    fatalBoundary?.dispose?.();
  } catch (cleanup) {
    if (!context.getExitCode()) {
      context.stderr.write(`nna: ${cliErrorCode(cleanup)}\n`);
      context.setExitCode(2);
    }
  }
}

async function runtimePaths(context) {
  if (context.runtimePaths) return context.runtimePaths();
  const [{ loadManagedProviderCredentials }, { loadManagedMcpCredentials }] = await Promise.all([
    context.load('./provider/bootstrap.js'), context.load('./mcp-credentials.js'),
  ]);
  const paths = await ensureUserDataPaths();
  // Why: parallel — the two managed credential stores are independent, and awaiting
  // them sequentially doubles the keychain wait on every subcommand.
  await Promise.all([loadManagedProviderCredentials(paths), loadManagedMcpCredentials(paths)]);
  return paths;
}

function fatalLogPath() {
  try {
    return join(userDataPaths().logs, 'fatal.ndjson');
  } catch {
    return null;
  }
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
