// SPDX-License-Identifier: Apache-2.0
import { desktopContextInfo, desktopMcpStatus, desktopTrajectory } from './session-inspect.js';
import { desktopContextSources } from './context-sources.js';

export async function sessionSkills(host, sessionId) {
  const ctx = await host.ensureContext(sessionId);
  return ctx.engine.skills.catalog();
}

export async function recordedChanges(host, sessionId) {
  const ctx = await host.ensureContext(sessionId);
  return ctx.engine.tools.changeSnapshot();
}

export async function recordedDiff(host, sessionId, path = null) {
  const ctx = await host.ensureContext(sessionId);
  return ctx.engine.tools.diff(path);
}

export function contextInfo(host, sessionId) {
  return desktopContextInfo(host, sessionId);
}

export function contextSources(host, sessionId) {
  return desktopContextSources(host, sessionId);
}

export function trajectory(host, sessionId, options = {}) {
  return desktopTrajectory(host, sessionId, options);
}

export function mcpStatus(host, sessionId) {
  return desktopMcpStatus(host, sessionId);
}

export function discardAttachment(host, sessionId, uploadId) {
  host.sessions.get(sessionId);
  return host.uploads.discard(sessionId, 'local-operator', uploadId);
}
