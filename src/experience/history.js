// SPDX-License-Identifier: Apache-2.0
import { readJournalPage } from '../store.js';
import { journalEvents } from './transcript.js';

const MAX_RETAINED_HISTORY_RECORDS = 4096;
// Why: one in-flight page per view — wheel/scroll handlers fire per tick, and two
// overlapping calls would read the same cursor and prepend one page twice.
const IN_FLIGHT = new WeakSet();

export async function loadEarlierTranscriptPage(workspace, limit = 100) {
  const view = workspace.projection.active();
  const session = view ? workspace.sessions.get(view.id) : null;
  const engineStore = session?.engine?.store ?? null;
  const available = MAX_RETAINED_HISTORY_RECORDS - (view?.historyRecords.length ?? 0);
  // Why: readJournalPage enforces an integer bound — an unset or invalid caller
  // limit falls back to the page default instead of failing every scroll.
  const bounded = Number.isSafeInteger(limit) && limit >= 1 ? limit : 100;
  if (!view?.hasMore || !engineStore?.path || available <= 0) return false;
  if (IN_FLIGHT.has(view)) return false;
  IN_FLIGHT.add(view);
  try {
    const page = await readJournalPage(engineStore.path, {
      beforeSequence: view.beforeSequence, limit: Math.min(bounded, available),
    });
    if (!page || !Array.isArray(page.records)) return false;
    const events = journalEvents(page.records);
    // Invariant: the paging cursor commits only after the append succeeded — an
    // empty event page (tool_request-only records, uncommitted candidates, a page
    // ending at a conversation reset) must not consume the cursor.
    if (events.length === 0) {
      if (page.hasMore) {
        view.beforeSequence = page.beforeSequence;
        view.hasMore = true;
      }
      else view.hasMore = false;
      return false;
    }
    const appended = Boolean(await workspace.projection.prependHistory(view.id, events));
    if (appended) {
      view.beforeSequence = page.beforeSequence;
      view.hasMore = page.hasMore;
    }
    return appended;
  } catch {
    // Why: scroll paging is observability — a torn-down session or an unreadable
    // journal must not crash the wheel handler; the cursor stays put for a retry.
    return false;
  } finally {
    IN_FLIGHT.delete(view);
  }
}
