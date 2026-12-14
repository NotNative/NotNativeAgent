// SPDX-License-Identifier: Apache-2.0

// Invariant: a fenced gateway request cannot pass admission after its fence commits.
export async function withGatewayAdmission(session, operation) {
  const prior = session.gatewayAdmissionTail ?? Promise.resolve();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  session.gatewayAdmissionTail = prior.then(() => gate, () => gate);
  // Why: a poisoned tail (a previous caller's rejection) must not reject this caller
  // before its own operation runs, nor skip the release that unblocks the chain.
  await prior.catch(() => undefined);
  try {
    return await operation();
  }
  finally {
    release();
  }
}

const FENCE_RECORD_TYPE = 'gateway_submission_fence';

export async function gatewayFences(session) {
  if (!session.gatewayFences) {
    // Why: the same guards as the session-broker loader — an ephemeral or
    // partially built session takes the in-memory path instead of a TypeError.
    if (!session.engine?.store || typeof session.engine.store.readRecords !== 'function') {
      session.gatewayFences = new Set();
    } else {
      session.gatewayFencesLoading ??= session.engine.store.readRecords().then(({ records }) => new Set(
        records.filter((record) => record.type === FENCE_RECORD_TYPE)
          .flatMap((record) => Array.isArray(record.payload?.request_ids) ? record.payload.request_ids : []),
      )).finally(() => {
        session.gatewayFencesLoading = null;
      });
      session.gatewayFences = await session.gatewayFencesLoading;
    }
  }
  return session.gatewayFences;
}

export async function fenceGatewayRequests(session, requestIds) {
  // Why: a non-array id list is a caller contract error, not an opaque TypeError.
  if (!Array.isArray(requestIds)) throw new TypeError('gateway fencing requires a request-id array');
  const fences = await gatewayFences(session);
  const fresh = requestIds.filter((id) => !fences.has(id));
  if (fresh.length) {
    // Invariant: the in-memory claim precedes the durable append and is NOT released
    // on append failure — a replayed gateway turn must stay denied even when the
    // fence journal write fails; the operator retries the operation instead.
    for (const id of fresh) fences.add(id);
    if (session.engine?.store) await session.engine.store.append(FENCE_RECORD_TYPE, { request_ids: fresh });
  }
}
