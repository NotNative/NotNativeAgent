// SPDX-License-Identifier: Apache-2.0
// Why: browser-surface and session-ranking option shaping is one cohesive unit; keeping it out
// of components.js lets each file stay under the 500-line gate.
import { join } from 'node:path';
import { userDataPaths } from '../product.js';
import { pathIdentity } from '../path-identity.js';

export function sameRecoveryRoot(left, right) {
  return pathIdentity(left, right);
}

/** Which browser this conversation drives.
 *
 *  Why explicit rather than derived from `surface`: they answer different
 *  questions. `surface` describes how the conversation talks to the operator â€” a
 *  hosted chat still takes mid-turn questions, so it reports interactive_tui â€”
 *  while this says which browser it drives. Conflating them gave the OpenChamber
 *  surface the TUI's headless browser beside the pane already on screen.
 */
export function browserSurfaceFor(options) {
  if (options.browserSurface) return options.browserSurface;
  return ['desktop', 'desktop_subagent'].includes(options.surface) ? 'desktop' : 'playwright';
}

/** The reviewer-ledger root the session rank reads; one directory scan at start. */
export function rankedSessionOptions(engine) {
  return { root: engine.dataPaths.reviewerLedger ?? userDataPaths().reviewerLedger };
}

export function browserToolOptions(engine, options, imageObserver) {  const defaults = engine.dataPaths.root ? engine.dataPaths : userDataPaths();
  return {
    browserManager: options.browserManager,
    browserRoot: join(engine.dataPaths.root ?? defaults.root, 'runtime', 'browser', engine.sessionId),
    managedPlaywrightRoot: options.managedPlaywrightRoot ?? engine.dataPaths.managedPlaywright ?? defaults.managedPlaywright,
    secretBroker: options.secretBroker, sessionId: engine.sessionId,
    observeImage: (path, mimeType, prompt, signal) => imageObserver.observe({
      managedPath: path, mimeType,
    }, prompt, signal),
    imageMaxBytes: () => engine.config.attachments?.maxBytes,
  };
}
