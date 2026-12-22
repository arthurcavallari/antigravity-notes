/**
 * @fileoverview Core constants, bounds, Onyx color palette definitions, and initial state factory for Antigravity Notes.
 */

import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, posix, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = realpathSync(dirname(fileURLToPath(import.meta.url)));
const MODULE_BOOT_HOMEDIR = homedir();

export const SIDECAR_ID = 'notes';
export const PLUGIN_ID = 'notes';
export const PLUGIN_SIDECAR_ID = 'notes/notes';
export const PLUGIN_MANAGED_RECEIPT = '.notes-plugin.json';
export const SIDECAR_TITLE = 'Notes';
export const DEFAULT_PORT = 52325;

const NOTES_SCOPED_ID_RE = /^[a-z0-9][a-z0-9._-]*\/notes$/i;

export function getActiveNotesSidecarId(env = process.env) {
  const fromEnv = typeof env?.ANTIGRAVITY_SIDECAR_ID === 'string' ? env.ANTIGRAVITY_SIDECAR_ID.trim() : '';
  if (
    fromEnv === SIDECAR_ID ||
    fromEnv === PLUGIN_SIDECAR_ID ||
    (!fromEnv.includes('..') && NOTES_SCOPED_ID_RE.test(fromEnv))
  ) {
    return fromEnv;
  }
  return SIDECAR_ID;
}

export const REPO_ROOT = process.env.SIDECAR_REPO_ROOT
  ? resolve(process.env.SIDECAR_REPO_ROOT)
  : resolve(MODULE_DIR, '..');

export const UI_DIR = join(REPO_ROOT, 'ui');
export const ASSETS_DIR = join(REPO_ROOT, 'assets');

export const SCHEMA_VERSION = 1;
export const MAX_CARD_BYTES = 262_144;
export const MAX_PAD_BYTES = 1_048_576;
export const MAX_SENT_CARDS = 300;

export const MIN_SPLIT_RATIO = 0.26;
export const MAX_SPLIT_RATIO = 0.72;
export const DEFAULT_SPLIT_RATIO = 0.44;

export const PALETTE_COLOR_IDS = Object.freeze([
  'rose',
  'amber',
  'emerald',
  'blue',
  'violet',
  'cyan',
]);

export const VALID_CARD_COLORS = new Set(['auto', 'none', ...PALETTE_COLOR_IDS]);
export const VALID_TAG_COLORS = new Set(['none', ...PALETTE_COLOR_IDS]);
export const VALID_COLOR_STYLES = new Set(['wash', 'stripe', 'bold']);
export const VALID_ENTER_BEHAVIORS = new Set(['stash', 'newline']);
export const VALID_STASH_LAYOUTS = new Set(['grid', 'list']);
export const VALID_WORKBENCH_MODES = new Set(['split', 'stash', 'scratchpad']);

const KEYWORD_TAG_COLORS = Object.freeze({
  bug: 'rose',
  fix: 'rose',
  urgent: 'rose',
  hotfix: 'rose',
  warn: 'amber',
  blocked: 'amber',
  perf: 'amber',
  done: 'emerald',
  ready: 'emerald',
  ship: 'emerald',
  later: 'blue',
  todo: 'blue',
  idea: 'violet',
  design: 'violet',
  ux: 'violet',
  mcp: 'cyan',
  api: 'cyan',
});

export function isStrictPlatformAbsolutePath(raw, platform = process.platform) {
  if (typeof raw !== 'string' || !raw || raw.trim() !== raw || /[\0,;]/.test(raw)) {
    return false;
  }
  const segments = platform === 'win32' ? raw.split(/[\\/]+/) : raw.split(/\/+/);
  if (segments.includes('..')) {
    return false;
  }
  if (platform === 'win32') {
    if (/^[\\/]{2}[.?][\\/]/.test(raw)) {
      return false;
    }
    if (/^[A-Za-z]:[\\/]/.test(raw)) {
      return !raw.slice(2).includes(':');
    }
    if (/^\\\\(?![.?]\\)[^\\/?]+[\\/][^\\/?]+/.test(raw)) {
      return !raw.includes(':');
    }
    return false;
  }
  return posix.isAbsolute(raw);
}

export function hasCustomHomeOverride(env = process.env, { platform = process.platform } = {}) {
  const pathApi = platform === 'win32' ? win32 : posix;
  const norm = (p) => {
    const resolved = pathApi.resolve(String(p));
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const effectiveHome = [env?.USERPROFILE, env?.HOME].find((v) => isStrictPlatformAbsolutePath(v, platform));
  if (!effectiveHome) {
    return false;
  }
  const target = norm(effectiveHome);
  return target !== norm(MODULE_BOOT_HOMEDIR) || target !== norm(homedir());
}

export function isIsolatedNotesProfile(
  env = process.env,
  { platform = process.platform, hostHomeDir } = {}
) {
  const pathApi = platform === 'win32' ? win32 : posix;
  const norm = (p) => {
    const resolved = pathApi.resolve(String(p));
    return platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const baseHostHome = hostHomeDir ? String(hostHomeDir) : MODULE_BOOT_HOMEDIR;
  if (!hostHomeDir && hasCustomHomeOverride(env, { platform })) {
    return true;
  }
  if (hostHomeDir) {
    const effectiveHome = [env?.USERPROFILE, env?.HOME].find((v) =>
      isStrictPlatformAbsolutePath(v, platform)
    );
    if (effectiveHome && norm(effectiveHome) !== norm(baseHostHome)) {
      return true;
    }
  }
  const appData = resolveNotesAppDataDir(env, { platform });
  if (!appData) {
    return true;
  }
  const defaultHostAppData = pathApi.join(baseHostHome, '.gemini', 'antigravity');
  return norm(appData) !== norm(defaultHostAppData);
}

export function resolveNotesAppDataDir(env = process.env, { platform = process.platform } = {}) {
  const pathApi = platform === 'win32' ? win32 : posix;
  const rawSidecarAppData = env?.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
  if (rawSidecarAppData !== undefined && rawSidecarAppData !== null && String(rawSidecarAppData) !== '') {
    const strVal = String(rawSidecarAppData);
    return isStrictPlatformAbsolutePath(strVal, platform) ? pathApi.resolve(strVal) : '';
  }
  const rawAppData = env?.ANTIGRAVITY_APP_DATA_DIR;
  if (rawAppData !== undefined && rawAppData !== null && String(rawAppData) !== '') {
    const trimmed = String(rawAppData).trim();
    return isStrictPlatformAbsolutePath(trimmed, platform) ? pathApi.resolve(trimmed) : '';
  }
  const rawExecData = env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (rawExecData !== undefined && rawExecData !== null && String(rawExecData).trim() !== '') {
    const trimmedExec = String(rawExecData).trim();
    if (isStrictPlatformAbsolutePath(trimmedExec, platform)) {
      let cur = pathApi.resolve(trimmedExec);
      while (cur) {
        if (pathApi.basename(cur).toLowerCase() === 'sidecar_data') {
          const parent = pathApi.dirname(cur);
          if (parent && parent !== cur) {
            return parent;
          }
          break;
        }
        const parent = pathApi.dirname(cur);
        if (!parent || parent === cur) {
          break;
        }
        cur = parent;
      }
    }
  }
  const homeRoot = [env?.USERPROFILE, env?.HOME].find((v) => isStrictPlatformAbsolutePath(v, platform)) || homedir();
  return pathApi.join(homeRoot, '.gemini', 'antigravity');
}

export function resolveNotesDataDir(env = process.env, { platform = process.platform } = {}) {
  const pathApi = platform === 'win32' ? win32 : posix;
  const explicitDir = env?.ANTIGRAVITY_NOTES_DATA_DIR
    ? String(env.ANTIGRAVITY_NOTES_DATA_DIR).trim()
    : '';
  if (explicitDir) {
    return pathApi.resolve(explicitDir);
  }
  const rawExecData = env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  if (rawExecData !== undefined && rawExecData !== null && String(rawExecData) !== '') {
    const trimmed = String(rawExecData).trim();
    if (!isStrictPlatformAbsolutePath(trimmed, platform)) {
      return '';
    }
    const resolvedExec = pathApi.resolve(trimmed);
    const canonicalRemapMatch = resolvedExec.match(
      /^(.*?[\\/]sidecar_data)[\\/](?:notes--notes|notes[\\/]notes|hangar(?:--hangar|[\\/]hangar)?|sidecar-hub)(?:[\\/]data)?$/i
    );
    if (canonicalRemapMatch) {
      return pathApi.join(pathApi.normalize(canonicalRemapMatch[1]), SIDECAR_ID, 'data');
    }
    const baseLower = pathApi.basename(resolvedExec).toLowerCase();
    if (baseLower === 'data') {
      return resolvedExec;
    }
    if (baseLower === 'sidecar_data') {
      return pathApi.join(resolvedExec, SIDECAR_ID, 'data');
    }
    if (/(?:^|[\\/])sidecar_data(?:[\\/]|$)/i.test(resolvedExec)) {
      return pathApi.join(resolvedExec, 'data');
    }
    return pathApi.join(resolvedExec, 'sidecar_data', SIDECAR_ID, 'data');
  }
  const appData = resolveNotesAppDataDir(env, { platform });
  return appData ? pathApi.join(appData, 'sidecar_data', SIDECAR_ID, 'data') : '';
}

export function inferDefaultTagColor(tag) {
  const clean = String(tag || '')
    .trim()
    .replace(/^#+/, '')
    .toLowerCase();
  if (Object.hasOwn(KEYWORD_TAG_COLORS, clean)) {
    return KEYWORD_TAG_COLORS[clean];
  }
  let hash = 0;
  for (let i = 0; i < clean.length; i++) {
    hash = ((hash << 5) - hash + clean.charCodeAt(i)) | 0;
  }
  const index = Math.abs(hash) % PALETTE_COLOR_IDS.length;
  return PALETTE_COLOR_IDS[index];
}

export function createInitialState() {
  return {
    schemaVersion: SCHEMA_VERSION,
    settings: {
      enterBehavior: 'stash',
      cardColorStyle: 'wash',
      stashLayout: 'grid',
      workbenchMode: 'split',
      workbenchSplitRatio: DEFAULT_SPLIT_RATIO,
      pinToToolbar: true,
      mcpRead: false,
      mcpWrite: false,
    },
    tagColors: {},
    cards: [],
    scratchpads: [],
  };
}
