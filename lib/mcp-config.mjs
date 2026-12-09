/**
 * @fileoverview Atomic mcp_config.json registration & RefreshMcpServers lifecycle sync for Antigravity Notes.
 */

import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { GLOBAL_CONFIG_DIR, GLOBAL_SIDECARS_DIR, readJsonSafe } from 'antigravity-sidecar-kit/config';
import { callLsRpc } from 'antigravity-sidecar-kit/rpc';
import { writeJsonAtomic } from 'antigravity-sidecar-kit/state-sync';
import {
  REPO_ROOT,
  SIDECAR_ID,
  isIsolatedNotesProfile,
  resolveNotesAppDataDir,
  resolveNotesDataDir,
} from './constants.mjs';

export const MCP_SERVER_NAME = 'antigravity-notes';
export const DEFAULT_MCP_CONFIG_PATH = join(GLOBAL_CONFIG_DIR, 'mcp_config.json');
export const MCP_CONFIG_PATH = DEFAULT_MCP_CONFIG_PATH;
export const DEFAULT_MCP_ENTRY_PATH = join(REPO_ROOT, 'mcp.mjs');

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

export function resolveDefaultMcpConfigPath(env = process.env) {
  const appData = resolveNotesAppDataDir(env);
  return appData ? join(appData, 'mcp_config.json') : '';
}

function resolveDefaultMcpEntryPath(options, resolvedMcpConfigPath, appData, hasIsolatedProfileOverride) {
  if (options.globalSidecarsDir) {
    const customStable = join(resolve(String(options.globalSidecarsDir)), SIDECAR_ID, 'mcp.mjs');
    if (existsSync(customStable)) {
      return customStable;
    }
  } else if (
    !options.mcpConfigPath
    || (appData && resolvedMcpConfigPath === resolve(join(appData, 'mcp_config.json')))
  ) {
    if (appData) {
      const profileStable = join(appData, 'sidecars', SIDECAR_ID, 'mcp.mjs');
      if (existsSync(profileStable)) {
        return profileStable;
      }
    }
    if (
      (!options.mcpConfigPath && !hasIsolatedProfileOverride)
      || resolvedMcpConfigPath === resolve(DEFAULT_MCP_CONFIG_PATH)
    ) {
      const globalStable = join(GLOBAL_SIDECARS_DIR, SIDECAR_ID, 'mcp.mjs');
      if (existsSync(globalStable)) {
        return globalStable;
      }
    }
  } else if (resolvedMcpConfigPath === resolve(DEFAULT_MCP_CONFIG_PATH)) {
    const globalStable = join(GLOBAL_SIDECARS_DIR, SIDECAR_ID, 'mcp.mjs');
    if (existsSync(globalStable)) {
      return globalStable;
    }
  }
  return DEFAULT_MCP_ENTRY_PATH;
}

async function refreshMcpServersBestEffort(callLsRpcFn) {
  if (typeof callLsRpcFn !== 'function') {
    return;
  }
  await Promise.resolve()
    .then(() => callLsRpcFn('RefreshMcpServers', {}, { sidecarId: SIDECAR_ID }))
    .catch(() => {});
}

export async function syncMcpRegistration(rawOptions = {}) {
  const options = isPlainObject(rawOptions) ? rawOptions : {};
  const uninstall = Boolean(options.uninstall);
  const enabled = Boolean(options.mcpRead) || Boolean(options.mcpWrite);
  const hasExplicitEnv = isPlainObject(options.env);
  const env = hasExplicitEnv ? options.env : process.env;
  const hasIsolatedProfileOverride = isIsolatedNotesProfile(env, {
    ...(options.hostHomeDir ? { hostHomeDir: options.hostHomeDir } : {}),
  });
  const appData = resolveNotesAppDataDir(env);
  const defaultMcpConfigPath = appData ? join(appData, 'mcp_config.json') : '';
  if (!options.mcpConfigPath && !defaultMcpConfigPath) {
    throw new Error('Cannot resolve mcp_config.json path: invalid explicit ANTIGRAVITY_* app data directory.');
  }
  const mcpConfigPath = options.mcpConfigPath
    ? resolve(String(options.mcpConfigPath))
    : resolve(defaultMcpConfigPath);
  const mcpEntryPath = options.mcpEntryPath
    ? resolve(String(options.mcpEntryPath))
    : resolveDefaultMcpEntryPath(options, mcpConfigPath, appData, hasIsolatedProfileOverride);
  const callLsRpcFn = options.callLsRpcFn === undefined ? callLsRpc : options.callLsRpcFn;

  if (uninstall) {
    if (existsSync(mcpConfigPath)) {
      const currentConfig = readJsonSafe(mcpConfigPath, {}, { strict: true });
      const nextServers = isPlainObject(currentConfig.mcpServers)
        ? { ...currentConfig.mcpServers }
        : {};
      delete nextServers[MCP_SERVER_NAME];
      writeJsonAtomic(mcpConfigPath, {
        ...currentConfig,
        mcpServers: nextServers,
      });
    }
    await refreshMcpServersBestEffort(callLsRpcFn);
    return { registered: false, enabled: false };
  }

  const explicitDataDir = typeof options.dataDir === 'string' && options.dataDir.trim()
    ? resolve(options.dataDir.trim())
    : '';
  const hasCustomDataEnv = Boolean(
    (hasExplicitEnv || !options.mcpConfigPath)
    && (
      hasIsolatedProfileOverride
      || env?.ANTIGRAVITY_SIDECAR_APP_DATA_DIR
      || env?.ANTIGRAVITY_APP_DATA_DIR
      || env?.ANTIGRAVITY_EXECUTABLE_DATA_DIR
      || env?.ANTIGRAVITY_NOTES_DATA_DIR
    )
  );
  let resolvedEnvDataDir = explicitDataDir;
  if (!resolvedEnvDataDir && hasCustomDataEnv) {
    const candidateDataDir = resolveNotesDataDir(env);
    if (!candidateDataDir) {
      throw new Error('Cannot resolve Notes data directory: invalid explicit ANTIGRAVITY_* environment variable.');
    }
    resolvedEnvDataDir = resolve(candidateDataDir);
  }

  const currentConfig = readJsonSafe(mcpConfigPath, {}, { strict: true });
  const prevServers = isPlainObject(currentConfig.mcpServers) ? currentConfig.mcpServers : {};
  const prevEntry = isPlainObject(prevServers[MCP_SERVER_NAME]) ? prevServers[MCP_SERVER_NAME] : {};
  const mergedEnv = {
    ...(isPlainObject(prevEntry.env) ? prevEntry.env : {}),
    ...(resolvedEnvDataDir ? { ANTIGRAVITY_NOTES_DATA_DIR: resolvedEnvDataDir } : {}),
  };

  const nextEntry = {
    ...(Object.keys(mergedEnv).length > 0 ? { env: mergedEnv } : {}),
    command: process.execPath,
    args: [mcpEntryPath],
    disabled: !enabled,
  };

  writeJsonAtomic(mcpConfigPath, {
    ...currentConfig,
    mcpServers: {
      ...prevServers,
      [MCP_SERVER_NAME]: nextEntry,
    },
  });

  await refreshMcpServersBestEffort(callLsRpcFn);
  return { registered: true, enabled };
}
