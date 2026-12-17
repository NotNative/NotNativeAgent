// SPDX-License-Identifier: Apache-2.0
export function messagePinFor(pins, itemIndex) {
  if (!Number.isSafeInteger(itemIndex) || itemIndex < 0) return null;
  return (pins ?? []).find((pin) => pin.kind === 'message' && pin.source?.itemIndex === itemIndex) ?? null;
}

export function contextPinLabel(pin) {
  if (pin?.kind !== 'message') return 'Note';
  return pin.role === 'assistant' ? 'Assistant message' : 'Your message';
}
