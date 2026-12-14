// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { redactText } from './redaction.js';

const MAX_ITEMS = 48;
const MAX_ITEM_BYTES = 4_096;
const MAX_TOTAL_BYTES = 24_576;
const MAX_TURN_ID_LENGTH = 256;
const ASSEMBLED_BY = 'nna';
const LANE_SOURCE = 'session_transcript';
const TRUST_BY_ROLE = Object.freeze({
  user: 'authenticated_utterance', assistant: 'untrusted_model',
});

export const EMPTY_CONVERSATION_TEXT_LANE = Object.freeze({
  assembled_by: ASSEMBLED_BY, source: LANE_SOURCE,
  item_count: 0, omitted_items: 0, content_bytes: 0,
  items: Object.freeze([]),
});

// Security: NNA owns every transcript write. A `user` record can originate only from
// authenticated ingress and an `assistant` record only from provider output, so role
// attribution is a mechanical fact, not a claim inside the text. The lane certifies
// utterance fidelity and order; it never grants authority. Authority stays in the
// authenticated intent records a decision must cite. A `user` item may carry an
// `authority_sequence`: the deterministic binding from that certified utterance to the
// authenticated intent record that engine ingress created from the exact same text.
// The binding is attached only when the rendered text is byte-identical to the
// utterance (no redaction or truncation rewrote it) and the turn identity survived the
// bound — otherwise the certification would be unverifiable exactly where it matters.
// The binding points at authority; it is not itself authority. Byte bounds omit older
// utterances and the omission count remains visible.
export function buildConversationTextLane(transcript, authorityIntents = []) {
  const records = Array.isArray(transcript) ? transcript : [];
  const intents = Array.isArray(authorityIntents) ? authorityIntents : [];
  // Why: one lookup instead of a filtered scan per eligible utterance — the intents are
  // fixed for the call, and the exact-one-match rule becomes a count on the key.
  const intentIndex = new Map();
  for (const intent of intents) {
    if (typeof intent?.turnId !== 'string' || intent.turnId.length === 0
      || typeof intent?.content !== 'string') continue;
    const key = `${intent.turnId}\u0000${intent.content.trim()}`;
    const entry = intentIndex.get(key);
    if (entry) entry.count += 1;
    else intentIndex.set(key, { count: 1, sequence: Number.isSafeInteger(intent.sequence) ? intent.sequence : null });
  }
  const eligible = [];
  for (let index = 0; index < records.length; index += 1) {
    if (laneCandidate(records[index])) eligible.push(records[index]);
  }
  const selected = [];
  let remaining = MAX_TOTAL_BYTES;
  for (let index = eligible.length - 1; index >= 0 && selected.length < MAX_ITEMS && remaining > 0; index -= 1) {
    const record = eligible[index];
    const content = takeBytes(redactText(record.content), MAX_ITEM_BYTES);
    if (!content) continue;
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > remaining) break;
    remaining -= bytes;
    const turnId = boundedIdentity(record.turnId);
    const sequence = record.role === 'user' && content === record.content.trim() && turnId !== null
      ? sequenceFor(`${record.turnId}\u0000${record.content.trim()}`, intentIndex) : null;
    selected.unshift({
      index: 0, role: record.role, turn_id: turnId,
      trust: TRUST_BY_ROLE[record.role], content,
      ...(sequence === null ? {} : { authority_sequence: sequence }),
      content_sha256: createHash('sha256').update(content).digest('hex'),
    });
  }
  selected.forEach((item, position) => {
    item.index = position;
  });
  const contentBytes = MAX_TOTAL_BYTES - remaining;
  return Object.freeze({
    assembled_by: ASSEMBLED_BY, source: LANE_SOURCE,
    item_count: selected.length, omitted_items: eligible.length - selected.length,
    content_bytes: contentBytes,
    items: Object.freeze(selected.map((item) => Object.freeze(item))),
  });
}

function laneCandidate(record) {
  return record?.type === 'message' && record.partial !== true
    && Object.hasOwn(TRUST_BY_ROLE, record.role)
    && typeof record.content === 'string' && record.content.length > 0;
}

function boundedIdentity(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_TURN_ID_LENGTH ? value : null;
}

// Security: the engine persists an operator utterance into the transcript and into an
// authenticated intent record as the same string in the same turn, so exact text plus
// exact turn identity is a mechanical fact. When the same turn carried the same text
// more than once, this stays silent rather than guessing; an unbound lane item still
// never grants permission.
function sequenceFor(key, intentIndex) {
  const entry = intentIndex.get(key);
  return entry?.count === 1 ? entry.sequence : null;
}

function takeBytes(value, limit) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || limit <= 0) return '';
  if (Buffer.byteLength(text, 'utf8') <= limit) return text;
  return Buffer.from(text, 'utf8').subarray(0, limit).toString('utf8').replace(/\uFFFD$/u, '');
}
