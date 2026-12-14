// SPDX-License-Identifier: Apache-2.0
import { validIdentity } from './reliability/process-identity.js';

// Why: shared with dream-store's CHECK constraint — a schema change to the state set
// must update one constant, not leave one of these predicates silently out of sync.
const RECOVERABLE_STATES = Object.freeze(['queued', 'running']);
const RECOVERABLE_STATES_SQL = `'${RECOVERABLE_STATES.join("','")}'`;
const RECOVERED_STATE = 'cancelled';
const RESTART_RECOVERED_RESULT_CODE = 'restart_recovered';

// Why: one predicate — recovery and the operator-facing unverified count must agree
// exactly on which rows are attributable; a drift would make unverified_active_runs
// describe a different set than the rows recovery refuses to touch.
function ownerIdentityUsable(raw) {
  let identity;
  try {
    identity = JSON.parse(raw);
  } catch {
    return false;
  }
  return validIdentity(identity) && Boolean(identity.start_id);
}

export function migrateDreamRunOwner(db) {
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare('PRAGMA table_info(dream_runs)').all().some((column) => column.name === 'owner_identity')) {
      db.exec('ALTER TABLE dream_runs ADD COLUMN owner_identity TEXT');
    }
    db.exec('COMMIT');
  } catch (error) {
    // Why: guarded — a failed COMMIT or an implicitly aborted transaction makes the
    // ROLLBACK itself throw, which would replace the original migration error and
    // leave store startup undiagnosable.
    try {
      db.exec('ROLLBACK');
    } catch { /* no active transaction to undo */ }
    throw error;
  }
}

export async function recoverInterruptedDreamRuns(db, processIdentity, assertNotClosing) {
  const rows = db.prepare(`SELECT id, state, owner_identity FROM dream_runs WHERE state IN (${RECOVERABLE_STATES_SQL})`).all();
  // Why: batched probes — each compare may spawn a bounded process probe (up to two
  // seconds), so a backlog of abandoned rows otherwise adds N × 2s to store startup;
  // the comparisons are independent and the (synchronous) updates apply afterwards.
  const probes = rows.filter((row) => ownerIdentityUsable(row.owner_identity))
    .map(async (row) => ({ row, comparison: await processIdentity.compare(JSON.parse(row.owner_identity)) }));
  const results = await Promise.all(probes);
  assertNotClosing();
  let reclaimed = 0;
  for (const { row, comparison } of results) {
    if (!['dead', 'different'].includes(comparison)) continue;
    const applied = db.prepare(`UPDATE dream_runs SET state='${RECOVERED_STATE}', result_code='${RESTART_RECOVERED_RESULT_CODE}', finished_at=?
      WHERE id=? AND state=? AND owner_identity=?`)
      .run(new Date().toISOString(), row.id, row.state, row.owner_identity);
    // Why: surfaced — a lost race (another path already transitioned the run) must be
    // observable instead of indistinguishable from a successful recovery.
    reclaimed += applied.changes;
  }
  return { reclaimed, probed: results.length };
}

export function unverifiedActiveDreamRunCount(db) {
  let count = 0;
  const rows = db.prepare(`SELECT owner_identity FROM dream_runs WHERE state IN (${RECOVERABLE_STATES_SQL})`).iterate();
  for (const row of rows) {
    if (!ownerIdentityUsable(row.owner_identity)) count += 1;
  }
  return count;
}
