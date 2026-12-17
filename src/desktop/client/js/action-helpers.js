// SPDX-License-Identifier: Apache-2.0
export function attachmentDescriptors(state, sessionId) {
  const list = state.composer.attachments?.get?.(sessionId) ?? [];
  return list.map((item) => ({ upload_id: item.upload_id, mime_type: item.mime_type, filename: item.filename }));
}

export function attachmentDisplay(state, sessionId, descriptors = null) {
  const list = state.composer.attachments?.get?.(sessionId) ?? [];
  if (list.length > 0) return list.map((item) => ({ filename: item.filename }));
  return (descriptors ?? []).map((item) => ({ filename: item.filename }));
}

export function attachmentMime(file) {
  if (['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'text/plain'].includes(file.type)) return file.type;
  if (/\.(?:png|jpe?g|gif|webp)$/iu.test(file.name)) {
    const ext = file.name.split('.').at(-1).toLowerCase();
    return ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`;
  }
  if (/\.(?:txt|md|json|js|ts|tsx|jsx|css|html|yml|yaml|toml|xml|csv|log)$/iu.test(file.name)) return 'text/plain';
  return null;
}

export function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('file could not be read'));
    reader.readAsDataURL(file);
  });
}

export function pathFromArgs(args) {
  if (!args || typeof args !== 'object') return '';
  for (const key of ['path', 'file_path', 'filePath']) {
    if (typeof args[key] === 'string') return args[key].replaceAll('\\', '/');
  }
  return '';
}
