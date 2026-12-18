// SPDX-License-Identifier: Apache-2.0
export const MAX_TOASTS = 4;
export const TOAST_DURATIONS = Object.freeze({ error: 6000, default: 3500 });

export function toastDuration(tone) {
  return tone === 'error' ? TOAST_DURATIONS.error : TOAST_DURATIONS.default;
}

export function toastRole(tone) {
  return tone === 'error' ? 'alert' : 'status';
}

export function createToastController(options = {}) {
  const state = options.state;
  const onChange = options.onChange ?? (() => {});
  const setTimer = options.setTimeout ?? ((callback, delay) => setTimeout(callback, delay));
  const clearTimer = options.clearTimeout ?? ((handle) => clearTimeout(handle));
  const now = options.now ?? (() => Date.now());
  const max = Number.isInteger(options.max) && options.max > 0 ? options.max : MAX_TOASTS;
  const timers = new Map();
  let sequence = 0;

  function removeEntry(id) {
    const entry = timers.get(id);
    if (entry?.handle !== null && entry?.handle !== undefined) clearTimer(entry.handle);
    timers.delete(id);
  }

  function filterToast(id) {
    state.toasts = state.toasts.filter((toast) => toast.id !== id);
  }

  function schedule(id, delay) {
    const entry = timers.get(id);
    if (!entry) return;
    entry.remaining = delay;
    entry.startedAt = now();
    entry.paused = false;
    entry.handle = setTimer(() => expire(id), delay);
  }

  function expire(id) {
    if (!timers.has(id)) return;
    removeEntry(id);
    filterToast(id);
    onChange();
  }

  function push(message, tone = 'neutral') {
    sequence += 1;
    const id = `toast_${now()}_${sequence}`;
    const toast = { id, message: String(message ?? 'Done'), tone };
    state.toasts.push(toast);
    while (state.toasts.length > max) {
      const removed = state.toasts[0];
      filterToast(removed.id);
      removeEntry(removed.id);
    }
    timers.set(id, { handle: null, remaining: 0, startedAt: 0, paused: false });
    schedule(id, toastDuration(tone));
    onChange();
    return id;
  }

  function pause(id) {
    const entry = timers.get(id);
    if (!entry || entry.paused) return;
    const elapsed = Math.max(0, now() - entry.startedAt);
    entry.remaining = Math.max(0, entry.remaining - elapsed);
    if (entry.handle !== null) clearTimer(entry.handle);
    entry.handle = null;
    entry.paused = true;
  }

  function resume(id) {
    const entry = timers.get(id);
    if (!entry || !entry.paused) return;
    if (entry.remaining <= 0) {
      expire(id);
      return;
    }
    schedule(id, entry.remaining);
  }

  function dismiss(id) {
    if (!timers.has(id)) return false;
    removeEntry(id);
    filterToast(id);
    onChange();
    return true;
  }

  function clear() {
    for (const entry of timers.values()) {
      if (entry.handle !== null) clearTimer(entry.handle);
    }
    timers.clear();
    state.toasts = [];
    onChange();
  }

  return {
    push,
    dismiss,
    pause,
    resume,
    clear,
    ids: () => [...timers.keys()],
  };
}
