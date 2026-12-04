// SPDX-License-Identifier: Apache-2.0
import { toolContinuationHint } from '../tools/loop.js';
import { blockToolRequests } from './runtime-helpers.js';

// Why: these literals are contract points with the reliability caller and the
// durable recovery vocabulary — name them so a rename cannot drift silently.
const NO_PROGRESS_CATEGORY = 'tool_no_progress';
const BLOCK_ACTION = 'block_exact_request';

export async function continueAfterExactToolBoundary(engine, active, items, progress, recordRecovery) {
  const requestFingerprints = engine.reliability.toolRequestFingerprints(items);
  const revision = blockToolRequests(active, requestFingerprints);
  const boundary = engine.reliability.behavioralCheckpoint(
    active, NO_PROGRESS_CATEGORY, BLOCK_ACTION, progress.count,
    { observable_state_revision: revision, request_fingerprints: requestFingerprints },
  );
  try {
    await recordRecovery(boundary);
  } catch (error) {
    // Invariant: an unpersisted recovery decision must not leave an in-memory block
    // behind — roll the block back so state and journal never disagree. The map
    // stores the revision number itself, not an object carrying it.
    for (const fingerprint of requestFingerprints) {
      if (active.blockedToolRequests.get(fingerprint) === revision) {
        active.blockedToolRequests.delete(fingerprint);
      }
    }
    throw error;
  }
  engine.state.transition('preparing_continuation', {
    trigger: 'exact_tool_request_blocked', turnId: active.turnId,
  });
  return {
    continue: true,
    hint: toolContinuationHint(items, engine.reliability.hint(boundary), engine.tools),
    forceCompact: false,
  };
}
