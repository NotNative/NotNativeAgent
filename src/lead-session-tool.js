// SPDX-License-Identifier: Apache-2.0
import { ContractError } from './ids.js';

export const LEAD_DELEGATE_TOOL_NAME = 'lead_delegate';
const MAX_PROMPT_CHARACTERS = 16_000;
const MAX_TITLE_CHARACTERS = 200;
const MAX_SESSION_ID_LENGTH = 256;
const SESSION_ID = /^[A-Za-z0-9_-]{1,256}$/u;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/u;
const ACTIONS = Object.freeze(['create', 'list', 'archive']);

const SCHEMA = Object.freeze({
  type: 'object', additionalProperties: false, required: ['action'],
  properties: {
    action: {
      type: 'string', enum: [...ACTIONS],
      description: 'Operation: create starts a child session, list reports direct child sessions, archive archives one direct child session.',
    },
    prompt: {
      type: 'string', maxLength: MAX_PROMPT_CHARACTERS,
      description: 'Required for create: self-contained task prompt for the child session.',
    },
    title: {
      type: 'string', maxLength: MAX_TITLE_CHARACTERS,
      description: 'Optional create title for the child session, without control characters.',
    },
    session_id: {
      type: 'string', minLength: 1, maxLength: MAX_SESSION_ID_LENGTH,
      description: 'Required for archive: exact direct child session identifier.',
    },
  },
});

export function leadDelegateDefinition(control) {
  if (!control || typeof control.create !== 'function'
    || typeof control.list !== 'function' || typeof control.archive !== 'function') {
    throw new ContractError('invalid_external_tool', 'lead delegation control requires create, list, and archive');
  }
  return {
    name: LEAD_DELEGATE_TOOL_NAME, version: 1,
    purpose: 'Create a child session for delegated work, list child sessions, or archive a child session.',
    sideEffect: 'reversible', scope: 'session_delegation', cancellation: true, timeoutMs: 60_000,
    inputSchema: SCHEMA,
    validate: async (args) => ({
      args: validateLeadDelegateArgs(args), resolved: { source: 'session_delegation' },
    }),
    executor: async (request, signal) => {
      if (signal?.aborted) throw new ContractError('tool_cancelled', 'lead delegation was cancelled');
      const args = request.args;
      let value;
      if (args.action === 'create') value = await control.create(args, signal);
      else if (args.action === 'list') value = await control.list();
      else value = await control.archive(args.session_id);
      if (signal?.aborted) throw new ContractError('tool_cancelled', 'lead delegation was cancelled');
      return { content: JSON.stringify(value), metadata: { action: args.action } };
    },
  };
}

export function validateLeadDelegateArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new ContractError('tool_schema_invalid', 'lead_delegate requires a JSON object containing action');
  }
  const keys = Object.keys(args);
  if (!ACTIONS.includes(args.action)) {
    throw new ContractError('tool_schema_invalid', 'lead_delegate action must be create, list, or archive');
  }
  if (args.action === 'create') return validateCreateArgs(args, keys);
  if (args.action === 'archive') return validateArchiveArgs(args, keys);
  if (keys.some((key) => !['action'].includes(key))) {
    throw new ContractError('tool_schema_invalid', 'lead_delegate list accepts only action');
  }
  return { action: 'list' };
}

function validateCreateArgs(args, keys) {
  if (keys.some((key) => !['action', 'prompt', 'title'].includes(key))) {
    throw new ContractError('tool_schema_invalid', 'lead_delegate create accepts only action, prompt, and title');
  }
  if (typeof args.prompt !== 'string' || !args.prompt.trim()) {
    throw new ContractError('tool_schema_invalid', 'lead_delegate create requires a non-empty prompt');
  }
  const prompt = args.prompt.trim();
  if (prompt.length > MAX_PROMPT_CHARACTERS) {
    throw new ContractError('tool_schema_invalid', `lead_delegate prompt must contain at most ${MAX_PROMPT_CHARACTERS} characters`);
  }
  const result = { action: 'create', prompt };
  if (args.title !== undefined) {
    if (typeof args.title !== 'string') {
      throw new ContractError('tool_schema_invalid', 'lead_delegate title must be text');
    }
    const title = args.title.trim();
    if (!title || title.length > MAX_TITLE_CHARACTERS || CONTROL_CHARACTERS.test(title)) {
      throw new ContractError('tool_schema_invalid', 'lead_delegate title must be non-empty printable text up to 200 characters');
    }
    result.title = title;
  }
  return result;
}

function validateArchiveArgs(args, keys) {
  if (keys.some((key) => !['action', 'session_id'].includes(key))) {
    throw new ContractError('tool_schema_invalid', 'lead_delegate archive accepts only action and session_id');
  }
  if (typeof args.session_id !== 'string' || !SESSION_ID.test(args.session_id)) {
    throw new ContractError('tool_schema_invalid', 'lead_delegate archive requires a valid session_id');
  }
  return { action: 'archive', session_id: args.session_id };
}
