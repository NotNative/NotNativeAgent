// SPDX-License-Identifier: Apache-2.0
import { installBootActions, installNewSessionActions, installNewSessionSendAction, installProjectDialogActions, installActionUtilities } from './actions-core.js';
import { installSessionNavigationActions, installConversationActions, installAttachmentActions, installSessionConfigActions, installSessionLifecycleActions, installWaitingActions, installTranscriptActions, installViewActions } from './actions-session.js';
import { installPanelActions, installFileActions, installDiffActions, installGitWriteActions, installTerminalActions } from './actions-workspace.js';
import { installSettingsNavigationActions, installProviderActions } from './actions-settings.js';
import { installScheduledActions } from './actions-scheduled.js';
import { installWorkActions } from './actions-work.js';
import { installPaletteActions } from './actions-palette.js';
import { installFolderActions } from './actions-folders.js';
import { installSnippetActions } from './actions-snippets.js';
import { installContextPinActions } from './actions-context-pins.js';
import { installWorktreeActions } from './actions-worktree.js';
import { installProjectActionActions } from './actions-project-actions.js';
import { installNotificationActions } from './actions-notifications.js';

export function createActions(app) {
  const actions = {};
  installBootActions(app, actions);
  installNewSessionActions(app, actions);
  installNewSessionSendAction(app, actions);
  installProjectDialogActions(app, actions);
  installActionUtilities(app, actions);
  installSessionNavigationActions(app, actions);
  installConversationActions(app, actions);
  installAttachmentActions(app, actions);
  installSessionConfigActions(app, actions);
  installSessionLifecycleActions(app, actions);
  installWaitingActions(app, actions);
  installTranscriptActions(app, actions);
  installViewActions(app, actions);
  installPanelActions(app, actions);
  installFileActions(app, actions);
  installDiffActions(app, actions);
  installGitWriteActions(app, actions);
  installTerminalActions(app, actions);
  installSettingsNavigationActions(app, actions);
  installProviderActions(app, actions);
  installScheduledActions(app, actions);
  installWorkActions(app, actions);
  installPaletteActions(app, actions);
  installFolderActions(app, actions);
  installSnippetActions(app, actions);
  installContextPinActions(app, actions);
  installWorktreeActions(app, actions);
  installProjectActionActions(app, actions);
  installNotificationActions(app, actions);
  return actions;
}
