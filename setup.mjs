#!/usr/bin/env node
/**
 * @fileoverview Plugin-first setup & uninstall CLI for Antigravity Notes.
 * Installs a managed real-directory plugin bridge at ~/.gemini/config/plugins/notes
 * (with launch.mjs and mcp.mjs bridges) and preserves all MCP CLI flags:
 * `--mcp-read`, `--no-mcp-read`, `--mcp-write`, `--no-mcp-write`, `--with-mcp`, `--no-mcp`,
 * `--copy`, `--link`, `--force`, `--skip-tests`, and `--uninstall`.
 */

import { execFileSync } from 'node:child_process';
import {
  closeSync,
  constants as fsConstants,
  copyFileSync,
  cpSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CONFIG_JSON_PATH,
  GLOBAL_SIDECARS_DIR,
  HANGAR_PACKAGES_DIR,
  readJsonSafe,
  writeJsonNoBom,
} from 'antigravity-sidecar-kit/config';
import { callLsRpc, getLsConfig, killSidecarProcessByPortOrPid } from 'antigravity-sidecar-kit/rpc';
import {
  configureRepoGitHooks,
  createSidecarLink,
  isRealDirectory,
  removeLinkOrDir,
  resolvePermanentLinkSource,
} from 'antigravity-sidecar-kit/setup';
import { writeJsonAtomic } from 'antigravity-sidecar-kit/state-sync';
import {
  DEFAULT_PORT,
  PLUGIN_ID,
  PLUGIN_MANAGED_RECEIPT,
  PLUGIN_SIDECAR_ID,
  REPO_ROOT,
  SIDECAR_ID,
  SIDECAR_TITLE,
  createInitialState,
  isIsolatedNotesProfile,
  resolveNotesAppDataDir,
  resolveNotesDataDir,
} from './lib/constants.mjs';
import { GLOBAL_PLUGINS_DIR, syncMcpRegistration } from './lib/mcp-config.mjs';
import { applyNotesAction } from './lib/notes-store.mjs';
import { syncNotesToolbarPin } from './lib/toolbar-pin.mjs';

const MODULE_PATH = realpathSync(fileURLToPath(import.meta.url));

const REQUIRED_SETUP_FILES = Object.freeze([
  'plugin.json',
  'assets/logo.svg',
  'sidecar.json',
  'sidecars/notes/sidecar.json',
  'hub-manifest.json',
  'launch.mjs',
  'server.mjs',
  'mcp.mjs',
  'ui/markdown.js',
]);

const BRIDGE_MANAGED_FILES = Object.freeze([
  'plugin.json',
  'README.md',
  'assets/logo.svg',
  'sidecars/notes/sidecar.json',
  'launch.mjs',
  'mcp.mjs',
  PLUGIN_MANAGED_RECEIPT,
]);

const BRIDGE_LAUNCH_SOURCE = `/** @fileoverview Managed plugin bridge launcher for Antigravity Notes. */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const bridgeDir = dirname(fileURLToPath(import.meta.url));
const receiptPath = join(bridgeDir, '${PLUGIN_MANAGED_RECEIPT}');
let targetDir = '';
try {
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8').replace(/^\\uFEFF/, ''));
  targetDir = typeof receipt?.targetDir === 'string' && isAbsolute(receipt.targetDir) ? receipt.targetDir : '';
} catch (err) {
  console.error('[notes] Failed to read plugin bridge receipt:', err?.message || err);
  process.exit(1);
}
const targetLaunch = targetDir ? join(targetDir, 'launch.mjs') : '';
if (!targetLaunch || !existsSync(targetLaunch)) {
  console.error('[notes] Plugin bridge target missing:', targetLaunch || '(unset)', '— run "npx antigravity-notes" or "npm run setup" to repair.');
  process.exit(1);
}
const mod = await import(pathToFileURL(targetLaunch).href);
if (typeof mod?.runNotesLauncherMain === 'function') {
  await mod.runNotesLauncherMain();
} else {
  console.error('[notes] Plugin bridge target does not export runNotesLauncherMain:', targetLaunch);
  process.exit(1);
}
`;

const BRIDGE_MCP_SOURCE = `#!/usr/bin/env node
/** @fileoverview Managed plugin bridge stdio MCP entrypoint for Antigravity Notes. */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const bridgeDir = dirname(fileURLToPath(import.meta.url));
const receiptPath = join(bridgeDir, '${PLUGIN_MANAGED_RECEIPT}');
let targetDir = '';
try {
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8').replace(/^\\uFEFF/, ''));
  targetDir = typeof receipt?.targetDir === 'string' && isAbsolute(receipt.targetDir) ? receipt.targetDir : '';
} catch (err) {
  console.error('[notes] Failed to read plugin bridge receipt:', err?.message || err);
  process.exit(1);
}
const targetMcp = targetDir ? join(targetDir, 'mcp.mjs') : '';
if (!targetMcp || !existsSync(targetMcp)) {
  console.error('[notes] Plugin bridge MCP target missing:', targetMcp || '(unset)', '— run "npx antigravity-notes" or "npm run setup" to repair.');
  process.exit(1);
}
const mod = await import(pathToFileURL(targetMcp).href);
if (typeof mod?.startNotesMcpStdio === 'function') {
  mod.startNotesMcpStdio({ exitOnClose: true });
} else {
  console.error('[notes] Plugin bridge target does not export startNotesMcpStdio:', targetMcp);
  process.exit(1);
}
`;

function isPlainObject(val) {
  return Boolean(val) && typeof val === 'object' && !Array.isArray(val);
}

function pathExistsOrLink(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function tryRealpath(targetPath) {
  if (!targetPath) return '';
  try {
    return typeof realpathSync.native === 'function'
      ? realpathSync.native(targetPath)
      : realpathSync(targetPath);
  } catch {
    return '';
  }
}

function canonicalPath(targetPath) {
  if (!targetPath) return '';
  const resolved = tryRealpath(targetPath) || resolve(targetPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function samePath(a, b) {
  if (!a || !b) return false;
  return canonicalPath(a) === canonicalPath(b);
}

function inspectPathKind(targetPath) {
  try {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) return 'symlink';
    if (st.isDirectory()) return 'dir';
    return 'file';
  } catch {
    return 'missing';
  }
}

function safeRemoveLinkOrDir(targetPath, warn) {
  try {
    return removeLinkOrDir(targetPath);
  } catch (err) {
    if (err?.code === 'EBUSY' || err?.code === 'EPERM' || err?.code === 'ENOTEMPTY') {
      warn?.(
        `[${SIDECAR_ID}] Could not remove ${targetPath} (${err.code}: files may still be in use). Close Antigravity or remove it manually.`
      );
      return false;
    }
    throw err;
  }
}

function readConfigStrict(configJsonPath) {
  try {
    const parsed = readJsonSafe(configJsonPath, {}, { strict: true });
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function updateAgyPluginConfig(
  pluginId,
  enabled,
  configJsonPath = CONFIG_JSON_PATH,
  { createIfMissing = false } = {}
) {
  if (!pluginId || !configJsonPath) return false;
  const fileExists = existsSync(configJsonPath);
  if (enabled === null) {
    if (!fileExists) return false;
    const cfg = readConfigStrict(configJsonPath);
    if (!cfg || !isPlainObject(cfg.plugins)) return false;
    if (!Object.prototype.hasOwnProperty.call(cfg.plugins, pluginId)) return false;
    delete cfg.plugins[pluginId];
    writeJsonNoBom(configJsonPath, cfg);
    return true;
  }
  if (typeof enabled !== 'boolean') return false;
  if (!fileExists && !createIfMissing) return false;

  const cfg = fileExists ? readConfigStrict(configJsonPath) : {};
  if (!cfg) return false;
  if (!isPlainObject(cfg.plugins)) {
    cfg.plugins = {};
  }
  const existing = isPlainObject(cfg.plugins[pluginId]) ? cfg.plugins[pluginId] : {};
  cfg.plugins[pluginId] = {
    ...existing,
    enabled: Boolean(enabled),
  };
  writeJsonNoBom(configJsonPath, cfg);
  return true;
}

export function removeAgySidecarEntry(sidecarIds, configJsonPath = CONFIG_JSON_PATH) {
  const ids = Array.isArray(sidecarIds) ? sidecarIds : sidecarIds ? [sidecarIds] : [];
  if (ids.length === 0 || !configJsonPath || !existsSync(configJsonPath)) return false;
  const cfg = readConfigStrict(configJsonPath);
  if (!cfg || !isPlainObject(cfg.sidecars)) return false;
  let changed = false;
  for (const id of ids) {
    if (id && Object.prototype.hasOwnProperty.call(cfg.sidecars, id)) {
      delete cfg.sidecars[id];
      changed = true;
    }
  }
  if (!changed) return false;
  writeJsonNoBom(configJsonPath, cfg);
  return true;
}

function readRegularFileSafe(filePath, encoding) {
  let fd;
  try {
    fd = openSync(filePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    if (!fstatSync(fd).isFile()) return { kind: 'non-file' };
    return { kind: 'file', content: encoding ? readFileSync(fd, encoding) : readFileSync(fd) };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { kind: 'missing' };
    if (err?.code === 'ELOOP' || err?.code === 'EISDIR' || err?.code === 'EPERM' || err?.code === 'EACCES') {
      return { kind: 'non-file' };
    }
    return { kind: 'error', error: err };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

export function readNotesManagedReceipt(pluginDir) {
  if (!pluginDir || !isRealDirectory(pluginDir)) return null;
  if (pathExistsOrLink(join(pluginDir, '.git'))) return null;
  const receiptPath = join(pluginDir, PLUGIN_MANAGED_RECEIPT);
  try {
    const res = readRegularFileSafe(receiptPath, 'utf8');
    if (res.kind !== 'file') return null;
    const parsed = JSON.parse(res.content.replace(/^\uFEFF/, ''));
    if (
      !isPlainObject(parsed) ||
      parsed.managedBy !== 'antigravity-notes' ||
      typeof parsed.targetDir !== 'string' ||
      !parsed.targetDir.trim()
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function isNotesManagedPluginDir(pluginDir) {
  return Boolean(readNotesManagedReceipt(pluginDir));
}

function assertPluginBridgeSafe(pluginDir, sourceRealPath, force, { willCopy = false } = {}) {
  const kind = inspectPathKind(pluginDir);
  if (force || kind === 'missing' || kind === 'symlink') return;
  if (kind === 'dir' && isNotesManagedPluginDir(pluginDir)) return;
  if (!willCopy && kind === 'dir' && samePath(pluginDir, sourceRealPath)) return;
  const err = new Error(
    `Refusing to replace ${pluginDir}: it is an unmanaged ${kind === 'dir' ? 'directory' : 'file'}, not a managed Notes plugin bridge. Run setup from inside that directory, move it away, or re-run with --force to replace it.`
  );
  err.code = 'EINPLACECHECKOUT';
  throw err;
}

/**
 * Installs Antigravity Notes into ~/.gemini/config/plugins/notes as a real directory
 * (not a symlink/junction), because Antigravity's Language Server ignores symlinks inside plugins/.
 * Files are overwritten in place so updates succeed on Windows even while running.
 */
export function installNotesPluginBridge(
  targetSourceDir,
  pluginDir,
  { mode = 'copy', version = '', force = false, warn } = {}
) {
  const resolvedTarget = tryRealpath(resolve(targetSourceDir)) || resolve(targetSourceDir);
  let priorState = { kind: 'missing' };

  if (pathExistsOrLink(pluginDir)) {
    const st = lstatSync(pluginDir);
    if (st.isSymbolicLink()) {
      let priorTarget = '';
      try {
        priorTarget = resolve(dirname(pluginDir), readlinkSync(pluginDir));
      } catch {}
      removeLinkOrDir(pluginDir);
      priorState = { kind: 'symlink', target: priorTarget };
    } else if (st.isDirectory() && isNotesManagedPluginDir(pluginDir)) {
      const snapshot = new Map();
      const nonFiles = new Set();
      for (const rel of BRIDGE_MANAGED_FILES) {
        const full = join(pluginDir, rel);
        const res = readRegularFileSafe(full);
        if (res.kind === 'file') {
          snapshot.set(rel, res.content);
        } else if (res.kind === 'non-file') {
          nonFiles.add(rel);
        }
      }
      priorState = { kind: 'managed', files: snapshot, nonFiles };
    } else if (st.isDirectory() && samePath(pluginDir, resolvedTarget)) {
      return {
        installedPath: pluginDir,
        targetDir: resolvedTarget,
        inPlace: true,
        commit: () => {},
        rollback: () => {},
      };
    } else if (force) {
      const backupPath = `${pluginDir}.notes-bak-${process.pid}-${Date.now()}`;
      renameSync(pluginDir, backupPath);
      priorState = { kind: 'forced', backupPath };
    } else {
      const err = new Error(
        `${pluginDir} is an unmanaged ${st.isDirectory() ? 'folder' : 'file'}, not managed by Antigravity Notes; refusing to replace it. Move or remove it manually, or re-run with --force.`
      );
      err.code = 'EINPLACECHECKOUT';
      throw err;
    }
  }

  const commit = () => {
    if (priorState.kind === 'forced' && priorState.backupPath) {
      safeRemoveLinkOrDir(priorState.backupPath, warn);
      priorState.backupPath = '';
    }
  };

  const rollback = () => {
    try {
      if (priorState.kind === 'missing') {
        safeRemoveLinkOrDir(pluginDir, warn);
      } else if (priorState.kind === 'forced') {
        safeRemoveLinkOrDir(pluginDir, warn);
        if (priorState.backupPath && pathExistsOrLink(priorState.backupPath)) {
          renameSync(priorState.backupPath, pluginDir);
          priorState.backupPath = '';
        }
      } else if (priorState.kind === 'symlink') {
        safeRemoveLinkOrDir(pluginDir, warn);
        if (priorState.target && existsSync(priorState.target)) {
          createSidecarLink(priorState.target, pluginDir);
        }
      } else if (priorState.kind === 'managed') {
        for (const rel of BRIDGE_MANAGED_FILES) {
          if (priorState.nonFiles?.has(rel)) continue;
          const full = join(pluginDir, rel);
          if (priorState.files.has(rel)) {
            mkdirSync(dirname(full), { recursive: true });
            writeFileSync(full, priorState.files.get(rel));
          } else {
            safeRemoveLinkOrDir(full, warn);
          }
        }
      }
    } catch (rbErr) {
      warn?.(`[${SIDECAR_ID}] Bridge rollback warning for ${pluginDir}: ${rbErr?.message || rbErr}`);
    }
  };

  try {
    mkdirSync(join(pluginDir, 'sidecars', 'notes'), { recursive: true });
    const srcPluginJson = join(resolvedTarget, 'plugin.json');
    if (existsSync(srcPluginJson)) {
      copyFileSync(srcPluginJson, join(pluginDir, 'plugin.json'));
    }
    const srcReadme = join(resolvedTarget, 'README.md');
    if (existsSync(srcReadme)) {
      copyFileSync(srcReadme, join(pluginDir, 'README.md'));
    }
    const srcLogo = join(resolvedTarget, 'assets', 'logo.svg');
    if (existsSync(srcLogo)) {
      mkdirSync(join(pluginDir, 'assets'), { recursive: true });
      copyFileSync(srcLogo, join(pluginDir, 'assets', 'logo.svg'));
    }
    const srcSidecarJson = join(resolvedTarget, 'sidecars', 'notes', 'sidecar.json');
    if (existsSync(srcSidecarJson)) {
      copyFileSync(srcSidecarJson, join(pluginDir, 'sidecars', 'notes', 'sidecar.json'));
    }

    writeFileSync(join(pluginDir, 'launch.mjs'), BRIDGE_LAUNCH_SOURCE, 'utf8');
    writeFileSync(join(pluginDir, 'mcp.mjs'), BRIDGE_MCP_SOURCE, 'utf8');
    const resolvedVersion =
      String(version || '').trim() ||
      readJsonSafe(join(resolvedTarget, 'package.json'), {})?.version ||
      readJsonSafe(srcPluginJson, {})?.version ||
      '';
    writeJsonNoBom(join(pluginDir, PLUGIN_MANAGED_RECEIPT), {
      managedBy: 'antigravity-notes',
      mode,
      version: resolvedVersion,
      targetDir: resolvedTarget,
      installedAt: new Date().toISOString(),
    });
  } catch (err) {
    rollback();
    throw err;
  }

  return {
    installedPath: pluginDir,
    targetDir: resolvedTarget,
    inPlace: false,
    commit,
    rollback,
  };
}

function removeLegacyLinkIfSafe(linkPath, { resolvedRepoRoot, force = false, log, warn } = {}) {
  const kind = inspectPathKind(linkPath);
  if (kind === 'missing') return false;
  if (kind === 'dir') {
    if (samePath(linkPath, resolvedRepoRoot)) {
      log?.(`[${SIDECAR_ID}] Preserving in-place repository directory at ${linkPath}.`);
      return false;
    }
    if (!force) {
      warn?.(
        `[${SIDECAR_ID}] Not removing legacy directory ${linkPath}: it is a real directory, not a link. Move or delete it manually (or re-run with --force).`
      );
      return false;
    }
  } else if (kind === 'file' && !force) {
    warn?.(
      `[${SIDECAR_ID}] Not removing legacy file ${linkPath}: it is not a link. Move or delete it manually (or re-run with --force).`
    );
    return false;
  }
  const removed = safeRemoveLinkOrDir(linkPath, warn);
  if (removed) {
    log?.(`[${SIDECAR_ID}] Removed legacy link ${linkPath}`);
  }
  return removed;
}

function pruneManagedPackages(packagesDir, resolvedRepoRoot, warn) {
  if (!existsSync(packagesDir)) return;
  for (const entry of readdirSync(packagesDir)) {
    if (!entry.startsWith(`${SIDECAR_ID}@`)) continue;
    const entryPath = join(packagesDir, entry);
    if (samePath(entryPath, resolvedRepoRoot)) continue;
    safeRemoveLinkOrDir(entryPath, warn);
  }
}

export function parseSetupFlags(rawArgs = []) {
  const args = Array.isArray(rawArgs) ? rawArgs : [];
  let uninstall = false;
  let hasMcpFlags = false;
  let mcpRead;
  let mcpWrite;

  for (const raw of args) {
    const arg = String(raw || '').trim();
    if (arg === '--uninstall') {
      uninstall = true;
    } else if (arg === '--with-mcp') {
      hasMcpFlags = true;
      mcpRead = true;
      mcpWrite = true;
    } else if (arg === '--no-mcp') {
      hasMcpFlags = true;
      mcpRead = false;
      mcpWrite = false;
    } else if (arg === '--mcp-read') {
      hasMcpFlags = true;
      mcpRead = true;
    } else if (arg === '--no-mcp-read') {
      hasMcpFlags = true;
      mcpRead = false;
    } else if (arg === '--mcp-write') {
      hasMcpFlags = true;
      mcpWrite = true;
    } else if (arg === '--no-mcp-write') {
      hasMcpFlags = true;
      mcpWrite = false;
    }
  }

  return { uninstall, hasMcpFlags, mcpRead, mcpWrite };
}

function syncLocalSidecarKit(repoRoot, env, log = console.log) {
  if (env?.ANTIGRAVITY_DEV_SYNC_KIT !== '1') {
    return;
  }
  const siblingKitLib = join(repoRoot, '..', 'antigravity-sidecar-kit', 'lib');
  const localKitLib = join(repoRoot, 'node_modules', 'antigravity-sidecar-kit', 'lib');
  if (existsSync(siblingKitLib) && existsSync(join(repoRoot, 'node_modules', 'antigravity-sidecar-kit'))) {
    cpSync(siblingKitLib, localKitLib, { recursive: true });
    log(`[${SIDECAR_ID}] Synced sibling antigravity-sidecar-kit/lib -> ${localKitLib}`);
  }
}

export async function runNotesSetup(rawArgs = process.argv.slice(2), rawOptions = {}) {
  if (Number.parseInt(process.versions.node.split('.')[0], 10) < 20) {
    throw new Error(
      `Node.js >= 20.0.0 is required (current: ${process.version}). Switch Node versions (e.g. "nvm use 22") and try again.`
    );
  }

  const args = Array.isArray(rawArgs) ? rawArgs : [];
  const options = isPlainObject(rawOptions) ? rawOptions : {};
  const hasExplicitEnv = isPlainObject(options.env);
  const env = hasExplicitEnv ? options.env : process.env;
  const hasCustomAppDataEnv = isIsolatedNotesProfile(env);
  const appData = resolveNotesAppDataDir(env);
  const repoRoot = options.repoRoot ? resolve(String(options.repoRoot)) : REPO_ROOT;
  const resolvedRepoRoot = tryRealpath(repoRoot) || repoRoot;
  const hasCustomDataDir = Boolean(options.dataDir);
  const dataDir = hasCustomDataDir ? resolve(String(options.dataDir)) : resolveNotesDataDir(env);
  if (!dataDir) {
    throw new Error('Cannot resolve Notes data directory: invalid explicit ANTIGRAVITY_* environment variable.');
  }
  if (!appData && (!options.globalSidecarsDir || !options.configJsonPath || !options.mcpConfigPath)) {
    throw new Error('Cannot resolve Antigravity app data directory: invalid explicit ANTIGRAVITY_* environment variable.');
  }
  const isCustomSidecarsDir =
    Boolean(options.globalSidecarsDir) && !samePath(resolve(String(options.globalSidecarsDir)), GLOBAL_SIDECARS_DIR);
  const isCustomPluginsDir =
    Boolean(options.globalPluginsDir) && !samePath(resolve(String(options.globalPluginsDir)), GLOBAL_PLUGINS_DIR);
  const customSandboxRoot = isCustomSidecarsDir
    ? dirname(resolve(String(options.globalSidecarsDir)))
    : isCustomPluginsDir
      ? dirname(resolve(String(options.globalPluginsDir)))
      : '';
  const effectiveSidecarsDir = options.globalSidecarsDir
    ? resolve(String(options.globalSidecarsDir))
    : customSandboxRoot
      ? join(customSandboxRoot, 'sidecars')
      : hasCustomAppDataEnv && appData
        ? join(appData, 'sidecars')
        : resolve(GLOBAL_SIDECARS_DIR);
  const effectivePluginsDir = options.globalPluginsDir
    ? resolve(String(options.globalPluginsDir))
    : customSandboxRoot
      ? join(customSandboxRoot, 'plugins')
      : hasCustomAppDataEnv && appData
        ? join(appData, 'plugins')
        : resolve(GLOBAL_PLUGINS_DIR);
  const effectiveConfigJsonPath = options.configJsonPath
    ? resolve(String(options.configJsonPath))
    : customSandboxRoot
      ? join(customSandboxRoot, 'config.json')
      : hasCustomAppDataEnv && appData
        ? join(appData, 'config.json')
        : resolve(CONFIG_JSON_PATH);
  const effectivePackagesDir = options.packagesDir
    ? resolve(String(options.packagesDir))
    : customSandboxRoot
      ? join(customSandboxRoot, 'packages')
      : hasCustomAppDataEnv && appData
        ? join(appData, 'packages')
        : resolve(HANGAR_PACKAGES_DIR);
  const effectiveMcpConfigPath = options.mcpConfigPath
    ? resolve(String(options.mcpConfigPath))
    : customSandboxRoot
      ? join(customSandboxRoot, 'mcp_config.json')
      : hasCustomAppDataEnv && appData
        ? join(appData, 'mcp_config.json')
        : undefined;
  const statePath = join(dataDir, 'state.json');
  const effectiveRpcOptions = (hasCustomDataDir || hasCustomAppDataEnv) && !options.rpcOptions?.sidecarDataRoot
    ? { ...(isPlainObject(options.rpcOptions) ? options.rpcOptions : {}), sidecarDataRoot: join(dataDir, '_rpc_sandbox') }
    : options.rpcOptions;
  const flags = parseSetupFlags(args);
  const force = args.includes('--force');
  let useCopy = Boolean(options.copy);
  for (const arg of args) {
    if (arg === '--copy') useCopy = true;
    else if (arg === '--link') useCopy = false;
  }

  const log = typeof options.log === 'function' ? options.log : console.log;
  const warn = typeof options.warn === 'function' ? options.warn : console.warn;
  const execFn = options.execFn || execFileSync;
  const killProcessFn = options.killProcessFn || killSidecarProcessByPortOrPid;

  let finalSettings = null;
  let persistedPinToToolbar = true;
  const syncMcpFlagsToStateFile = () => {
    const existingState = readJsonSafe(statePath, null) || createInitialState();
    const prevSettings = isPlainObject(existingState.settings) ? existingState.settings : {};
    const nextRead = flags.mcpRead !== undefined ? flags.mcpRead : Boolean(prevSettings.mcpRead);
    const nextWrite = flags.mcpWrite !== undefined ? flags.mcpWrite : Boolean(prevSettings.mcpWrite);
    persistedPinToToolbar = prevSettings.pinToToolbar !== false;
    if (flags.hasMcpFlags && !flags.uninstall) {
      const patch = {};
      if (flags.mcpRead !== undefined) patch.mcpRead = flags.mcpRead;
      if (flags.mcpWrite !== undefined) patch.mcpWrite = flags.mcpWrite;
      const { nextState } = applyNotesAction(existingState, 'settings-update', patch);
      writeJsonAtomic(statePath, nextState);
    }
    finalSettings = { mcpRead: nextRead, mcpWrite: nextWrite };
    return finalSettings;
  };

  // Preserve custom runSidecarSetupFn injection hook for caller/test compatibility
  if (typeof options.runSidecarSetupFn === 'function') {
    const setupRes = await options.runSidecarSetupFn({
      sidecarId: SIDECAR_ID,
      displayName: SIDECAR_TITLE,
      port: DEFAULT_PORT,
      sidecarDir: repoRoot,
      repoRoot,
      entryScript: 'launch.mjs',
      requiredFiles: options.requiredFiles || [...REQUIRED_SETUP_FILES],
      args,
      globalPluginsDir: effectivePluginsDir,
      globalSidecarsDir: effectiveSidecarsDir,
      configJsonPath: effectiveConfigJsonPath,
      packagesDir: effectivePackagesDir,
      ...(effectiveRpcOptions ? { rpcOptions: effectiveRpcOptions } : {}),
      ...(options.execFn ? { execFn: options.execFn } : {}),
      ...(options.restartDelayMs !== undefined ? { restartDelayMs: options.restartDelayMs } : {}),
      onBeforeSetup: async (ctx) => {
        syncLocalSidecarKit(repoRoot, env, log);
        const settings = syncMcpFlagsToStateFile();
        if (typeof options.onBeforeSetup === 'function') {
          await options.onBeforeSetup({ ...ctx, statePath, settings: { ...settings } });
        }
      },
      onUninstall: async () => {
        await syncMcpRegistration({
          uninstall: true,
          mcpConfigPath: effectiveMcpConfigPath,
          callLsRpcFn: options.callLsRpcFn,
          ...(hasExplicitEnv || hasCustomAppDataEnv ? { env } : {}),
        });
      },
    });
    if (setupRes.uninstalled) return setupRes;
    if (!finalSettings) syncMcpFlagsToStateFile();
    const linkedRoot = setupRes.linkedTo || repoRoot;
    const pluginMcpEntry = join(effectivePluginsDir, PLUGIN_ID, 'mcp.mjs');
    const legacyMcpEntry = join(effectiveSidecarsDir, SIDECAR_ID, 'mcp.mjs');
    const resolvedMcpEntry = options.mcpEntryPath
      || (existsSync(pluginMcpEntry)
        ? pluginMcpEntry
        : existsSync(legacyMcpEntry)
          ? legacyMcpEntry
          : join(linkedRoot, 'mcp.mjs'));
    const shouldPersistEnvDataDir =
      (hasExplicitEnv || !options.mcpConfigPath)
      && (hasCustomAppDataEnv || Boolean(env.ANTIGRAVITY_NOTES_DATA_DIR));
    const mcpRes = await syncMcpRegistration({
      mcpRead: finalSettings.mcpRead,
      mcpWrite: finalSettings.mcpWrite,
      mcpEntryPath: resolvedMcpEntry,
      globalPluginsDir: effectivePluginsDir,
      globalSidecarsDir: effectiveSidecarsDir,
      mcpConfigPath: effectiveMcpConfigPath,
      callLsRpcFn: options.callLsRpcFn,
      ...(hasExplicitEnv || shouldPersistEnvDataDir ? { env } : {}),
      ...(shouldPersistEnvDataDir ? { dataDir } : {}),
    });
    return {
      ...setupRes,
      mcp: mcpRes,
      settings: { mcpRead: finalSettings.mcpRead, mcpWrite: finalSettings.mcpWrite },
    };
  }

  const pluginDirPath = join(effectivePluginsDir, PLUGIN_ID);
  const legacyStandalonePath = join(effectiveSidecarsDir, SIDECAR_ID);
  const isSandboxed =
    !samePath(effectivePluginsDir, GLOBAL_PLUGINS_DIR) ||
    !samePath(effectiveSidecarsDir, GLOBAL_SIDECARS_DIR) ||
    !samePath(effectiveConfigJsonPath, CONFIG_JSON_PATH);
  const hasExplicitRpc = typeof options.rpcFn === 'function';
  const defaultLsCfg = !hasExplicitRpc && !isSandboxed
    ? getLsConfig({ sidecarId: PLUGIN_SIDECAR_ID, env })
    : { lsAddress: '', csrfToken: '' };
  const canTryRpc = hasExplicitRpc || Boolean(defaultLsCfg.lsAddress && defaultLsCfg.csrfToken);

  const invokeRpc = async (method, body, targetSidecarId = PLUGIN_SIDECAR_ID) => {
    if (hasExplicitRpc) {
      return options.rpcFn(method, body, { sidecarId: targetSidecarId });
    }
    return callLsRpc(method, body, { sidecarId: targetSidecarId, env });
  };

  log(`[${SIDECAR_ID}] Repository root: ${resolvedRepoRoot}`);

  if (flags.uninstall) {
    const pluginKind = inspectPathKind(pluginDirPath);
    const pluginIsInPlace = pluginKind === 'dir' && samePath(pluginDirPath, resolvedRepoRoot);
    const pluginIsManaged = pluginKind === 'dir' && isNotesManagedPluginDir(pluginDirPath);
    const pluginPreserved =
      pluginIsInPlace ||
      (((pluginKind === 'dir' && !pluginIsManaged) || pluginKind === 'file') && !force);

    const legacyKind = inspectPathKind(legacyStandalonePath);
    const legacyIsInPlace = legacyKind === 'dir' && samePath(legacyStandalonePath, resolvedRepoRoot);
    const legacyPreserved =
      legacyIsInPlace || ((legacyKind === 'dir' || legacyKind === 'file') && !force);

    if (pluginPreserved) {
      if (pluginIsInPlace) {
        log(`[${SIDECAR_ID}] Preserving in-place repository directory at ${pluginDirPath}.`);
      } else {
        warn(
          `[${SIDECAR_ID}] Not removing ${pluginDirPath}: it is an unmanaged ${pluginKind === 'dir' ? 'directory' : 'file'}, not a managed Notes plugin bridge (re-run with --force to delete it).`
        );
      }
    } else {
      if (canTryRpc) {
        await invokeRpc(
          'JetboxWriteState',
          { userConfig: { plugins: { [PLUGIN_ID]: { enabled: false } } } },
          PLUGIN_SIDECAR_ID
        ).catch(() => {});
        await invokeRpc(
          'ManageSidecar',
          { action: 'SIDECAR_ACTION_DISABLE', sidecarId: PLUGIN_SIDECAR_ID },
          PLUGIN_SIDECAR_ID
        ).catch(() => {});
      }
      if (!isSandboxed || killProcessFn !== killSidecarProcessByPortOrPid) {
        try {
          killProcessFn(PLUGIN_SIDECAR_ID, { execFn, env });
        } catch {}
      }
      updateAgyPluginConfig(PLUGIN_ID, null, effectiveConfigJsonPath);
      if (pluginKind !== 'missing') {
        safeRemoveLinkOrDir(pluginDirPath, warn);
      }
    }

    if (legacyPreserved) {
      if (legacyIsInPlace) {
        log(`[${SIDECAR_ID}] Preserving in-place repository directory at ${legacyStandalonePath}.`);
      } else {
        warn(
          `[${SIDECAR_ID}] Not removing legacy ${legacyKind === 'dir' ? 'directory' : 'file'} ${legacyStandalonePath}: it is not a link. Move or delete it manually (or re-run with --force).`
        );
      }
    } else {
      if (legacyKind !== 'missing' && canTryRpc) {
        await invokeRpc(
          'ManageSidecar',
          { action: 'SIDECAR_ACTION_DISABLE', sidecarId: SIDECAR_ID },
          SIDECAR_ID
        ).catch(() => {});
      }
      const removedLegacy = removeLegacyLinkIfSafe(legacyStandalonePath, {
        resolvedRepoRoot,
        force,
        log,
        warn,
      });
      if (legacyKind === 'missing' || removedLegacy) {
        removeAgySidecarEntry(SIDECAR_ID, effectiveConfigJsonPath);
      }
    }

    if (!pluginPreserved && !legacyPreserved) {
      pruneManagedPackages(effectivePackagesDir, resolvedRepoRoot, warn);
    }
    const shouldUninstallMcp = (() => {
      if (!pluginPreserved && !legacyPreserved) return true;
      if (pluginPreserved) return false;
      if (!effectiveMcpConfigPath || !existsSync(effectiveMcpConfigPath)) return false;
      const mcpCfg = readJsonSafe(effectiveMcpConfigPath, null);
      const registeredArg = mcpCfg?.mcpServers?.['antigravity-notes']?.args?.[0];
      return Boolean(registeredArg && samePath(registeredArg, join(pluginDirPath, 'mcp.mjs')));
    })();
    if (shouldUninstallMcp) {
      await syncMcpRegistration({
        uninstall: true,
        mcpConfigPath: effectiveMcpConfigPath,
        callLsRpcFn: options.callLsRpcFn,
        ...(hasExplicitEnv || hasCustomAppDataEnv ? { env } : {}),
      });
    }

    log(`[${SIDECAR_ID}] Uninstalled cleanly.`);
    return {
      uninstalled: true,
      pluginId: PLUGIN_ID,
      sidecarId: PLUGIN_SIDECAR_ID,
      pluginPreserved,
      legacyPreserved,
    };
  }

  const requiredFiles = options.requiredFiles || [...REQUIRED_SETUP_FILES];
  for (const rel of requiredFiles) {
    const full = isAbsolute(rel) ? rel : join(resolvedRepoRoot, rel);
    if (!existsSync(full)) {
      throw new Error(`Missing required file: ${full}`);
    }
  }

  const willCopy = useCopy || /[\\/]_npx[\\/]|[\\/]node_modules[\\/]/i.test(resolvedRepoRoot);
  assertPluginBridgeSafe(pluginDirPath, resolvedRepoRoot, force, { willCopy });
  if (existsSync(effectiveConfigJsonPath) && !readConfigStrict(effectiveConfigJsonPath)) {
    throw new Error(
      `Failed to update Antigravity plugin config at ${effectiveConfigJsonPath} (file may contain malformed JSON)`
    );
  }
  syncLocalSidecarKit(resolvedRepoRoot, env, log);
  const settings = syncMcpFlagsToStateFile();
  if (typeof options.onBeforeSetup === 'function') {
    await options.onBeforeSetup({
      sidecarId: PLUGIN_SIDECAR_ID,
      repoRoot: resolvedRepoRoot,
      statePath,
      settings: { ...settings },
    });
  }

  const pkgVersion =
    String(options.version || '').trim() ||
    readJsonSafe(join(resolvedRepoRoot, 'package.json'), {})?.version ||
    '';
  const targetSourceDir = resolvePermanentLinkSource(resolvedRepoRoot, {
    sidecarId: SIDECAR_ID,
    version: pkgVersion,
    packagesDir: effectivePackagesDir,
    copy: useCopy,
  });
  const installMode = !samePath(targetSourceDir, resolvedRepoRoot) ? 'copy' : 'link';
  if (installMode === 'link' && !isSandboxed) {
    configureRepoGitHooks(resolvedRepoRoot, { execFn });
  }

  const bridge = installNotesPluginBridge(targetSourceDir, pluginDirPath, {
    mode: installMode,
    version: pkgVersion,
    force,
    warn,
  });
  syncNotesToolbarPin(
    join(pluginDirPath, 'sidecars', SIDECAR_ID, 'sidecar.json'),
    persistedPinToToolbar
  );
  log(`[${SIDECAR_ID}] Installed plugin bridge ${pluginDirPath} -> ${targetSourceDir}`);

  try {
    const updated = updateAgyPluginConfig(PLUGIN_ID, true, effectiveConfigJsonPath, { createIfMissing: true });
    if (!updated) {
      throw new Error(
        `Failed to update Antigravity plugin config at ${effectiveConfigJsonPath} (file may contain malformed JSON)`
      );
    }
    bridge.commit?.();
  } catch (err) {
    bridge.rollback();
    throw err;
  }

  let rpcRes = {
    notified: false,
    reason: `installed & enabled in config.json — restart Antigravity or enable ${PLUGIN_ID} in Plugins`,
  };
  if (canTryRpc) {
    await invokeRpc(
      'JetboxWriteState',
      { userConfig: { plugins: { [PLUGIN_ID]: { enabled: true } } } },
      PLUGIN_SIDECAR_ID
    ).catch(() => {});
    try {
      const body = await invokeRpc(
        'ManageSidecar',
        { action: 'SIDECAR_ACTION_RESTART', sidecarId: PLUGIN_SIDECAR_ID },
        PLUGIN_SIDECAR_ID
      );
      rpcRes = { notified: true, body: body ?? {} };
    } catch (err) {
      rpcRes = { notified: false, reason: err?.message || String(err) };
    }
  }
  if (!rpcRes.notified && (!isSandboxed || killProcessFn !== killSidecarProcessByPortOrPid)) {
    const killed = killProcessFn(PLUGIN_SIDECAR_ID, { execFn, env });
    if (killed?.restarted) {
      rpcRes = { notified: true, viaProcessRestart: killed.method };
    }
  }

  const legacyKind = inspectPathKind(legacyStandalonePath);
  const standaloneExists = legacyKind !== 'missing';
  const standalonePreserved =
    standaloneExists &&
    ((legacyKind === 'dir' && (samePath(legacyStandalonePath, resolvedRepoRoot) || !force)) ||
      (legacyKind === 'file' && !force));
  if (standaloneExists && !standalonePreserved && canTryRpc) {
    await invokeRpc(
      'ManageSidecar',
      { action: 'SIDECAR_ACTION_DISABLE', sidecarId: SIDECAR_ID },
      SIDECAR_ID
    ).catch(() => {});
  }
  const migratedStandalone = removeLegacyLinkIfSafe(legacyStandalonePath, {
    resolvedRepoRoot,
    force,
    log,
    warn,
  });
  if (!standaloneExists || migratedStandalone) {
    removeAgySidecarEntry(SIDECAR_ID, effectiveConfigJsonPath);
  }

  const pluginMcpEntry = join(pluginDirPath, 'mcp.mjs');
  const resolvedMcpEntry = options.mcpEntryPath
    || (existsSync(pluginMcpEntry) ? pluginMcpEntry : join(targetSourceDir, 'mcp.mjs'));
  const shouldPersistEnvDataDir =
    (hasExplicitEnv || !options.mcpConfigPath)
    && (hasCustomAppDataEnv || Boolean(env.ANTIGRAVITY_NOTES_DATA_DIR));
  const mcpRes = await syncMcpRegistration({
    mcpRead: finalSettings.mcpRead,
    mcpWrite: finalSettings.mcpWrite,
    mcpEntryPath: resolvedMcpEntry,
    globalPluginsDir: effectivePluginsDir,
    globalSidecarsDir: effectiveSidecarsDir,
    mcpConfigPath: effectiveMcpConfigPath,
    callLsRpcFn: options.callLsRpcFn,
    ...(hasExplicitEnv || shouldPersistEnvDataDir ? { env } : {}),
    ...(shouldPersistEnvDataDir ? { dataDir } : {}),
  });

  log(
    rpcRes.notified
      ? `[${SIDECAR_ID}] Enabled and restarted (${rpcRes.viaProcessRestart || 'Language Server RPC'}).`
      : `[${SIDECAR_ID}] Setup complete (${rpcRes.reason || 'ready'}).`
  );

  return {
    uninstalled: false,
    pluginId: PLUGIN_ID,
    sidecarId: PLUGIN_SIDECAR_ID,
    linkedTo: targetSourceDir,
    installMode,
    migratedStandalone,
    rpcRes,
    mcp: mcpRes,
    settings: { mcpRead: finalSettings.mcpRead, mcpWrite: finalSettings.mcpWrite },
  };
}

const isMain = (() => {
  try {
    return !process.execArgv.includes('--test') && realpathSync(resolve(process.argv[1] || '')) === MODULE_PATH;
  } catch {
    return false;
  }
})();

if (isMain) {
  runNotesSetup().catch((err) => {
    console.error(`[${SIDECAR_ID}] Setup failed: ${err?.message || err}`);
    process.exit(1);
  });
}
