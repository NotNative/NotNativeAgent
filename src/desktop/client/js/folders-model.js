// SPDX-License-Identifier: Apache-2.0

export function folderProjectId(folder) {
  const raw = folder?.projectId;
  return typeof raw === 'string' && raw ? raw : null;
}

export function folderAppliesToSession(folder, session) {
  const scope = folderProjectId(folder);
  if (scope === null) {
    return true;
  }
  return session?.destination?.kind === 'project' && session.destination.projectId === scope;
}

export function foldersForSession(folders, session) {
  const list = Array.isArray(folders) ? folders : [];
  return list.filter((folder) => folderAppliesToSession(folder, session));
}

export function foldersForSessions(folders, sessions) {
  const list = Array.isArray(folders) ? folders : [];
  const selected = Array.isArray(sessions) ? sessions : [];
  return list.filter((folder) => selected.every((session) => folderAppliesToSession(folder, session)));
}

export function normalizedParentMap(folders) {
  const list = Array.isArray(folders) ? folders : [];
  const byId = new Map(list.map((folder) => [folder.id, folder]));
  const parents = new Map();
  for (const folder of list) {
    const raw = folder.parentId;
    const rawParent = typeof raw === 'string' && raw !== folder.id ? byId.get(raw) : null;
    const parentId = rawParent && folderProjectId(rawParent) === folderProjectId(folder) ? raw : null;
    parents.set(folder.id, parentId);
  }
  for (const folder of list) {
    const seen = new Set();
    let cursor = parents.get(folder.id);
    while (cursor !== null && cursor !== undefined) {
      if (cursor === folder.id || seen.has(cursor)) {
        parents.set(folder.id, null);
        break;
      }
      seen.add(cursor);
      cursor = parents.get(cursor);
    }
  }
  return parents;
}

export function buildFolderTree(folders) {
  const list = Array.isArray(folders) ? folders : [];
  const parents = normalizedParentMap(list);
  const nodes = new Map(list.map((folder) => [folder.id, { folder, children: [] }]));
  const roots = [];
  for (const folder of list) {
    const node = nodes.get(folder.id);
    const parentId = parents.get(folder.id);
    if (parentId !== null && nodes.has(parentId)) {
      nodes.get(parentId).children.push(node);
    } else {
      roots.push(node);
    }
  }
  return roots;
}

export function flattenFolders(folders) {
  const roots = buildFolderTree(folders);
  const ordered = [];
  const stack = [];
  for (let index = roots.length - 1; index >= 0; index -= 1) {
    stack.push({ node: roots[index], depth: 0 });
  }
  while (stack.length > 0) {
    const { node, depth } = stack.pop();
    ordered.push({ folder: node.folder, depth });
    for (let index = node.children.length - 1; index >= 0; index -= 1) {
      stack.push({ node: node.children[index], depth: depth + 1 });
    }
  }
  return ordered;
}

export function folderPath(folders, folderId) {
  const list = Array.isArray(folders) ? folders : [];
  const parents = normalizedParentMap(list);
  const byId = new Map(list.map((folder) => [folder.id, folder]));
  const names = [];
  const seen = new Set();
  let cursor = byId.get(folderId);
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    names.push(cursor.name);
    const parentId = parents.get(cursor.id);
    cursor = parentId !== null && parentId !== undefined ? byId.get(parentId) : null;
  }
  return names.reverse().join(' / ');
}

export function folderSubtreeIds(folders, rootId) {
  const list = Array.isArray(folders) ? folders : [];
  const children = new Map();
  for (const folder of list) {
    const parentId = typeof folder.parentId === 'string' ? folder.parentId : null;
    if (parentId === null) {
      continue;
    }
    if (!children.has(parentId)) {
      children.set(parentId, []);
    }
    children.get(parentId).push(folder.id);
  }
  const ids = new Set();
  const stack = [rootId];
  while (stack.length > 0) {
    const id = stack.pop();
    if (ids.has(id)) {
      continue;
    }
    ids.add(id);
    for (const childId of children.get(id) ?? []) {
      stack.push(childId);
    }
  }
  return ids;
}

export function folderSelectChoices(folders, excludeIds = new Set(), projectId = null) {
  const scope = typeof projectId === 'string' && projectId ? projectId : null;
  const list = Array.isArray(folders) ? folders : [];
  const scoped = list.filter((folder) => folderProjectId(folder) === scope);
  return flattenFolders(scoped)
    .filter(({ folder }) => !excludeIds.has(folder.id))
    .map(({ folder }) => ({ id: folder.id, label: folderPath(list, folder.id) }));
}
