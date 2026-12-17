// SPDX-License-Identifier: Apache-2.0

export const PROJECT_ICON_CHOICES = Object.freeze([
  { key: 'code', label: 'Code' },
  { key: 'terminal', label: 'Terminal' },
  { key: 'rocket', label: 'Rocket' },
  { key: 'flask', label: 'Lab' },
  { key: 'gamepad', label: 'Game' },
  { key: 'briefcase', label: 'Work' },
  { key: 'home', label: 'Home' },
  { key: 'globe', label: 'Web' },
  { key: 'leaf', label: 'Nature' },
  { key: 'shield', label: 'Security' },
  { key: 'palette', label: 'Design' },
  { key: 'server', label: 'Server' },
  { key: 'book', label: 'Docs' },
  { key: 'heart', label: 'Favorite' },
  { key: 'bot', label: 'Bot' },
  { key: 'tools', label: 'Tools' },
  { key: 'chart', label: 'Analytics' },
  { key: 'camera', label: 'Media' },
  { key: 'music', label: 'Music' },
  { key: 'spark', label: 'Spark' },
]);

export const PROJECT_COLOR_PRESETS = Object.freeze([
  { value: '#ef4444', label: 'Red' },
  { value: '#f97316', label: 'Orange' },
  { value: '#eab308', label: 'Yellow' },
  { value: '#22c55e', label: 'Green' },
  { value: '#14b8a6', label: 'Teal' },
  { value: '#3b82f6', label: 'Blue' },
  { value: '#8b5cf6', label: 'Violet' },
  { value: '#ec4899', label: 'Pink' },
]);

const ICON_KEYS = new Set(PROJECT_ICON_CHOICES.map((choice) => choice.key));
const HEX_COLOR_PATTERN = /^#[0-9a-fA-F]{6}$/u;

export function normalizeProjectIcon(value) {
  return typeof value === 'string' && ICON_KEYS.has(value) ? value : null;
}

export function normalizeProjectColor(value) {
  return typeof value === 'string' && HEX_COLOR_PATTERN.test(value) ? value.toLowerCase() : null;
}

export function projectIconName(project) {
  return normalizeProjectIcon(project?.icon) ?? 'folder';
}

export function projectColorValue(project) {
  return normalizeProjectColor(project?.color);
}
