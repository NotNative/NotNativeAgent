// SPDX-License-Identifier: Apache-2.0
import {
  classifyAttachmentFile, formatReferenceBlock, MAX_ATTACHMENTS, MAX_REFERENCES,
  normalizeReferencePath, readFileBase64,
} from './composer-attachments.js';

function composerMap(state, key) {
  if (!(state.composer[key] instanceof Map)) state.composer[key] = new Map();
  return state.composer[key];
}

function composerItems(state, key, scopeId) {
  const map = composerMap(state, key);
  let list = map.get(scopeId);
  if (!Array.isArray(list)) {
    list = [];
    map.set(scopeId, list);
  }
  return list;
}

function newUploadId() {
  return `up_${crypto.randomUUID().replaceAll('-', '')}`;
}

function newFailureId() {
  return `fail_${crypto.randomUUID().replaceAll('-', '')}`;
}

function recordFailure(state, scopeId, failure) {
  const failures = composerItems(state, 'failedAttachments', scopeId);
  const existing = failures.findIndex((item) => item.id === failure.id);
  if (existing >= 0) failures[existing] = failure;
  else failures.push(failure);
}

async function attemptUpload(state, api, scopeId, entry) {
  const classified = classifyAttachmentFile(entry.file);
  if (!classified.ok) return { ok: false, message: classified.message, retryable: false };
  try {
    const base64 = await readFileBase64(entry.file);
    const dataUrl = `data:${classified.mime};base64,${base64}`;
    const preview = classified.mime.startsWith('image/') ? dataUrl : null;
    const receipt = await api.post(`/api/sessions/${encodeURIComponent(scopeId)}/attachments`, {
      upload_id: entry.uploadId,
      filename: entry.file.name,
      mime_type: classified.mime,
      data_url: dataUrl,
    });
    const list = composerItems(state, 'attachments', scopeId);
    if (!list.some((item) => item.upload_id === receipt.upload_id)) {
      list.push({ ...receipt, preview: preview ?? receipt.preview ?? null });
    }
    return { ok: true, receipt };
  } catch (error) {
    return {
      ok: false,
      message: `Attachment ${entry.file.name} failed: ${error.message || error.code}`,
      retryable: error?.code !== 'desktop_attachment_upload_invalid',
    };
  }
}

async function uploadFilesAction(state, api, scopeId, files) {
  for (const file of [...files].slice(0, MAX_ATTACHMENTS)) {
    if (composerItems(state, 'attachments', scopeId).length >= MAX_ATTACHMENTS) {
      recordFailure(state, scopeId, {
        id: newFailureId(),
        name: String(file.name ?? 'file'),
        file,
        uploadId: null,
        message: `${file.name} cannot be attached: the ${MAX_ATTACHMENTS} attachment limit is reached.`,
        retryable: false,
      });
      continue;
    }
    const entry = { file, uploadId: newUploadId() };
    const result = await attemptUpload(state, api, scopeId, entry);
    if (!result.ok) {
      recordFailure(state, scopeId, {
        id: newFailureId(),
        name: String(file.name ?? 'file'),
        file,
        uploadId: entry.uploadId,
        message: result.message,
        retryable: result.retryable,
      });
    }
  }
}

async function retryAttachmentAction(state, api, scopeId, failureId) {
  const failures = composerItems(state, 'failedAttachments', scopeId);
  const failure = failures.find((item) => item.id === failureId);
  if (!failure || !failure.retryable || !failure.file) return false;
  const entry = { file: failure.file, uploadId: failure.uploadId ?? newUploadId() };
  const result = await attemptUpload(state, api, scopeId, entry);
  if (result.ok) {
    const remaining = composerItems(state, 'failedAttachments', scopeId).filter((item) => item.id !== failureId);
    composerMap(state, 'failedAttachments').set(scopeId, remaining);
    return true;
  }
  failure.uploadId = entry.uploadId;
  failure.message = result.message;
  failure.retryable = result.retryable;
  return false;
}

function removeFailedAttachmentAction(state, scopeId, failureId) {
  const remaining = composerItems(state, 'failedAttachments', scopeId)
    .filter((item) => item.id !== failureId);
  composerMap(state, 'failedAttachments').set(scopeId, remaining);
}

async function removeAttachmentAction(state, api, actions, scopeId, uploadId) {
  const list = composerItems(state, 'attachments', scopeId);
  composerMap(state, 'attachments').set(scopeId, list.filter((item) => item.upload_id !== uploadId));
  try {
    await api.delete(`/api/sessions/${encodeURIComponent(scopeId)}/attachments/${encodeURIComponent(uploadId)}`);
  } catch (error) {
    actions.toast(`Attachment release failed: ${error.message || error.code}`, 'error');
  }
}

function addReferenceAction(state, scopeId, path) {
  const normalized = normalizeReferencePath(path);
  if (!normalized) return false;
  const references = composerItems(state, 'references', scopeId);
  if (references.some((item) => item.path === normalized)) return true;
  if (references.length >= MAX_REFERENCES) return false;
  references.push({ path: normalized });
  return true;
}

function removeReferenceAction(state, scopeId, path) {
  const remaining = composerItems(state, 'references', scopeId).filter((item) => item.path !== path);
  composerMap(state, 'references').set(scopeId, remaining);
}

async function searchFilesAction(api, scopeId, query) {
  if (!scopeId) return [];
  const bounded = String(query ?? '').trim().slice(0, 200);
  const url = bounded
    ? `/api/sessions/${encodeURIComponent(scopeId)}/files?search=${encodeURIComponent(bounded)}`
    : `/api/sessions/${encodeURIComponent(scopeId)}/files`;
  try {
    const result = await api.get(url);
    if (bounded) {
      const paths = [];
      for (const item of result.results ?? []) {
        if (typeof item?.path === 'string' && !paths.includes(item.path)) paths.push(item.path);
      }
      return paths;
    }
    return (result.entries ?? [])
      .filter((entry) => entry?.type === 'file' && typeof entry.path === 'string')
      .map((entry) => entry.path);
  } catch {
    return [];
  }
}

async function preparePromptContentAction(state, api, scopeId, content) {
  const references = composerItems(state, 'references', scopeId);
  if (references.length === 0) return content;
  const params = references.map((item) => `path=${encodeURIComponent(item.path)}`).join('&');
  const result = await api.get(`/api/sessions/${encodeURIComponent(scopeId)}/references?${params}`);
  const block = formatReferenceBlock(result.references ?? []);
  return block ? `${content}\n\n${block}` : content;
}

async function loadSkillsAction(state, api, sessionId) {
  if (state.composer.skillsLoadedFor === sessionId) return;
  const currentSelection = () => state.selectedId === sessionId || state.newSession?.id === sessionId;
  try {
    const result = await api.get(`/api/sessions/${encodeURIComponent(sessionId)}/skills`);
    if (!currentSelection()) return;
    state.composer.skills = result.skills ?? [];
    state.composer.skillsLoadedFor = sessionId;
  } catch {
    if (!currentSelection()) return;
    state.composer.skills = [];
  }
}

export function installAttachmentActions(app, actions) {
  const { state, api } = app;
  Object.assign(actions, {
    uploadFiles: (scopeId, files) => uploadFilesAction(state, api, scopeId, files),
    retryAttachment: (scopeId, failureId) => retryAttachmentAction(state, api, scopeId, failureId),
    removeFailedAttachment: (scopeId, failureId) => removeFailedAttachmentAction(state, scopeId, failureId),
    removeAttachment: (scopeId, uploadId) => removeAttachmentAction(state, api, actions, scopeId, uploadId),
    addReference: (scopeId, path) => addReferenceAction(state, scopeId, path),
    removeReference: (scopeId, path) => removeReferenceAction(state, scopeId, path),
    searchFiles: (scopeId, query) => searchFilesAction(api, scopeId, query),
    preparePromptContent: (scopeId, content) => preparePromptContentAction(state, api, scopeId, content),
    loadSkills: (sessionId) => loadSkillsAction(state, api, sessionId),
  });
}
