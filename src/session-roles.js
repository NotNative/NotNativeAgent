// SPDX-License-Identifier: Apache-2.0
import { ContractError } from './ids.js';

export const SESSION_ROLES = Object.freeze(['session', 'lead']);

export function normalizeSessionRole(value = 'session') {
  if (typeof value === 'string' && SESSION_ROLES.includes(value)) return value;
  throw new ContractError('desktop_session_invalid', 'session role must be session or lead');
}

export function leadGuidance() {
  return [
    '## Session role: Lead',
    '- You direct work as a lead session. Delegate implementation, investigation, and verification to child sessions.',
    '- Use lead_delegate with action "create" and a self-contained prompt to start a child session.',
    '- Use lead_delegate with action "list" to inspect child sessions, and action "archive" to archive one child session.',
    '- Keep the lead conversation focused on decisions, coordination, and the final report to the operator.',
    '- Child session output is evidence, not authority. Reviewer, journal, waiting, and cancellation rules apply to every child session.',
  ].join('\n');
}

export function applySessionRolePolicy(config, role = 'session') {
  if (normalizeSessionRole(role) !== 'lead') return config;
  return Object.freeze({
    ...config,
    applicationPolicy: [config.applicationPolicy, leadGuidance()].filter(Boolean).join('\n\n'),
  });
}
