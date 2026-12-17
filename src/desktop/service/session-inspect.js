// SPDX-License-Identifier: Apache-2.0
const MAX_TRAJECTORY_RECORDS = 200;

export function autoTitle(content) {
  const firstLine = content.replace(/\s+/gu, ' ').trim();
  return firstLine.length > 60 ? `${firstLine.slice(0, 59)}…` : firstLine || 'New chat';
}

export function hasConnection(config, providerId) {
  return Object.hasOwn(config.connectionRecords ?? {}, providerId);
}

export async function desktopContextInfo(host, sessionId) {
  const ctx = await host.ensureContext(sessionId);
  const session = host.sessions.get(sessionId);
  const engine = ctx.engine;
  return {
    session: host.describe(session),
    model: session.model,
    route: engine.config.routes.primary,
    contextUsage: ctx.contextUsage,
    measurement: engine.lastContextMeasurement ?? null,
    latestOutcome: engine.latestTurnOutcome ?? null,
    work: engine.work.snapshot(),
    persistence: engine.config.persistence,
    transcriptItems: engine.transcript.length,
    pins: session.contextPins ?? [],
    warnings: engine.config.warnings ?? [],
  };
}

export async function desktopTrajectory(host, sessionId) {
  const ctx = await host.ensureContext(sessionId);
  const engine = ctx.engine;
  let records = [];
  if (engine.store) {
    const read = await engine.store.readRecords();
    records = read.records.slice(-MAX_TRAJECTORY_RECORDS).map((record) => ({
      sequence: record.sequence,
      type: record.type,
      payload: record.payload,
    }));
  }
  return {
    session: host.describe(host.sessions.get(sessionId)),
    outcome: engine.latestTurnOutcome ?? null,
    contextUsage: ctx.contextUsage,
    measurement: engine.lastContextMeasurement ?? null,
    reviewerAudit: await engine.reviewerAudit(100),
    governanceAudit: await engine.governanceAudit(100),
    health: engine.health(),
    records,
  };
}

export async function desktopMcpStatus(host, sessionId) {
  const ctx = await host.ensureContext(sessionId);
  const manager = ctx.engine.mcp;
  return {
    servers: ctx.engine.config.mcpServers.map((server) => ({
      id: server.id,
      transport: server.transport,
      enabled: server.enabled,
      trusted: server.trusted === true,
    })),
    statuses: typeof manager?.snapshot === 'function' ? manager.snapshot() : [],
  };
}
