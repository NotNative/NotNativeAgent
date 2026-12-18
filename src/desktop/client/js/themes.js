// SPDX-License-Identifier: Apache-2.0
export const THEME_FORMAT = 'nna-theme';
export const THEME_FORMAT_VERSION = 1;
export const THEME_MAX_IMPORT_LENGTH = 65_536;
export const THEME_BASES = Object.freeze(['light', 'dark', 'system']);
export const THEME_CYCLE_ORDER = Object.freeze(['system', 'light', 'dark']);

export const THEME_TOKENS = Object.freeze([
  { key: 'bg', cssVar: '--bg', label: 'Background' },
  { key: 'bgElevated', cssVar: '--bg-elevated', label: 'Elevated background' },
  { key: 'surface', cssVar: '--surface', label: 'Surface' },
  { key: 'surface2', cssVar: '--surface-2', label: 'Surface secondary' },
  { key: 'surface3', cssVar: '--surface-3', label: 'Surface tertiary' },
  { key: 'sidebar', cssVar: '--sidebar-bg', label: 'Sidebar background' },
  { key: 'border', cssVar: '--border', label: 'Border' },
  { key: 'borderStrong', cssVar: '--border-strong', label: 'Strong border' },
  { key: 'text', cssVar: '--text', label: 'Text' },
  { key: 'textMuted', cssVar: '--text-muted', label: 'Muted text' },
  { key: 'textFaint', cssVar: '--text-faint', label: 'Faint text' },
  { key: 'primary', cssVar: '--primary', label: 'Primary' },
  { key: 'primaryHover', cssVar: '--primary-hover', label: 'Primary hover' },
  { key: 'primarySoft', cssVar: '--primary-soft', label: 'Primary soft' },
  { key: 'primaryContrast', cssVar: '--primary-contrast', label: 'Primary contrast' },
  { key: 'danger', cssVar: '--danger', label: 'Danger' },
  { key: 'dangerSoft', cssVar: '--danger-soft', label: 'Danger soft' },
  { key: 'dangerContrast', cssVar: '--danger-contrast', label: 'Danger contrast' },
  { key: 'warning', cssVar: '--warning', label: 'Warning' },
  { key: 'warningSoft', cssVar: '--warning-soft', label: 'Warning soft' },
  { key: 'success', cssVar: '--success', label: 'Success' },
  { key: 'successSoft', cssVar: '--success-soft', label: 'Success soft' },
  { key: 'info', cssVar: '--info', label: 'Info' },
  { key: 'infoSoft', cssVar: '--info-soft', label: 'Info soft' },
  { key: 'codeBg', cssVar: '--code-bg', label: 'Code background' },
  { key: 'codeText', cssVar: '--code-text', label: 'Code text' },
]);
export const THEME_TOKEN_MAP = Object.freeze(Object.fromEntries(
  THEME_TOKENS.map((token) => [token.key, token.cssVar]),
));
const COLOR_VALUE = /^#(?:[0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/iu;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;

export function isValidThemeColor(value) {
  return typeof value === 'string' && COLOR_VALUE.test(value.trim());
}

export function validateThemeDraft(draft) {
  if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
    throw new Error('Theme draft is invalid.');
  }
  const name = String(draft.name ?? '').trim();
  if (!name || name.length > 80 || CONTROL_CHARACTERS.test(name)) {
    throw new Error('Theme name must be printable text up to 80 characters.');
  }
  const description = String(draft.description ?? '').trim();
  if (description.length > 200 || CONTROL_CHARACTERS.test(description)) {
    throw new Error('Theme description must be printable text up to 200 characters.');
  }
  const base = String(draft.base ?? '');
  if (!THEME_BASES.includes(base)) {
    throw new Error('Theme base must be light, dark, or system.');
  }
  const source = draft.values && typeof draft.values === 'object' && !Array.isArray(draft.values)
    ? draft.values : {};
  const values = {};
  for (const [key, raw] of Object.entries(source)) {
    if (!Object.hasOwn(THEME_TOKEN_MAP, key)) {
      throw new Error(`Unknown theme token: ${key}.`);
    }
    const color = String(raw ?? '').trim();
    if (!color) continue;
    if (!COLOR_VALUE.test(color)) {
      throw new Error(`Token ${key} must be a hex color.`);
    }
    values[key] = color.toLowerCase();
  }
  if (Object.keys(values).length === 0) {
    throw new Error('Set at least one color value.');
  }
  return { name, description, base, values };
}

export function themeExportDocument(theme) {
  return {
    format: THEME_FORMAT,
    version: THEME_FORMAT_VERSION,
    name: String(theme?.name ?? ''),
    description: String(theme?.description ?? ''),
    base: String(theme?.base ?? 'system'),
    values: { ...(theme?.values ?? {}) },
  };
}

export function parseThemeDocument(text) {
  if (typeof text !== 'string' || text.length > THEME_MAX_IMPORT_LENGTH) {
    throw new Error('Theme file must be JSON up to 64 KiB.');
  }
  let document;
  try {
    document = JSON.parse(text);
  } catch {
    throw new Error('Theme file is not valid JSON.');
  }
  if (!document || typeof document !== 'object' || Array.isArray(document)) {
    throw new Error('Theme file must be a JSON object.');
  }
  const allowed = new Set(['format', 'version', 'name', 'description', 'base', 'values']);
  if (Object.keys(document).some((key) => !allowed.has(key))) {
    throw new Error('Theme file contains an unknown field.');
  }
  if (document.format !== THEME_FORMAT || document.version !== THEME_FORMAT_VERSION) {
    throw new Error('Theme file requires format nna-theme version 1.');
  }
  return { format: THEME_FORMAT, version: THEME_FORMAT_VERSION, ...validateThemeDraft(document) };
}

export function themeFileName(theme) {
  const stem = String(theme?.name ?? 'theme').toLowerCase().replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '').slice(0, 48) || 'theme';
  return `${stem}.nna-theme.json`;
}

export function activeCustomTheme(preferences, themes) {
  const id = preferences?.customThemeId ?? null;
  if (!id || !Array.isArray(themes)) return null;
  return themes.find((theme) => theme?.id === id) ?? null;
}

export function nextBuiltInTheme(theme) {
  const index = THEME_CYCLE_ORDER.indexOf(theme);
  return THEME_CYCLE_ORDER[(index + 1) % THEME_CYCLE_ORDER.length];
}

function builtInThemeLabel(theme, dark) {
  if (theme === 'dark') return 'Dark';
  if (theme === 'light') return 'Light';
  return `System · ${dark ? 'Dark' : 'Light'}`;
}

export function themeControlState(preferences, themes, resolvedDark) {
  const theme = activeCustomTheme(preferences, themes);
  const requested = preferences?.theme;
  const builtIn = THEME_CYCLE_ORDER.includes(requested) ? requested : 'system';
  const dark = builtIn === 'dark' || (builtIn === 'system' && resolvedDark === true);
  const nextTheme = nextBuiltInTheme(builtIn);
  const nextLabel = nextTheme[0].toUpperCase() + nextTheme.slice(1);
  if (theme) {
    const label = String(theme.name || 'Custom theme');
    return {
      icon: 'palette', label, nextTheme,
      title: `Theme: ${label} · click to cycle`,
      ariaLabel: `Theme: ${label}. Cycle to ${nextLabel}.`,
    };
  }
  const label = builtInThemeLabel(builtIn, dark);
  return {
    icon: dark ? 'moon' : 'sun', label, nextTheme,
    title: `Theme: ${label} · click to cycle`,
    ariaLabel: `Theme: ${label}. Cycle to ${nextLabel}.`,
  };
}

export function applyTheme(root, preferences, themes, prefersDark) {
  const theme = activeCustomTheme(preferences, themes);
  const base = theme?.base ?? preferences?.theme ?? 'system';
  const dark = base === 'dark' || (base === 'system' && prefersDark === true);
  const style = root?.style;
  for (const token of THEME_TOKENS) {
    if (typeof style?.removeProperty === 'function') style.removeProperty(token.cssVar);
  }
  if (theme?.values && typeof style?.setProperty === 'function') {
    for (const [key, value] of Object.entries(theme.values)) {
      const cssVar = THEME_TOKEN_MAP[key];
      if (cssVar && COLOR_VALUE.test(String(value))) {
        style.setProperty(cssVar, String(value).toLowerCase());
      }
    }
  }
  if (root?.dataset) root.dataset.theme = dark ? 'dark' : 'light';
  return { theme, dark };
}
