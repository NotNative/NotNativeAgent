// SPDX-License-Identifier: Apache-2.0

const MAX_INTENT_ITEMS = 8;
const MAX_ITEM_BYTES = 8_192;
const MAX_TOTAL_BYTES = 32_768;

export function projectConversationIntent(authority, options = {}) {
  // Why: symmetric with the authority guard — an explicit null options must not throw.
  const anchor = options?.anchor;
  const records = Array.isArray(authority?.intent) ? authority.intent : [];
  const selected = [];
  let remaining = MAX_TOTAL_BYTES;
  for (let index = records.length - 1; index >= 0 && selected.length < MAX_INTENT_ITEMS; index -= 1) {
    const content = takeBytes(records[index]?.content, Math.min(MAX_ITEM_BYTES, remaining));
    if (!content) continue;
    selected.unshift(content);
    remaining -= Buffer.byteLength(content, 'utf8');
    if (remaining <= 0) break;
  }
  retainTurnAnchor(selected, anchor);
  return Object.freeze(selected);
}

// Security contract: this binds untrusted assistant output into the capability-selection
// query. It only ever accepts the last settled assistant message after a bare referential
// approval from the operator, and never crosses a later user message.
export function resolveApprovedAssistantProposal(transcript, instruction) {
  if (!isReferentialApproval(instruction) || !Array.isArray(transcript)) return '';
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const item = transcript[index];
    if (item?.type !== 'message' || item.partial) continue;
    if (item.role === 'user') return '';
    if (item.role === 'assistant') return takeBytes(item.content, MAX_ITEM_BYTES);
  }
  return '';
}

const CONTINUATION_PHRASE = /^(?:(?:please )?(?:continue|proceed|resume|go ahead|carry on|keep going|do it|do that|make it happen|make it so|move forward)|let'?s (?:do it|proceed|move forward))(?: (?:with it|with that|from there|as planned|the task|the work))?$/u;
const ASSENT_PHRASE = /^(?:yes|yeah|yep|ok(?:ay)?|agreed|sounds good|i agree(?: with (?:that|this|your (?:idea|plan|proposal|recommendation)s?))?)$/u;

function isReferentialApproval(value) {
  // Why: normalize before stripping punctuation — "Yes. " must classify like "yes."
  const text = typeof value === 'string' ? value.toLowerCase().trim().replace(/[.!?]+$/u, '').trim() : '';
  if (!text || text.length > 200 || text.includes('\n')) return false;
  // Security: every sentence must itself be a bare approval — a substantive clause
  // followed by "proceed" ("Deploy to production now. proceed") is not referential.
  const sentences = text.split(/[.!?]+\s*/u).filter((part) => part.length > 0);
  return sentences.length > 0 && sentences.every((sentence) => {
    const phrase = sentence.trim();
    return CONTINUATION_PHRASE.test(phrase) || ASSENT_PHRASE.test(phrase);
  });
}

function retainTurnAnchor(selected, value) {
  const anchor = takeBytes(value, MAX_ITEM_BYTES);
  if (!anchor || selected.includes(anchor)) return;
  if (selected.length >= MAX_INTENT_ITEMS) selected.shift();
  selected.unshift(anchor);
  while (projectionBytes(selected) > MAX_TOTAL_BYTES && selected.length > 1) selected.splice(1, 1);
}

function projectionBytes(values) {
  return values.reduce((total, value) => total + Buffer.byteLength(value, 'utf8'), 0);
}

function takeBytes(value, limit) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || limit <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;
  return Buffer.from(text, 'utf8').subarray(0, limit).toString('utf8').replace(/\uFFFD$/u, '');
}
