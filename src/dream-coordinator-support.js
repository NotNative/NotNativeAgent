// SPDX-License-Identifier: Apache-2.0
// Why: dream stage evidence shaping and NNM hook-version support are one cohesive unit;
// keeping them out of dream-coordinator.js lets each file stay under the 500-line gate.
import { createHash } from 'node:crypto';
import { diagnoseDreamEvidence } from './dream-diagnosis.js';
import { governanceFingerprint } from './governance/contracts.js';

export function terminalEvidence(row) {
  return ['succeeded', 'failed', 'cancelled', 'timed_out', 'denied', 'skipped', 'unknown_effect'].includes(row.status);
}
export function telemetryStatus(state) {
  return state === 'completed' ? 'succeeded' : state;
}
export function evidencePacket(rows) {
  const counts = {}, reasons = {}, turns = new Set(), sessions = new Set();
  for (const row of rows) {
    counts[row.status] = (counts[row.status] ?? 0) + 1;
    if (row.reason_code) reasons[row.reason_code] = (reasons[row.reason_code] ?? 0) + 1;
    if (row.turn_id) turns.add(row.turn_id);
    if (row.session_id) sessions.add(row.session_id);
  }
  return {
    records: rows.length, turns: turns.size, sessions: sessions.size, counts, reasons,
    turn_refs: [...turns].slice(-256), session_refs: [...sessions].slice(-64),
    diagnosis: diagnoseDreamEvidence(rows),
  };
}
export function workspaceKey(root) {
  return createHash('sha256').update(root).digest('hex').slice(0, 32);
}
export function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
export function cancelled() {
  return Object.assign(new Error('dream stage cancelled by foreground activity'), { code: 'dream_cancelled' });
}
export function nnmHook(health) {
  return health?.bundles?.find((item) => item.bundle === 'notnative-memory' && item.status === 'loaded') ?? null;
}
// Why: named — the receipt-admission grace window is a contract timing value, not an
// inline detail of one stage.
export const NNM_RECEIPT_ADMISSION_WAIT_MS = 900_000;
// Why: named contract floors — a hook version bump is one constant edit, not a
// rewrite of two copies of the same comparison skeleton.
export const MIN_RECEIPT_HOOK_VERSION = [1, 5, 2];
export const MIN_HYGIENE_HOOK_VERSION = [1, 6];

export function versionAtLeast(version, floor) {
  const parts = String(version ?? '').split('.').map(Number);
  if (parts.length !== 3 || !parts.every(Number.isSafeInteger)) return false;
  for (let index = 0; index < floor.length; index += 1) {
    if (parts[index] > floor[index]) return true;
    if (parts[index] < floor[index]) return false;
  }
  return true;
}

export function supportsReceipts(version) {
  return versionAtLeast(version, MIN_RECEIPT_HOOK_VERSION);
}
export function supportsHygiene(version) {
  return versionAtLeast(version, MIN_HYGIENE_HOOK_VERSION);
}
export async function registerProjectDecisions(engine, decisions, scope, signal) {
  const evidenceRefs = [], sections = {};
  for (const decision of decisions) {
    if (signal.aborted) throw cancelled();
    const contentFingerprint = governanceFingerprint(decision.statement);
    const evidence = await engine.governance.registerEvidence({
      id: `evidence:operator-project-knowledge:${decision.turnId}:${contentFingerprint.slice(0, 24)}`,
      kind: 'operator_project_knowledge', origin: 'operator', trust: 'authority',
      state: 'active', freshness: 'current', conflict: 'none',
      sourceRef: `turn:${decision.turnId}`, sourceFingerprint: decision.turnId,
      contentFingerprint, scope, observedAt: Date.now(),
      attributes: { destination: 'project_memory', section: decision.section },
    });
    evidenceRefs.push(evidence.id);
    (sections[decision.section] ??= []).push(decision.statement);
  }
  return { evidenceRefs, sections };
}
