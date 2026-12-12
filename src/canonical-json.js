// SPDX-License-Identifier: Apache-2.0
import { ContractError } from './ids.js';

const DEFAULT_MAX_DEPTH = 512;

/** Serialize a JSON-shaped value with sorted object keys so an identity is
 *  independent of insertion order. `onInvalid(reason, value)` decides how a
 *  cycle, a non-finite number, an unsupported value, or an over-deep graph is
 *  handled; it must throw or return the text used for that value. */
export function canonicalJson(value, options) {
  const { bound, reject } = canonicalOptions(options);
  const ancestors = new Set();
  const encode = (current, depth) => {
    if (depth > bound) return reject('too_deep', current);
    if (current === null || typeof current === 'boolean' || typeof current === 'string') return JSON.stringify(current);
    if (typeof current === 'number') {
      if (!Number.isFinite(current)) return reject('non_finite', current);
      return JSON.stringify(current);
    }
    if (typeof current !== 'object') return reject('unsupported', current);
    // Why: only plain objects and arrays are JSON-shaped. A Date, Map, Set or class
    // instance yields no own enumerable keys and would canonically encode as `{}`,
    // colliding every distinct instance onto one identity; its handler decides instead.
    const prototype = Object.getPrototypeOf(current);
    if (!Array.isArray(current) && prototype !== Object.prototype && prototype !== null) {
      return reject('unsupported', current);
    }
    if (ancestors.has(current)) return reject('cycle', current);
    ancestors.add(current);
    let text;
    if (Array.isArray(current)) {
      // Why: an index walk, not Array.prototype.map: map skips holes, and a hole joined
      // renders as an empty element (`[1,,3]`), which is not JSON; JSON.stringify emits
      // holes and explicit undefined as null, so this walk agrees with it.
      const items = [];
      for (let index = 0; index < current.length; index += 1) {
        const item = current[index];
        items.push(item === undefined ? 'null' : encode(item, depth + 1));
      }
      text = `[${items.join(',')}]`;
    } else {
      // Why: keys are ordered by UTF-16 code unit (Array.prototype.sort's default). This
      // is a deliberate divergence from RFC 8785's UTF-8 code-point ordering: identities
      // here are only ever recomputed by this implementation, and journal keys are
      // ASCII identifiers, so code-unit order is stable and allocation-free.
      text = `{${Object.keys(current).sort()
        .map((key) => `${JSON.stringify(key)}:${encode(current[key], depth + 1)}`).join(',')}}`;
    }
    ancestors.delete(current);
    return text;
  };
  return encode(value, 0);
}

function canonicalOptions(options) {
  const bound = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  // Why: a non-integer bound (NaN, a string, zero) silently disables the depth guard;
  // Number.POSITIVE_INFINITY is the one accepted unbounded mode, and it is an explicit
  // caller decision (the reviewer ledger walks journal shapes whose nesting the caller
  // does not bound itself).
  if (bound !== Number.POSITIVE_INFINITY
    && (typeof bound !== 'number' || !Number.isSafeInteger(bound) || bound < 1)) {
    throw new ContractError('canonical_json_invalid', 'canonical JSON depth bound must be a positive integer');
  }
  const decide = options?.onInvalid ?? ((reason) => {
    throw new ContractError('canonical_json_invalid', `canonical JSON rejected ${reason}`);
  });
  const reject = (reason, current) => {
    const text = decide(reason, current);
    // Why: a handler that returns undefined must not be coerced to the text "undefined"
    // and silently emitted as JSON.
    if (typeof text !== 'string') {
      throw new ContractError('canonical_json_invalid', `canonical JSON rejection for ${reason} returned no text`);
    }
    return text;
  };
  return { bound, reject };
}
