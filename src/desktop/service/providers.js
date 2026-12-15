// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { ContractError } from '../../ids.js';
import { resolveManifest } from '../../config.js';
import { ProviderProfileStore } from '../../provider/profile-store.js';
import { discoverProviderModels } from '../../provider/bootstrap.js';
import { withManifestLock, readLockedManifestSnapshot, transactLockedManifest } from '../../persistence/manifest-transaction.js';
import { isRecord } from '../../values.js';

const DISCOVERY_TIMEOUT_MS = 15_000;

export class DesktopProviderService {
  constructor(options) {
    this.manifestPath = options.manifestPath;
    this.store = new ProviderProfileStore({
      configRoot: options.configRoot,
      path: options.manifestPath,
      environment: options.environment ?? process.env,
      fetch: options.fetch,
      secretBroker: options.secretBroker,
    });
  }

  async list() {
    const config = await this.store.config();
    return {
      profiles: await this.store.list(),
      primary: {
        providerId: config.routes.primary.providerId,
        model: config.routes.primary.model,
      },
      providerless: config.providerless === true,
    };
  }

  async create(body) {
    return { profile: await this.store.create(body) };
  }

  async update(id, body) {
    if (isRecord(body) && Object.hasOwn(body, 'profile_id')) {
      body = { ...body };
      delete body.profile_id;
    }
    if (!isRecord(body) || Object.keys(body).length === 0) {
      throw new ContractError('provider_request_invalid', 'provider update requires at least one field');
    }
    return { profile: await this.store.update(id, body) };
  }

  async remove(id) {
    return this.store.remove(id);
  }

  async setPrimary(providerId, model) {
    return { primary: await this.store.setPrimaryRoute(providerId, model) };
  }

  async discover(id) {
    const profile = await this.store.get(id);
    if (!profile) throw new ContractError('provider_missing', `provider ${id} is not configured`);
    const models = await this.store.withCredential(id, { purpose: 'Discover provider models' }, (credential) => (
      discoverProviderModels(profile.endpoint, credential ?? '', {
        fetch: this.store.fetch,
        timeoutMs: DISCOVERY_TIMEOUT_MS,
      })
    ));
    return { providerId: id, models };
  }

  async test(id) {
    const profile = await this.store.get(id);
    if (!profile) throw new ContractError('provider_missing', `provider ${id} is not configured`);
    const discovered = await this.discover(id);
    return {
      providerId: id,
      status: discovered.models.includes(profile.model) ? 'ready' : 'model_unavailable',
      selectedModel: profile.model,
      discoveredModels: discovered.models.length,
    };
  }

  async settings() {
    const config = await this.store.config();
    const profiles = await this.store.list();
    return {
      primary: { providerId: config.routes.primary.providerId, model: config.routes.primary.model },
      providerless: config.providerless === true,
      profiles,
      attachments: { enabled: config.attachments.enabled, maxBytes: config.attachments.maxBytes, retain: config.attachments.retain },
      memory: { enabled: config.memory.enabled, required: config.memory.required, maxItems: config.memory.maxItems },
      persistence: config.persistence,
      limits: {
        providerConcurrency: config.limits.providerConcurrency,
        providerQueueLimit: config.limits.providerQueueLimit,
        toolConcurrency: config.limits.toolConcurrency,
        maxOutputBytes: config.limits.maxOutputBytes,
      },
      mcpServers: config.mcpServers.map((server) => ({
        id: server.id,
        transport: server.transport,
        enabled: server.enabled,
        trusted: server.trusted === true,
      })),
      warnings: config.warnings ?? [],
    };
  }

  async updateSettings(body) {
    if (!isRecord(body)) throw new ContractError('settings_invalid', 'settings body must be an object');
    const allowed = new Map([
      ['attachments_enabled', 'attachments.enabled'],
      ['attachments_retain', 'attachments.retain'],
      ['memory_enabled', 'memory.enabled'],
      ['memory_required', 'memory.required'],
    ]);
    const entries = Object.entries(body);
    if (entries.length === 0 || entries.some(([key, value]) => !allowed.has(key) || typeof value !== 'boolean')) {
      throw new ContractError('settings_invalid', 'settings update contains an unknown or invalid field');
    }
    await withManifestLock(this.manifestPath, {}, async (lease) => {
      const snapshot = await readLockedManifestSnapshot(lease);
      if (snapshot.state !== 'present' || snapshot.rawManifest === null) {
        throw new ContractError('provider_configuration_invalid', 'provider configuration is unavailable');
      }
      const manifest = structuredClone(snapshot.rawManifest);
      for (const [key, value] of entries) {
        const setting = allowed.get(key);
        const section = setting.split('.')[0];
        const field = setting.split('.')[1];
        manifest[section] = { ...(isRecord(manifest[section]) ? manifest[section] : {}), [field]: value };
        resolveManifest(manifest);
      }
      await transactLockedManifest(lease, {
        expectedRevision: snapshot.revision,
        operationId: randomUUID(),
        payload: { action: 'desktop-settings' },
        transform: () => manifest,
        validate: resolveManifest,
      });
    });
    return this.settings();
  }
}
