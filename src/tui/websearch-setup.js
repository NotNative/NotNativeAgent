// SPDX-License-Identifier: Apache-2.0
import { createFormOverlay, formEditor, formField, handleFormEditing, parentFrom, availableSecretLabel } from './form-engine.js';
import { createMenuOverlay } from './surface-engine.js';
import { webSearchOverlay } from './websearch-overlay.js';

const FORM_KIND = 'websearch-form';
const PROGRESS_KIND = 'websearch-progress';
const PROVIDER_MENU_KIND = 'websearch-provider-menu';
const KEY_KIND = 'websearch-key-select';
const SECRET_KIND = 'websearch-secret-select';

const HOSTED_PROVIDER_CHOICES = Object.freeze([
  { id: 'exa', label: 'Exa', detail: 'Keyless neural/keyword web search; optional EXA_API_KEY' },
  { id: 'firecrawl', label: 'Firecrawl', detail: 'Keyless web search; optional FIRECRAWL_API_KEY' },
  { id: 'parallel', label: 'Parallel', detail: 'Keyless web search; optional PARALLEL_API_KEY' },
  { id: 'tavily', label: 'Tavily', detail: 'Keyless web search; optional TAVILY_API_KEY' },
  { id: 'tinyfish', label: 'TinyFish', detail: 'Keyless web search; optional TINYFISH_API_KEY' },
]);

export function isWebSearchSetupOverlay(overlay) {
  return [FORM_KIND, PROGRESS_KIND, PROVIDER_MENU_KIND, KEY_KIND, SECRET_KIND].includes(overlay?.kind);
}

export async function beginWebSearchManagementSelection(selected, workspace, overlay) {
  if (overlay?.kind !== 'websearch') return false;
  if (selected?.id?.startsWith('provider:')) {
    const identity = selected.id.slice(9);
    const status = await workspace.webSearchStatus(false);
    const profile = status.config.profiles.find((item) => item.id === identity) ?? null;
    const provider = profile?.provider ?? identity;
    workspace.projection.openOverlay(providerMenu(parentFrom(overlay), provider, profile,
      status.config.profiles[0]?.id ?? null));
    return true;
  }
  if (selected?.id?.startsWith('restore-hosted:')) {
    await restoreProvider(workspace, selected.id.slice(15), parentFrom(overlay), selected.id);
    return true;
  }
  if (selected?.id?.startsWith('key:')) {
    const profileId = selected.id.slice(4);
    const status = await workspace.webSearchStatus(false);
    const profile = status.config.profiles.find((item) => item.id === profileId);
    if (!profile) return false;
    workspace.projection.openOverlay(keySelect(parentFrom(overlay), profile.provider, profile));
    return true;
  }
  if (selected?.id === 'action:enable') {
    await workspace.enableWebSearch();
    await openWebSearchManager(workspace, parentFrom(overlay), 'WebSearch enabled; the configured chain is active.', 'action:enable');
    return true;
  }
  if (!['action:configure', 'action:add'].includes(selected?.id)) return false;
  const status = await workspace.webSearchStatus(false);
  const primary = status.config?.profiles?.find((item) => item.provider === 'searxng') ?? null;
  const adding = selected.id === 'action:add';
  workspace.projection.openOverlay(profileForm({
    operation: adding ? 'add' : 'configure',
    draft: adding ? { display_name: '', endpoint: '' } : { endpoint: primary?.managed ? '' : primary?.endpoint ?? '' },
    stepIndex: 0, returnParent: parentFrom(overlay), formError: null,
    steps: adding ? [
      formField('display_name', 'Profile name', 'Enter a memorable name for this fallback.', { limit: 128 }),
      endpointField(),
    ] : [endpointField()],
  }));
  return true;
}

export async function handleWebSearchSetupAction(action, workspace) {
  const overlay = workspace.projection.overlay;
  if (!isWebSearchSetupOverlay(overlay)) return false;
  if (overlay.kind === PROGRESS_KIND) return true;
  if (overlay.kind === PROVIDER_MENU_KIND) return handleProviderMenuAction(action, workspace, overlay);
  if (overlay.kind === KEY_KIND) return handleKeySelect(action, workspace, overlay);
  if (overlay.kind === SECRET_KIND) return handleSavedSecretSelect(action, workspace, overlay);
  if (action.action === 'back') {
    if (overlay.form.stepIndex > 0) {
      workspace.projection.openOverlay(profileForm({ ...overlay.form, stepIndex: overlay.form.stepIndex - 1, formError: null }));
      return true;
    }
    if (['add-hosted', 'bind-key'].includes(overlay.form.operation)) {
      workspace.projection.openOverlay(keySelect(overlay.form.returnParent, overlay.form.draft.provider,
        overlay.form.operation === 'bind-key' ? overlay.form.draft : null));
      return true;
    }
    await openWebSearchManager(workspace, overlay.form.returnParent);
    return true;
  }
  if (['cancel', 'help'].includes(action.action)) {
    workspace.projection.closeOverlay();
    return true;
  }
  if (action.action === 'submit') return submitWebSearchForm(workspace, overlay);
  if (handleFormEditing(action, overlay.editor)) {
    workspace.projection.openOverlay(profileForm(overlay.form, overlay.editor));
  }
  return true;
}

async function submitWebSearchForm(workspace, overlay) {
  const step = overlay.form.steps[overlay.form.stepIndex];
  const value = overlay.editor.text.trim();
  if (!value && step.optional !== true) {
    workspace.projection.openOverlay(profileForm({
      ...overlay.form, formError: `${step.label} cannot be empty.`,
    }, overlay.editor));
    return true;
  }
  const resolved = value || hostedDefaultName(overlay.form, step.key);
  const form = { ...overlay.form, draft: { ...overlay.form.draft, [step.key]: resolved }, formError: null };
  if (form.stepIndex < form.steps.length - 1) {
    workspace.projection.openOverlay(profileForm({ ...form, stepIndex: form.stepIndex + 1 }));
    return true;
  }
  workspace.projection.openOverlay(validationOverlay(form));
  try {
    const credential = form.mode === 'key-new'
      ? await newVaultCredential(form, workspace) : staticCredential(form);
    const result = form.operation === 'bind-key'
      ? await workspace.bindWebSearchProviderKey(form.draft.provider, credential)
      : form.operation === 'add-hosted'
        ? await workspace.addWebSearchProfile(form.draft.display_name, undefined, {
          provider: form.draft.provider, key: credential,
        })
        : form.operation === 'add'
          ? await workspace.addWebSearchProfile(form.draft.display_name, form.draft.endpoint)
          : await workspace.configureWebSearch(form.draft.endpoint, false);
    const adding = ['bind-key', 'add-hosted', 'add'].includes(form.operation);
    const saved = form.operation === 'bind-key'
      ? result.config.profiles.find((item) => item.provider === form.draft.provider)
      : adding ? result.config.profiles.at(-1) : result.config.profiles[0];
    await openWebSearchManager(workspace, form.returnParent,
      `${saved.display_name} validated and saved at ${saved.provider === 'searxng' ? saved.endpoint : saved.provider}.`,
      adding ? `test:${saved.id}` : 'action:configure');
  } catch (error) {
    workspace.projection.openOverlay(profileForm({ ...form, formError: error.message }, overlay.editor));
  }
  return true;
}

function hostedDefaultName(form, key) {
  if (form.operation !== 'add-hosted' || key !== 'display_name') return '';
  return HOSTED_PROVIDER_CHOICES.find((item) => item.id === form.draft.provider)?.label ?? form.draft.provider;
}

// Why: the key value itself exists only inside these functions' scope; the persisted
// draft carries the binding (vault record or environment name), never the credential.
function staticCredential(form) {
  if (!['add-hosted', 'bind-key'].includes(form.operation)) return undefined;
  if (form.mode === 'key-environment') return { source: 'environment', name: form.draft.key_env };
  return form.draft.key;
}

async function newVaultCredential(form, workspace) {
  const secret = await workspace.createSecret({
    label: await availableSecretLabel(workspace, `${form.draft.display_name}-WebSearch`),
    kind: 'api_key', fields: { api_key: form.draft.key_value },
  });
  return { source: 'secret', secretId: secret.id, field: 'api_key' };
}

async function restoreProvider(workspace, provider, parent, selectedId) {
  workspace.projection.openOverlay(validationOverlay({ operation: 'restore-hosted',
    draft: { provider }, returnParent: parent }));
  try {
    const result = await workspace.addWebSearchProfile(HOSTED_PROVIDER_CHOICES
      .find((item) => item.id === provider)?.label ?? provider, undefined, { provider });
    const restored = result.config.profiles.find((item) => item.provider === provider);
    await openWebSearchManager(workspace, parent,
      `${restored.display_name} validated and restored to the chain (keyless).`, `test:${restored.id}`);
  } catch (error) {
    workspace.projection.openOverlay(webSearchOverlay(
      await workspace.webSearchStatus(false), { message: error.message, selectedId: selectedId }));
  }
}

// Why: each online provider gets one quiet roster row on the main menu and its own
// sub-menu for actions, so the main menu stays three short sections.
function providerMenu(returnParent, provider, profile, primaryId = null) {
  const name = HOSTED_PROVIDER_CHOICES.find((item) => item.id === provider)?.label ?? provider;
  const items = [];
  if (profile) {
    const disabled = profile.disabled === true;
    items.push({ id: `test:${profile.id}`, label: 'Validate now', detail: 'Run a bounded search against this provider' });
    items.push({ id: `key:${profile.id}`, label: profile.key ? 'Change API key' : 'Add API key',
      detail: profile.key ? 'Replace or clear this credential' : 'Optional; a keyed profile is favored after failures' });
    if (!disabled && profile.id !== primaryId) {
      items.push({ id: `promote:${profile.id}`, label: 'Make primary', detail: 'Move this provider to the front of the fallback chain' });
    }
    // Why: a provider leaves the chain by being disabled — it stays configured and
    // listed, so the operator can inspect it and enable it again.
    items.push(disabled
      ? { id: `enable-provider:${profile.id}`, label: 'Enable provider', detail: 'Prove the provider answers, then return it to the chain' }
      : { id: `disable-provider:${profile.id}`, label: 'Disable provider', detail: 'Take this provider out of the chain; it stays configured' });
  } else {
    items.push({ id: `restore-hosted:${provider}`, label: 'Restore keyless',
      detail: 'Return the keyless default to the fallback chain' });
  }
  return createMenuOverlay(PROVIDER_MENU_KIND, `${name} search provider`, [
    profile ? `State  ${profile.key ? (profile.key.source === 'environment' ? `key: ${profile.key.name}` : 'key: Secret vault') : 'keyless'}` : 'State  removed — not in the chain',
  ], items, { returnParent, providerId: provider, activeId: items[0]?.id });
}

async function handleProviderMenuAction(action, workspace, overlay) {
  const parent = overlay.returnParent;
  if (['back', 'cancel', 'help'].includes(action.action)) {
    await openWebSearchManager(workspace, parent);
    return true;
  }
  if (['history_up', 'history_down'].includes(action.action)) {
    workspace.projection.moveOverlaySelection(action.action === 'history_up' ? -1 : 1);
    return true;
  }
  if (action.action !== 'submit') return true;
  const id = overlay.items[overlay.selected].id;
  if (id.startsWith('key:')) {
    const status = await workspace.webSearchStatus(false);
    const profile = status.config.profiles.find((item) => item.id === id.slice(4));
    if (!profile) return false;
    workspace.projection.openOverlay(keySelect(parent, profile.provider, profile));
    return true;
  }
  if (id.startsWith('restore-hosted:')) {
    await restoreProvider(workspace, id.slice(15), parent, id);
    return true;
  }
  if (id.startsWith('disable-provider:') || id.startsWith('enable-provider:')) {
    const profileId = id.slice(id.indexOf(':') + 1);
    const result = await workspace.setWebSearchProviderState(profileId, id.startsWith('disable-provider:'));
    const status = result.config;
    const profile = status.profiles.find((item) => item.id === profileId) ?? null;
    workspace.projection.openOverlay(providerMenu(parent, overlay.providerId, profile,
      status.profiles[0]?.id ?? null));
    workspace.projection.showNotice('websearch', id.startsWith('disable-provider:')
      ? 'The provider was disabled and stays configured.' : 'The provider was validated and returned to the chain.');
    return true;
  }
  try {
    if (id.startsWith('test:')) await workspace.webSearchStatus(true, id.slice(5));
    else if (id.startsWith('promote:')) await workspace.setPrimaryWebSearchProfile(id.slice(8));
    else return false;
  } catch (error) {
    const status = await workspace.webSearchStatus(false);
    const profile = status.config.profiles.find((item) => item.provider === overlay.providerId) ?? null;
    workspace.projection.openOverlay(providerMenu(parent, overlay.providerId, profile,
      status.config.profiles[0]?.id ?? null));
    workspace.projection.showNotice('websearch', error.message);
    return true;
  }
  const status = await workspace.webSearchStatus(false);
  const profile = status.config.profiles.find((item) => item.provider === overlay.providerId) ?? null;
  workspace.projection.openOverlay(providerMenu(parent, overlay.providerId, profile,
    status.config.profiles[0]?.id ?? null));
  workspace.projection.showNotice('websearch', id.startsWith('test:')
    ? 'Profile validation completed.' : 'The selected profile is now primary.');
  return true;
}

function profileForm(form, editor) {
  return createFormOverlay(form, {
    kind: FORM_KIND,
    title: form.operation === 'add' ? 'Add WebSearch fallback' : form.operation === 'add-hosted'
      ? `Add ${HOSTED_PROVIDER_CHOICES.find((item) => item.id === form.draft.provider)?.label ?? form.draft.provider} search provider`
      : form.operation === 'bind-key'
        ? `Authenticate ${HOSTED_PROVIDER_CHOICES.find((item) => item.id === form.draft.provider)?.label ?? form.draft.provider} search provider`
        : 'Configure primary WebSearch',
    extraLines: () => ['add-hosted', 'bind-key'].includes(form.operation)
      ? ['The current configuration remains unchanged unless validation succeeds.']
      : ['Example: http://192.168.1.50:8080', 'The current configuration remains unchanged unless validation succeeds.'],
  }, editor);
}

async function handleKeySelect(action, workspace, overlay) {
  const parent = overlay.returnParent;
  if (['back', 'cancel', 'help'].includes(action.action)) {
    await openWebSearchManager(workspace, parent);
    return true;
  }
  if (['history_up', 'history_down'].includes(action.action)) {
    workspace.projection.moveOverlaySelection(action.action === 'history_up' ? -1 : 1);
    return true;
  }
  if (action.action !== 'submit') return true;
  const selected = overlay.items[overlay.selected].id;
  if (selected === 'saved') {
    workspace.projection.openOverlay(await savedSecretMenu(parent, overlay.providerId, workspace, overlay.profile));
    return true;
  }
  if (selected === 'keyless') {
    if (!overlay.profile?.key) {
      await openWebSearchManager(workspace, parent, `${overlay.profile.display_name} is already keyless.`);
      return true;
    }
    await bindProviderCredential(workspace, parent, overlay.providerId, overlay.profile, undefined);
    return true;
  }
  const mode = selected === 'new' ? 'key-new' : 'key-environment';
  workspace.projection.openOverlay(hostedForm(parent, overlay.providerId, mode, undefined, overlay.profile));
  return true;
}

// Why: a credential that needs no typed input (a saved secret, or clearing the key)
// binds straight from its menu; typed paths go through the one-field form first.
async function bindProviderCredential(workspace, parent, providerId, profile, credential) {
  workspace.projection.openOverlay(validationOverlay({ operation: 'bind-key', mode: 'key-direct',
    draft: { provider: providerId, display_name: profile.display_name }, returnParent: parent }));
  try {
    const result = await workspace.bindWebSearchProviderKey(providerId, credential);
    const bound = result.config.profiles.find((item) => item.provider === providerId);
    await openWebSearchManager(workspace, parent,
      `${bound.display_name} validated and saved at ${bound.provider}.`, `test:${bound.id}`);
  } catch (error) {
    workspace.projection.openOverlay(webSearchOverlay(await workspace.webSearchStatus(false),
      { message: error.message }));
  }
}

async function handleSavedSecretSelect(action, workspace, overlay) {
  const parent = overlay.returnParent;
  if (['back', 'cancel', 'help'].includes(action.action)) {
    workspace.projection.openOverlay(keySelect(parent, overlay.providerId, overlay.profile));
    return true;
  }
  if (['history_up', 'history_down'].includes(action.action)) {
    workspace.projection.moveOverlaySelection(action.action === 'history_up' ? -1 : 1);
    return true;
  }
  if (action.action !== 'submit') return true;
  const [secretId, field] = overlay.items[overlay.selected].id.split('#');
  await bindProviderCredential(workspace, overlay.returnParent, overlay.providerId, overlay.profile,
    { source: 'secret', secretId, field });
  return true;
}

function hostedForm(returnParent, providerId, mode, key, profile = null) {
  // Why: binding a key to a standing profile keeps its name and identity — only the
  // credential question is asked; adding a profile names it first.
  const binding = profile !== null;
  const steps = binding ? [] : [formField('display_name', 'Profile name',
    'Enter a memorable name, or leave blank to use the provider name.', { limit: 128, optional: true })];  if (mode === 'key-new') {
    steps.push(formField('key_value', 'API key', 'Paste the key. NNA will encrypt it in the Secret vault.', { secret: true, limit: 20_000 }));
  } else if (mode === 'key-environment') {
    steps.push(formField('key_env', 'API key environment variable', 'ENV_VAR_NAME holding the API key.', { limit: 128 }));
  }
  return profileForm({
    operation: binding ? 'bind-key' : 'add-hosted', mode,
    draft: { provider: providerId, display_name: profile?.display_name ?? '', ...(key ? { key } : {}) },
    stepIndex: 0, returnParent, formError: null, steps,
  });
}

function keySelect(returnParent, providerId, profile = null) {
  return createMenuOverlay(KEY_KIND, 'Hosted provider authentication', [
    'Choose how this provider authenticates. Keyless access needs no key.',
    'A configured key makes the profile the favored one after failures.',
  ], [
    { id: 'keyless', label: profile?.key ? 'Clear the key (stay keyless)' : 'Keyless access', detail: 'Use the provider without an API key' },
    { id: 'new', label: 'Enter a new API key', detail: 'Encrypt a new credential in the Secret vault and use it here' },
    { id: 'saved', label: 'Select a saved secret', detail: 'Use an enabled single-value credential already stored in NNA' },
    { id: 'environment', label: 'Use environment variable', detail: 'Advanced: read a credential managed outside NNA' },
  ], { returnParent, providerId, profile, activeId: 'keyless' });
}

async function savedSecretMenu(returnParent, providerId, workspace, profile = null) {
  const secrets = (await workspace.listSecrets()).filter((secret) => secret.enabled
    && ['api_key', 'token', 'text'].includes(secret.kind) && secret.fields.length === 1);
  return createMenuOverlay(SECRET_KIND, 'Select hosted provider credential', [
    'Choose an enabled single-value secret. Stored values remain hidden.',
  ], secrets.map((secret) => ({
    id: `${secret.id}#${secret.fields[0]}`, label: secret.label,
    detail: `${secret.kind.replaceAll('_', ' ')} · field ${secret.fields[0]}`,
  })), { returnParent, providerId, profile });
}

function validationOverlay(form) {
  return Object.freeze({
    kind: PROGRESS_KIND,    title: 'Validating WebSearch endpoint',
    lines: Object.freeze([['add-hosted', 'bind-key', 'restore-hosted'].includes(form.operation)
      ? `Running a bounded ${form.draft.provider} search…`
      : `Connecting to ${form.draft.endpoint}`, '', 'The current configuration remains unchanged unless validation succeeds.']),
    items: Object.freeze([]), selected: 0, offset: 0, navigation: 'progress',
    form: Object.freeze(form), editor: formEditor('', 2_048),
  });
}

function endpointField() {
  return formField('endpoint', 'SearXNG endpoint URL',
    'Enter a base URL. NNA will run a bounded JSON search before saving it.', { limit: 2_048 });
}

async function openWebSearchManager(workspace, returnParent, message = null, selectedId = 'action:configure') {
  const view = webSearchOverlay(await workspace.webSearchStatus(false), { message, selectedId });
  workspace.projection.openOverlay(returnParent ? { ...view, ...returnParent } : view);
}


