// SPDX-License-Identifier: Apache-2.0
const CLIENT_KEY = 'nna.desktop.clientId';
let cachedClientId = null;

export function attentionLabel(kind) {
  if (kind === 'waiting') return 'Waiting on you';
  if (kind === 'error') return 'Turn needs attention';
  return 'Turn completed';
}

export function notificationContent(session, kind) {
  const rawTitle = typeof session?.title === 'string' ? session.title.trim() : '';
  const title = rawTitle ? rawTitle.slice(0, 120) : 'NNA Desktop';
  const sessionId = typeof session?.id === 'string' && session.id ? session.id : 'unknown';
  return { title, body: attentionLabel(kind), tag: `nna-session-${sessionId}`.slice(0, 120) };
}

export function notificationPermissionStatus(NotificationImpl = globalThis.Notification) {
  if (!NotificationImpl) return 'unsupported';
  if (NotificationImpl.permission === 'granted') return 'granted';
  if (NotificationImpl.permission === 'denied') return 'denied';
  return 'default';
}

export async function requestNotificationPermission(NotificationImpl = globalThis.Notification) {
  const current = notificationPermissionStatus(NotificationImpl);
  if (current === 'unsupported' || current !== 'default') return current;
  if (typeof NotificationImpl.requestPermission !== 'function') return 'default';
  try {
    const result = await NotificationImpl.requestPermission();
    if (result === 'granted' || result === 'denied') return result;
    return 'default';
  } catch {
    // Why: a browser may reject the permission prompt; report an unrequested state instead of failing settings.
    return 'default';
  }
}

export function notificationEnvironment(overrides = {}) {
  const hasDocument = typeof document !== 'undefined';
  return {
    Notification: overrides.Notification ?? globalThis.Notification,
    visible: overrides.visible ?? (hasDocument && document.visibilityState !== 'hidden'),
    focused: overrides.focused ?? (hasDocument && typeof document.hasFocus === 'function' ? document.hasFocus() : false),
    focusWindow: overrides.focusWindow ?? (() => {
      if (typeof window !== 'undefined' && typeof window.focus === 'function') window.focus();
    }),
  };
}

export function activeSessionId(state) {
  return state?.selectedId && !state?.newSession ? state.selectedId : null;
}

export function isSessionReadHere(state, sessionId, env = notificationEnvironment()) {
  if (state?.selectedId !== sessionId || state?.newSession) return false;
  return env.visible === true && env.focused === true;
}

export function shouldNotifyBrowser(state, sessionId, env = notificationEnvironment()) {
  if (state?.preferences?.browserNotifications !== true) return false;
  if (notificationPermissionStatus(env.Notification) !== 'granted') return false;
  if (isSessionReadHere(state, sessionId, env)) return false;
  return true;
}

export function attentionCue(state) {
  const sessions = Array.isArray(state?.sessions) ? state.sessions : [];
  const unread = sessions.filter((session) => session.unread === true && !session.archivedAt).length;
  const selected = state?.newSession ? null : sessions.find((session) => session.id === state?.selectedId) ?? null;
  const base = selected?.title ? `${selected.title} — NNA Desktop` : 'NNA Desktop';
  return {
    unread,
    title: unread > 0 ? `(${unread}) ${base}` : base,
    favicon: unread > 0 ? '/favicon-attention.svg' : '/favicon.svg',
  };
}

export function applyAttentionCue(state, doc = typeof document !== 'undefined' ? document : null) {
  const cue = attentionCue(state);
  if (!doc) return cue;
  if (doc.title !== cue.title) doc.title = cue.title;
  const link = typeof doc.querySelector === 'function' ? doc.querySelector('link[rel="icon"]') : null;
  if (link && typeof link.getAttribute === 'function' && link.getAttribute('href') !== cue.favicon) {
    link.setAttribute('href', cue.favicon);
  }
  return cue;
}

export function showAttentionNotification(app, event, env = notificationEnvironment()) {
  const sessionId = event?.sessionId;
  if (typeof sessionId !== 'string' || !sessionId) return null;
  if (!shouldNotifyBrowser(app.state, sessionId, env)) return null;
  const session = event.session ?? app.state.sessions?.find((item) => item.id === sessionId) ?? null;
  const content = notificationContent(session, event.kind ?? session?.attention?.kind ?? 'ready');
  const NotificationClass = env.Notification;
  if (typeof NotificationClass !== 'function') return null;
  let notification;
  try {
    notification = new NotificationClass(content.title, { body: content.body, tag: content.tag, icon: '/favicon.svg' });
  } catch {
    return null;
  }
  notification.onclick = () => {
    try {
      notification.close?.();
    } catch {
      // Why: closing an already dismissed browser notification is best effort.
    }
    env.focusWindow?.();
    void app.actions.selectSession?.(sessionId);
  };
  return notification;
}

export function handleAttentionEvent(app, event, env = notificationEnvironment()) {
  if (!event || event.unread !== true) return null;
  if (isSessionReadHere(app.state, event.sessionId, env)) {
    void app.actions.reportPresence?.();
    return null;
  }
  return showAttentionNotification(app, event, env);
}

export function attentionClientId() {
  if (cachedClientId) return cachedClientId;
  const generated = typeof globalThis.crypto?.randomUUID === 'function'
    ? `client_${globalThis.crypto.randomUUID()}`
    : `client_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  try {
    const stored = globalThis.sessionStorage?.getItem?.(CLIENT_KEY);
    if (typeof stored === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/u.test(stored)) {
      cachedClientId = stored;
      return cachedClientId;
    }
    globalThis.sessionStorage?.setItem?.(CLIENT_KEY, generated);
  } catch {
    // Why: storage can be unavailable in privacy modes; the in-memory identifier still scopes this window.
  }
  cachedClientId = generated;
  return cachedClientId;
}

export function installAttentionTracking(app) {
  if (typeof window === 'undefined' || typeof document === 'undefined') return () => undefined;
  if (app.attentionTrackingInstalled === true && typeof app.attentionTrackingCleanup === 'function') {
    return app.attentionTrackingCleanup;
  }
  const report = () => {
    void app.actions.reportPresence();
  };
  window.addEventListener('focus', report);
  window.addEventListener('blur', report);
  document.addEventListener('visibilitychange', report);
  app.attentionTrackingInstalled = true;
  app.attentionTrackingCleanup = () => {
    window.removeEventListener('focus', report);
    window.removeEventListener('blur', report);
    document.removeEventListener('visibilitychange', report);
    app.attentionTrackingInstalled = false;
  };
  report();
  return app.attentionTrackingCleanup;
}
