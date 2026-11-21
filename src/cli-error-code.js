// SPDX-License-Identifier: Apache-2.0
import { INTERNAL_FAILURE_CODE } from './error-code-registry.js';

// Why: a depth budget, not blind recursion: `errors` arrays are writable, so a self- or
// mutually-referencing aggregate is constructible, and unbounded collapse here would turn
// the top-level error reporter into the RangeError it exists to prevent.
const MAX_AGGREGATE_DEPTH = 8;

/** Return one bounded public code without exposing nested error messages.
 *
 *  The code shape is a bounded passthrough, not a registry allow-list: any error
 *  carrying a lowercase snake_case code is echoed so the caller sees the
 *  classification the engine attached. The bound is on shape, never on content. */
export function cliErrorCode(error, depth = 0) {
  if (typeof error?.code === 'string' && /^[a-z][a-z0-9_]{0,127}$/u.test(error.code)) return error.code;
  // Why: Array.isArray, not the length alone: instanceof does not guarantee `errors`
  // exists (a subclass may skip super(), a cross-realm instance carries a foreign
  // prototype) and reading `.length` on undefined would crash the reporter itself.
  if (error instanceof AggregateError && Array.isArray(error.errors) && depth < MAX_AGGREGATE_DEPTH) {
    const codes = error.errors.map((item) => cliErrorCode(item, depth + 1));
    if (codes.length > 0 && codes.every((code) => code === codes[0])) return codes[0];
  }
  return INTERNAL_FAILURE_CODE;
}
