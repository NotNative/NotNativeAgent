// SPDX-License-Identifier: Apache-2.0
import { folderProjectId, folderSubtreeIds, normalizedParentMap } from './folders-model.js';

export const FOLDER_DRAG_TYPE = 'application/x-nna-folder';
export const SESSION_DRAG_TYPE = 'application/x-nna-session';

export function writeDragData(dataTransfer, kind, id) {
  if (!dataTransfer) return;
  const type = kind === 'folder' ? FOLDER_DRAG_TYPE : SESSION_DRAG_TYPE;
  try {
    dataTransfer.setData(type, id);
  } catch {
    // Why: some drag implementations restrict custom MIME types; text/plain below keeps the payload portable.
  }
  try {
    dataTransfer.setData('text/plain', `${kind}:${id}`);
  } catch {
    // Why: a restricted drag store may reject the fallback type as well; the event handler still completes.
  }
  if ('effectAllowed' in dataTransfer) dataTransfer.effectAllowed = 'move';
}

export function readDragData(dataTransfer) {
  if (!dataTransfer) return null;
  const get = typeof dataTransfer.getData === 'function' ? (type) => dataTransfer.getData(type) : () => '';
  const folder = readPayload(get(FOLDER_DRAG_TYPE), 'folder');
  if (folder) return folder;
  const session = readPayload(get(SESSION_DRAG_TYPE), 'session');
  if (session) return session;
  return readPayload(get('text/plain'), null);
}

function readPayload(raw, expectedKind) {
  if (typeof raw !== 'string' || !raw) return null;
  if (expectedKind) return raw ? { kind: expectedKind, id: raw } : null;
  const index = raw.indexOf(':');
  if (index <= 0) return null;
  const kind = raw.slice(0, index);
  const id = raw.slice(index + 1);
  if ((kind !== 'folder' && kind !== 'session') || !id) return null;
  return { kind, id };
}

export function folderDropPlacement(clientY, rect) {
  const top = Number.isFinite(rect?.top) ? rect.top : 0;
  const height = Number.isFinite(rect?.height) && rect.height > 0 ? rect.height : 0;
  const y = Number.isFinite(clientY) ? clientY : top + height / 2;
  if (height <= 0) return 'inside';
  if (y < top + height * 0.25) return 'before';
  if (y > top + height * 0.75) return 'after';
  return 'inside';
}

export function resolveFolderDrop(folders, draggedId, targetId, placement) {
  const list = Array.isArray(folders) ? folders : [];
  const byId = new Map(list.map((folder) => [folder.id, folder]));
  const dragged = byId.get(draggedId);
  const target = byId.get(targetId);
  if (!dragged || !target || draggedId === targetId) return null;
  if (!['before', 'inside', 'after'].includes(placement)) return null;
  if (folderProjectId(dragged) !== folderProjectId(target)) return null;
  const parents = normalizedParentMap(list);
  const scope = folderProjectId(dragged);
  const parentId = placement === 'inside' ? targetId : (parents.get(targetId) ?? null);
  if (parentId === draggedId) return null;
  if (parentId !== null && folderSubtreeIds(list, draggedId).has(parentId)) return null;
  if (parentId !== null && !byId.has(parentId)) return null;
  const beforeId = placement === 'inside'
    ? null : placementBeforeId(list, parents, parentId, targetId, placement, draggedId, scope);
  const changed = placementChanged(list, parents, draggedId, parentId, beforeId, scope);
  return { parentId, beforeId, changed };
}

function placementBeforeId(list, parents, parentId, targetId, placement, draggedId, scope) {
  if (placement === 'before') return targetId;
  const siblings = list
    .filter((folder) => (
      (parents.get(folder.id) ?? null) === parentId && folderProjectId(folder) === scope
    ))
    .map((folder) => folder.id)
    .filter((id) => id !== draggedId);
  const index = siblings.indexOf(targetId);
  if (index < 0) return null;
  return siblings.slice(index + 1).find((id) => id !== draggedId) ?? null;
}

function placementChanged(list, parents, draggedId, parentId, beforeId, scope) {
  const currentParent = parents.get(draggedId) ?? null;
  if (currentParent !== parentId) return true;
  const order = list
    .filter((folder) => (
      (parents.get(folder.id) ?? null) === parentId && folderProjectId(folder) === scope
    ))
    .map((folder) => folder.id);
  const candidate = order.filter((id) => id !== draggedId);
  const insertAt = beforeId === null ? candidate.length : candidate.indexOf(beforeId);
  if (insertAt < 0) return true;
  candidate.splice(insertAt, 0, draggedId);
  return candidate.join('\u0000') !== order.join('\u0000');
}

export function resolveFolderRootDrop(folders, draggedId, projectId = undefined) {
  const list = Array.isArray(folders) ? folders : [];
  const parents = normalizedParentMap(list);
  const dragged = list.find((folder) => folder.id === draggedId);
  if (!dragged) return null;
  const scope = folderProjectId(dragged);
  if (projectId !== undefined && (typeof projectId === 'string' && projectId ? projectId : null) !== scope) {
    return null;
  }
  const roots = list
    .filter((folder) => (parents.get(folder.id) ?? null) === null && folderProjectId(folder) === scope)
    .map((folder) => folder.id);
  const changed = !(roots.at(-1) === draggedId && roots.length > 0);
  return { parentId: null, beforeId: null, changed };
}
