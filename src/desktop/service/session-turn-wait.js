// SPDX-License-Identifier: Apache-2.0
export async function waitForTurnIdle(ctx, timeoutMs, isIdle) {
  if (!ctx) return true;
  const operation = ctx.busyOperation;
  if (!operation) return isIdle(ctx);
  const settled = await new Promise((resolve) => {
    let timer = null;
    const finish = (value) => {
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    timer = setTimeout(() => finish(false), Math.max(0, timeoutMs));
    timer.unref?.();
    Promise.resolve(operation).then(() => finish(true), () => finish(true));
  });
  return settled && isIdle(ctx) && ctx.waiting.length === 0;
}
