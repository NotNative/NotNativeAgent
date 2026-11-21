// SPDX-License-Identifier: Apache-2.0
import { readdir } from 'node:fs/promises';
import { extname, join } from 'node:path';

const SKIPPED_DIRECTORIES = new Set(['.git', 'coverage', 'dist', 'node_modules']);
// Why: the gate can only measure what the walk returns, so a module extension that is not
// listed here escapes every size, syntax and licence check without producing a signal.
const SOURCE_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);

export async function collectSourceFiles(directory, maxFiles) {
  // Why: this cap is a fail-safe against walking an arbitrary tree, and `length > undefined`
  // is always false. A missing or non-numeric limit has to stop the walk, not widen it.
  if (!Number.isInteger(maxFiles) || maxFiles < 1) throw new Error(`source file limit is invalid: ${String(maxFiles)}`);
  const pending = [directory];
  const result = [];
  while (pending.length > 0) {
    const current = pending.pop();
    let entries;
    try { entries = await readdir(current, { withFileTypes: true }); }
    catch (error) { throw new Error(`cannot inspect ${current}: ${causeDetail(error)}`, { cause: error }); }
    // Why: readdir returns filesystem order and the stack reverses directories, so without an
    // explicit order both the reported list and which file trips the limit differ per machine.
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      const path = join(current, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) pending.push(path);
        continue;
      }
      if (entry.isSymbolicLink()) throw new Error(`source entry is a symlink: ${path}`);
      if (!entry.isFile() || !SOURCE_EXTENSIONS.has(extname(entry.name))) continue;
      result.push(path);
      if (result.length > maxFiles) throw new Error(`source file count exceeds ${maxFiles}`);
    }
  }
  return result.sort();
}

// Why: a thrown value that is not an Error, or an Error with no code or message, used to print
// as `undefined`, which is the only thing an operator sees for an unreadable directory.
export function causeDetail(error) { return error?.code || error?.message || String(error); }
