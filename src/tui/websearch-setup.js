// SPDX-License-Identifier: Apache-2.0
import { createFormOverlay, formEditor, formField, handleFormEditing, parentFrom } from './form-engine.js';
import { createMenuOverlay } from './surface-engine.js';
import { webSearchOverlay } from './websearch-overlay.js';
import { createConfirmationOverlay } from './surface-engine.js';

const FORM_KIND = 'websearch-form';
const PROGRESS_KIND = 'websearch-progress';
const REMOVE_KIND = 'websearch-remove-confirm';
const PROVIDER_KIND = 'websearch-provider-select';

const HOSTED_PROVIDER_CHOICES = Object.freeze([
  { id: 'exa', label: 'Exa', detail: 'Keyless neural/keyword web search; optional EXA_API_KEY' },
  { id: 'firecrawl', label: 'Firecrawl', detail: 'Keyless web search; optional FIRECRAWL_API_KEY' },
  { id: 'parallel', label: 'Parallel', detail: 'Keyless web search; optional PARALLEL_API_KEY' },
  { id: 'tavily', label: 'Tavily', detail: 'Keyless web search; optional TAVILY_API_KEY' },
  { id: 'tinyfish', label: 'TinyFish', detail: 'Keyless web search; optional TINYFISH_API_KEY' },
]);

export function isWebSearchSetupOverlay(overlay) {
  return [FORM_KIND, PROGRESS_KIND, REMOVE_KIND, PROVIDER_KIND].includes(overlay?.kind);
}

export async function beginWebSearchManagementSelection(selected, workspace, overlay) {
  if (overlay?.kind !== 'websearch') return false;
  if (selected?.id?.startsWith('remove-profile:')) {
    const status = await workspace.webSearchStatus(false);
    const profileId = selected.id.slice(15);
    const profile = status.config.profiles.find((item) => item.id === profileId);
    if (!profile) return false;
    workspace.projection.openOverlay(removeConfirmation(profile, parentFrom(overlay)));
    return true;
  }
  if (!['action:configure', 'action:add', 'action:add-hosted'].includes(selected?.id)) return false;
  if (selected.id === 'action:add-hosted') {
    workspace.projection.openOverlay(providerSelect(parentFrom(overlay)));
    return true;
  }
  const status = await workspace.webSearchStatus(false);
  const primary = status.config?.profiles?.[0];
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
  if (overlay.kind === PROVIDER_KIND) return handleProviderSelect(action, workspace, overlay);
  if (overlay.kind === REMOVE_KIND) return handleRemoveAction(action, workspace, overlay);
  if (action.action === 'back') {
    if (overlay.form.stepIndex > 0) {
      workspace.projection.openOverlay(profileForm({ ...overlay.form, stepIndex: overlay.form.stepIndex - 1, formError: null }));
      return true;
    }
    if (overlay.form.operation === 'add-hosted') {
      workspace.projection.openOverlay(providerSelect(overlay.form.returnParent));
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
    const result = form.operation === 'add-hosted'
      ? await workspace.addWebSearchProfile(form.draft.display_name, undefined, {
        provider: form.draft.provider, keyEnv: form.draft.key_env || undefined,
      })
      : form.operation === 'add'
        ? await workspace.addWebSearchProfile(form.draft.display_name, form.draft.endpoint)
        : await workspace.configureWebSearch(form.draft.endpoint, false);
    const adding = form.operation !== 'configure';
    const saved = adding ? result.config.profiles.at(-1) : result.config.profiles[0];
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

async function handleRemoveAction(action, workspace, overlay) {
  if (action.action === 'back' || action.action === 'cancel' || action.action === 'help') {
    await openWebSearchManager(workspace, overlay.returnParent);
    return true;
  }
  if (['history_up', 'history_down'].includes(action.action)) {
    workspace.projection.moveOverlaySelection(action.action === 'history_up' ? -1 : 1);
    return true;
  }
  if (action.action !== 'submit') return true;
  const selected = overlay.items[overlay.selected];
  if (selected.id === 'remove') {
    await workspace.deleteWebSearchProfile(overlay.profileId);
    await openWebSearchManager(workspace, overlay.returnParent, `Removed WebSearch profile ${overlay.profileId}.`);
  } else await openWebSearchManager(workspace, overlay.returnParent);
  return true;
}

function profileForm(form, editor) {
  return createFormOverlay(form, {
    kind: FORM_KIND,
    title: form.operation === 'add' ? 'Add WebSearch fallback' : form.operation === 'add-hosted'
      ? `Add ${HOSTED_PROVIDER_CHOICES.find((item) => item.id === form.draft.provider)?.label ?? form.draft.provider} search provider`
      : 'Configure primary WebSearch',
    extraLines: () => form.operation === 'add-hosted'
      ? ['Leave the key blank to use keyless access.', 'The current configuration remains unchanged unless validation succeeds.']
      : ['Example: http://192.168.1.50:8080', 'The current configuration remains unchanged unless validation succeeds.'],
  }, editor);
}

async function handleProviderSelect(action, workspace, overlay) {
  if (['back', 'cancel', 'help'].includes(action.action)) {
    await openWebSearchManager(workspace, overlay.returnParent);
    return true;
  }
  if (['history_up', 'history_down'].includes(action.action)) {
    workspace.projection.moveOverlaySelection(action.action === 'history_up' ? -1 : 1);
    return true;
  }
  if (action.action !== 'submit') return true;
  const selected = overlay.items[overlay.selected];
  workspace.projection.openOverlay(profileForm({
    operation: 'add-hosted',
    draft: { provider: selected.id, display_name: '', key_env: '' },
    stepIndex: 0, returnParent: overlay.returnParent, formError: null,
    steps: [
      formField('display_name', 'Profile name', 'Enter a memorable name, or leave blank to use the provider name.', { limit: 128, optional: true }),
      formField('key_env', 'API key environment variable', 'ENV_VAR_NAME holding an API key, or leave blank for keyless access.', { limit: 128, optional: true }),
    ],
  }));
  return true;
}

function providerSelect(returnParent) {
  return createMenuOverlay(PROVIDER_KIND, 'Add hosted search provider',
    ['These providers work without a key through their public search endpoints.',
      'Configuring an API key makes that profile the favored one after failures.'],
    HOSTED_PROVIDER_CHOICES.map((item) => ({ ...item, section: 'Providers' })),
    { activeId: HOSTED_PROVIDER_CHOICES[0].id, returnParent });
}

function validationOverlay(form) {
  return Object.freeze({
    kind: PROGRESS_KIND,
    title: 'Validating WebSearch endpoint',
    lines: Object.freeze([form.operation === 'add-hosted'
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

function removeConfirmation(profile, returnParent) {
  return createConfirmationOverlay(REMOVE_KIND, 'Remove WebSearch profile', [
    `Profile   ${profile.display_name}`, `Endpoint  ${profile.endpoint}`,
    '', 'The next profile becomes primary when you remove the current primary.',
  ], [
    { id: 'cancel', label: 'Keep profile', detail: 'Return without changing WebSearch.' },
    { id: 'remove', label: 'Remove profile', detail: 'Delete this endpoint from the fallback chain.' },
  ], { safeId: 'cancel', profileId: profile.id, returnParent });
}

async function openWebSearchManager(workspace, returnParent, message = null, selectedId = 'action:configure') {
  const view = webSearchOverlay(await workspace.webSearchStatus(false), { message, selectedId });
  workspace.projection.openOverlay(returnParent ? { ...view, ...returnParent } : view);
}


