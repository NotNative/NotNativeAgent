// SPDX-License-Identifier: Apache-2.0
import { ContractError } from '../ids.js';

// Why: one surface vocabulary for status emission — a new status-visible surface is
// added here, not by extending a negated !== chain.
const STATUS_SURFACES = new Set(['interactive_tui', 'desktop', 'desktop_subagent']);

export async function acceptEngineText(engine, text, active) {
  assertOutputContext(engine, active);
  // Why: a non-string delta would be silently coerced into the persisted final reply.
  if (typeof text !== 'string') {
    throw new ContractError('engine_text_invalid', 'engine text output requires a string delta');
  }
  active.text += text;
  active.stepText += text;
  await emitEngineText(engine, text, active);
}

export async function emitEngineText(engine, text, active, deltaType = 'text') {
  assertOutputContext(engine, active);
  if (typeof text !== 'string') {
    throw new ContractError('engine_text_invalid', 'engine text output requires a string delta');
  }
  const sequence = active.deltaSequence;
  active.deltaSequence += 1;
  await engine.output({
    version: '1.0', type: 'stream_delta', session_id: engine.sessionId ?? null,
    turn_id: active.turnId, step_id: active.stepId, sequence,
    delta_type: deltaType, text,
  });
}

export async function emitEngineStatus(engine, semanticState, active) {
  assertEngine(engine);
  if (!STATUS_SURFACES.has(engine.surface)) return;
  await engine.output({
    version: '1.0', type: 'state_status', session_id: engine.sessionId ?? null,
    turn_id: active?.turnId ?? null, semantic_state: semanticState,
  });
}

function assertOutputContext(engine, active) {
  assertEngine(engine);
  if (!active || typeof active !== 'object') {
    throw new ContractError('active_turn_required', 'engine output requires an active turn');
  }
}

function assertEngine(engine) {
  if (!engine || typeof engine.output !== 'function') {
    throw new ContractError('engine_output_required', 'engine output boundary is unavailable');
  }
}
