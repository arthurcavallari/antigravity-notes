/**
 * @fileoverview Reconciles Notes `settings.pinToToolbar` with `sidecar.json` `ui_config.views[0].show_in_toolbar`.
 */

import { readFileSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { GLOBAL_SIDECARS_DIR, writeJsonNoBom } from 'antigravity-sidecar-kit/config';
import {
  PLUGIN_ID,
  SIDECAR_ID,
  isIsolatedNotesProfile,
  resolveNotesAppDataDir,
} from './constants.mjs';
import { GLOBAL_PLUGINS_DIR } from './mcp-config.mjs';

const pendingPinSyncTimers = new Map();

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function normKey(p) {
  const normalized = resolve(p).replace(/^([a-z]):/, (_, d) => `${d.toUpperCase()}:`);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function syncNotesToolbarPin(sidecarJsonPath, enabled) {
  if (!sidecarJsonPath) return false;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(sidecarJsonPath, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return false;
  }
  if (!isPlainObject(parsed)) return false;
  const uiCfg = isPlainObject(parsed.ui_config)
    ? parsed.ui_config
    : isPlainObject(parsed.uiConfig)
      ? parsed.uiConfig
      : null;
  if (!uiCfg || !Array.isArray(uiCfg.views) || !isPlainObject(uiCfg.views[0])) {
    return false;
  }
  const firstView = uiCfg.views[0];
  const want = Boolean(enabled);
  let dirty = false;
  if (want) {
    if (firstView.show_in_toolbar !== true || 'showInToolbar' in firstView) {
      delete firstView.showInToolbar;
      firstView.show_in_toolbar = true;
      dirty = true;
    }
  } else if ('show_in_toolbar' in firstView || 'showInToolbar' in firstView) {
    delete firstView.show_in_toolbar;
    delete firstView.showInToolbar;
    dirty = true;
  }
  if (!dirty) return false;
  writeJsonNoBom(sidecarJsonPath, parsed);
  return true;
}

export function resolveNotesManifestPaths({ pluginsDir, sidecarsDir, env = process.env } = {}) {
  let effectivePluginsDir = pluginsDir ? resolve(String(pluginsDir)) : '';
  let effectiveSidecarsDir = sidecarsDir ? resolve(String(sidecarsDir)) : '';

  if (!effectivePluginsDir && !effectiveSidecarsDir) {
    if (isIsolatedNotesProfile(env)) {
      const appData = resolveNotesAppDataDir(env);
      if (!appData) return [];
      const parentDir = dirname(appData);
      const geminiRoot = basename(parentDir).toLowerCase() === '.gemini' ? parentDir : appData;
      effectivePluginsDir = join(geminiRoot, 'config', 'plugins');
      effectiveSidecarsDir = join(geminiRoot, 'config', 'sidecars');
    } else {
      effectivePluginsDir = GLOBAL_PLUGINS_DIR;
      effectiveSidecarsDir = GLOBAL_SIDECARS_DIR;
    }
  }

  const candidates = [
    effectivePluginsDir ? join(effectivePluginsDir, PLUGIN_ID, 'sidecars', SIDECAR_ID, 'sidecar.json') : '',
    effectiveSidecarsDir ? join(effectiveSidecarsDir, SIDECAR_ID, 'sidecar.json') : '',
  ].filter(Boolean);

  const seen = new Set();
  const resolved = [];
  for (const candidate of candidates) {
    let real;
    try {
      real = realpathSync(candidate);
    } catch {
      continue;
    }
    const key = normKey(real);
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push(candidate);
  }
  return resolved;
}

export function scheduleNotesToolbarPinSync(
  enabled,
  { pluginsDir, sidecarsDir, env = process.env, res, immediate = false, delayMs = 50 } = {}
) {
  const want = Boolean(enabled);
  const applyNow = () => {
    const patched = [];
    for (const manifestPath of resolveNotesManifestPaths({ pluginsDir, sidecarsDir, env })) {
      try {
        if (syncNotesToolbarPin(manifestPath, want)) {
          patched.push(manifestPath);
        }
      } catch {}
    }
    return patched;
  };

  if (immediate || !(res && typeof res.once === 'function' && !res.writableEnded)) {
    return applyNow();
  }

  const timerKey = `${pluginsDir || ''}\0${sidecarsDir || ''}\0${env?.ANTIGRAVITY_SIDECAR_APP_DATA_DIR || env?.ANTIGRAVITY_APP_DATA_DIR || ''}`;
  const schedulePatch = () => {
    const existing = pendingPinSyncTimers.get(timerKey);
    if (existing) clearTimeout(existing);
    const tid = setTimeout(() => {
      pendingPinSyncTimers.delete(timerKey);
      applyNow();
    }, delayMs);
    tid.unref?.();
    pendingPinSyncTimers.set(timerKey, tid);
  };
  res.once('finish', schedulePatch);
  return [];
}
