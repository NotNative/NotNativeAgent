// SPDX-License-Identifier: Apache-2.0
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createToastController, MAX_TOASTS, toastDuration, toastRole, TOAST_DURATIONS,
} from '../src/desktop/client/js/toast-behavior.js';

function createFakeTimers() {
  let now = 1000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(callback, delay) {
      const id = nextId;
      nextId += 1;
      timers.set(id, { callback, at: now + delay });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, timer]) => timer.at <= target)
          .sort((left, right) => left[1].at - right[1].at)[0];
        if (!due) break;
        const [id, timer] = due;
        timers.delete(id);
        now = timer.at;
        timer.callback();
      }
      now = target;
    },
    pending: () => timers.size,
  };
}

test('toast roles and durations distinguish errors from other tones', () => {
  assert.equal(MAX_TOASTS, 4);
  assert.equal(TOAST_DURATIONS.default, 3500);
  assert.equal(TOAST_DURATIONS.error, 6000);
  assert.equal(toastDuration('error'), 6000);
  assert.equal(toastDuration('warning'), 3500);
  assert.equal(toastDuration('success'), 3500);
  assert.equal(toastDuration('neutral'), 3500);
  assert.equal(toastRole('error'), 'alert');
  assert.equal(toastRole('warning'), 'status');
  assert.equal(toastRole('success'), 'status');
  assert.equal(toastRole('neutral'), 'status');
});

test('toast controller auto-dismisses, bounds the stack, pauses on hover/focus, and clears timers', () => {
  const timers = createFakeTimers();
  const state = { toasts: [] };
  let renders = 0;
  const controller = createToastController({
    state,
    onChange: () => {
      renders += 1;
    },
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    now: timers.now,
  });

  const neutralId = controller.push('Saved.');
  assert.equal(state.toasts.length, 1);
  assert.equal(state.toasts[0].id, neutralId);
  assert.equal(state.toasts[0].tone, 'neutral');
  assert.equal(timers.pending(), 1);
  assert.equal(renders, 1);
  timers.advance(3499);
  assert.equal(state.toasts.length, 1);
  timers.advance(1);
  assert.equal(state.toasts.length, 0);
  assert.equal(timers.pending(), 0);
  assert.equal(renders, 2);

  const errorId = controller.push('Failed.', 'error');
  assert.equal(state.toasts[0].id, errorId);
  timers.advance(5999);
  assert.equal(state.toasts.length, 1);
  timers.advance(1);
  assert.equal(state.toasts.length, 0);

  const ids = [];
  for (let index = 0; index < MAX_TOASTS + 1; index += 1) {
    ids.push(controller.push(`Toast ${index}.`));
  }
  assert.equal(state.toasts.length, MAX_TOASTS);
  assert.equal(state.toasts.some((toast) => toast.id === ids[0]), false);
  assert.equal(timers.pending(), MAX_TOASTS);
  assert.deepEqual(controller.ids(), ids.slice(1));
  controller.clear();
  assert.deepEqual(state.toasts, []);
  assert.equal(timers.pending(), 0);

  const pausedId = controller.push('Read me.', 'warning');
  timers.advance(1000);
  controller.pause(pausedId);
  timers.advance(9000);
  assert.equal(state.toasts.some((toast) => toast.id === pausedId), true);
  controller.pause(pausedId);
  controller.resume(pausedId);
  timers.advance(2499);
  assert.equal(state.toasts.some((toast) => toast.id === pausedId), true);
  timers.advance(1);
  assert.equal(state.toasts.some((toast) => toast.id === pausedId), false);

  const dismissedId = controller.push('Dismiss me.');
  const rendersBefore = renders;
  assert.equal(timers.pending(), 1);
  assert.equal(controller.dismiss(dismissedId), true);
  assert.equal(state.toasts.some((toast) => toast.id === dismissedId), false);
  assert.equal(timers.pending(), 0);
  assert.equal(renders, rendersBefore + 1);
  assert.equal(controller.dismiss(dismissedId), false);
});
