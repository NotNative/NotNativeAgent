// SPDX-License-Identifier: Apache-2.0
const PROFILE_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;

export const PROVIDER_FORM_FIELDS = Object.freeze([
  'profileId', 'endpoint', 'model', 'contextLimit', 'outputLimit',
]);

export function emptyProviderForm() {
  return {
    profileId: '', name: '', endpoint: '', model: '',
    credentialEnv: '', contextLimit: '', outputLimit: '',
  };
}

export function providerFormFromProfile(profile) {
  const context = profile?.contextLimitBytes ?? profile?.context_limit_bytes ?? null;
  const output = profile?.outputLimitTokens ?? profile?.output_limit_tokens ?? null;
  return {
    profileId: profile?.providerId ?? profile?.profile_id ?? '',
    name: profile?.name ?? profile?.display_name ?? '',
    endpoint: profile?.endpoint ?? '',
    model: profile?.model ?? '',
    credentialEnv: profile?.credentialEnv ?? profile?.credential_env ?? '',
    contextLimit: Number.isSafeInteger(context) ? String(context) : '',
    outputLimit: Number.isSafeInteger(output) ? String(output) : '',
  };
}

export function validateProviderForm(form, editing = false) {
  const fieldErrors = {};
  const profileId = String(form?.profileId ?? '').trim();
  const endpoint = String(form?.endpoint ?? '').trim();
  const model = String(form?.model ?? '').trim();
  if (!editing) {
    if (!profileId) fieldErrors.profileId = 'Profile ID is required.';
    else if (!PROFILE_ID_PATTERN.test(profileId)) {
      fieldErrors.profileId = 'Profile ID must use letters, numbers, underscores, or hyphens (max 64).';
    }
  }
  if (!endpoint) fieldErrors.endpoint = 'Endpoint is required.';
  if (!model) fieldErrors.model = 'Model is required.';
  const contextError = limitError(form?.contextLimit);
  if (contextError) fieldErrors.contextLimit = `Context limit bytes ${contextError}`;
  const outputError = limitError(form?.outputLimit);
  if (outputError) fieldErrors.outputLimit = `Output limit tokens ${outputError}`;
  const firstField = PROVIDER_FORM_FIELDS.find((field) => fieldErrors[field]) ?? null;
  const message = Object.values(fieldErrors).join(' ') || null;
  return { fieldErrors, firstField, message };
}

function limitError(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  if (!/^\d+$/u.test(text)) return 'must be a positive whole number.';
  const number = Number(text);
  if (!Number.isSafeInteger(number) || number < 1) return 'must be a positive whole number.';
  return null;
}

export function providerFormBody(form) {
  const body = {
    display_name: String(form?.name ?? '').trim() || undefined,
    endpoint: String(form?.endpoint ?? '').trim(),
    model: String(form?.model ?? '').trim(),
    credential_env: String(form?.credentialEnv ?? '').trim() || null,
  };
  const context = String(form?.contextLimit ?? '').trim();
  const output = String(form?.outputLimit ?? '').trim();
  if (context) body.context_limit_bytes = Number(context);
  if (output) body.output_limit_tokens = Number(output);
  return body;
}
