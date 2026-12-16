// SPDX-License-Identifier: Apache-2.0
import { mkdir, rename, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

export async function createChatDirectory(paths, sessionId) {
  const directory = join(paths.desktopChats, sessionId);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return directory;
}

export async function moveArtifactsToTrash(paths, sessionId) {
  const journal = join(paths.sessions, `${sessionId}.journal.ndjson`);
  try {
    const info = await stat(journal);
    if (!info.isFile()) return;
  } catch {
    return;
  }
  const targetDirectory = join(paths.desktopTrash, 'artifacts', sessionId);
  await mkdir(targetDirectory, { recursive: true, mode: 0o700 });
  await rename(journal, join(targetDirectory, 'journal.ndjson'));
}

export async function restoreArtifactsFromTrash(paths, sessions, sessionId) {
  const source = join(paths.desktopTrash, 'artifacts', sessionId, 'journal.ndjson');
  const target = join(paths.sessions, `${sessionId}.journal.ndjson`);
  try {
    await stat(source);
  } catch {
    return;
  }
  if (sessions.has(sessionId)) {
    await rm(target, { force: true }).catch(() => undefined);
  }
  await rename(source, target);
}
