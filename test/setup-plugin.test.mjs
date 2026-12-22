import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  PLUGIN_ID,
  PLUGIN_MANAGED_RECEIPT,
  PLUGIN_SIDECAR_ID,
  SIDECAR_ID,
  getActiveNotesSidecarId,
  resolveNotesDataDir,
} from '../lib/constants.mjs';
import { syncMcpRegistration } from '../lib/mcp-config.mjs';
import { validateDualSidecarParity, validateRepoManifests } from '../scripts/validate-manifest.mjs';
import { createNotesServer } from '../server.mjs';
import { syncNotesToolbarPin } from '../lib/toolbar-pin.mjs';
import {
  installNotesPluginBridge,
  isNotesManagedPluginDir,
  readNotesManagedReceipt,
  runNotesSetup,
} from '../setup.mjs';

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

function mkSandbox() {
  const root = mkdtempSync(join(tmpdir(), 'notes-plugin-setup-'));
  return {
    root,
    dataDir: join(root, 'data'),
    globalPluginsDir: join(root, 'plugins'),
    globalSidecarsDir: join(root, 'sidecars'),
    configJsonPath: join(root, 'config.json'),
    mcpConfigPath: join(root, 'mcp_config.json'),
    packagesDir: join(root, 'packages'),
  };
}

describe('Antigravity Notes logo & plugin bridge packaging', () => {
  it('normalizes plugin-scoped and Hangar-inherited data dirs back to canonical sidecar_data/notes/data', () => {
    assert.equal(
      resolveNotesDataDir(
        { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/u/.gemini/antigravity/sidecar_data/notes--notes/data' },
        { platform: 'linux' }
      ),
      '/var/u/.gemini/antigravity/sidecar_data/notes/data'
    );
    assert.equal(
      resolveNotesDataDir(
        { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/u/.gemini/antigravity/sidecar_data/notes/notes/data' },
        { platform: 'linux' }
      ),
      '/var/u/.gemini/antigravity/sidecar_data/notes/data'
    );
    assert.equal(
      resolveNotesDataDir(
        { ANTIGRAVITY_EXECUTABLE_DATA_DIR: 'C:\\Users\\dev\\.gemini\\antigravity\\sidecar_data\\notes--notes\\data' },
        { platform: 'win32' }
      ),
      'C:\\Users\\dev\\.gemini\\antigravity\\sidecar_data\\notes\\data'
    );
    assert.equal(
      resolveNotesDataDir(
        { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/u/.gemini/antigravity/sidecar_data/hangar--hangar/data' },
        { platform: 'linux' }
      ),
      '/var/u/.gemini/antigravity/sidecar_data/notes/data'
    );
    assert.equal(
      resolveNotesDataDir(
        { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/u/.gemini/antigravity/sidecar_data/notes/notes' },
        { platform: 'linux' }
      ),
      '/var/u/.gemini/antigravity/sidecar_data/notes/data'
    );
    assert.equal(
      resolveNotesDataDir(
        { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/u/.gemini/antigravity/sidecar_data/hangar/hangar' },
        { platform: 'linux' }
      ),
      '/var/u/.gemini/antigravity/sidecar_data/notes/data'
    );
    assert.equal(getActiveNotesSidecarId({ ANTIGRAVITY_SIDECAR_ID: PLUGIN_SIDECAR_ID }), PLUGIN_SIDECAR_ID);
    assert.equal(getActiveNotesSidecarId({ ANTIGRAVITY_SIDECAR_ID: 'hangar/hangar' }), SIDECAR_ID);
    assert.equal(getActiveNotesSidecarId({ ANTIGRAVITY_SIDECAR_ID: 'a..b/notes' }), SIDECAR_ID);
    assert.equal(getActiveNotesSidecarId({ ANTIGRAVITY_SIDECAR_ID: '../notes' }), SIDECAR_ID);
    assert.equal(getActiveNotesSidecarId({}), SIDECAR_ID);
  });

  it('serves /logo.svg with private Cache-Control header, links favicon, and keeps canonical MCP sidecarId under plugin env', async () => {
    const { app, stateSync } = createNotesServer({
      dataDir: '',
      port: 0,
      uiToken: 'logo-test-token',
      env: { ...process.env, ANTIGRAVITY_SIDECAR_ID: PLUGIN_SIDECAR_ID },
      callLsRpcFn: null,
    });
    try {
      assert.equal(stateSync.sidecarId, SIDECAR_ID);
      const httpSrv = await app.run();
      const base = `http://127.0.0.1:${httpSrv.address().port}`;
      const res = await fetch(`${base}/logo.svg?token=logo-test-token`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') || '', /image\/svg\+xml/i);
      assert.equal(res.headers.get('cache-control'), 'private, max-age=300');
      const body = await res.text();
      assert.match(body, /<svg[^>]*viewBox="0 0 96 96"/);

      const html = readFileSync(join(REPO_ROOT, 'ui', 'index.html'), 'utf8');
      assert.match(html, /<link\s+rel="icon"\s+type="image\/svg\+xml"\s+href="\/logo\.svg"\s*\/?>/);
    } finally {
      stateSync.stop();
      await app.close();
    }
  });

  it('installs real-directory plugin bridge, migrates legacy standalone junction, and wires plugins/notes/mcp.mjs', async () => {
    const sb = mkSandbox();
    try {
      mkdirSync(sb.globalSidecarsDir, { recursive: true });
      const legacyTarget = join(sb.root, 'legacy-target');
      mkdirSync(legacyTarget, { recursive: true });
      const legacyLink = join(sb.globalSidecarsDir, SIDECAR_ID);
      symlinkSync(legacyTarget, legacyLink, process.platform === 'win32' ? 'junction' : 'dir');
      writeFileSync(
        sb.configJsonPath,
        JSON.stringify({ sidecars: { [SIDECAR_ID]: { enabled: true }, other: { enabled: true } } }),
        'utf8'
      );

      const rpcCalls = [];
      const res = await runNotesSetup(['--skip-tests', '--with-mcp'], {
        repoRoot: REPO_ROOT,
        dataDir: sb.dataDir,
        globalPluginsDir: sb.globalPluginsDir,
        globalSidecarsDir: sb.globalSidecarsDir,
        configJsonPath: sb.configJsonPath,
        mcpConfigPath: sb.mcpConfigPath,
        packagesDir: sb.packagesDir,
        rpcFn: async (method, body, opts) => {
          rpcCalls.push({ method, body, sidecarId: opts?.sidecarId });
          return { ok: true };
        },
        log: () => {},
        warn: () => {},
      });

      const pluginDir = join(sb.globalPluginsDir, PLUGIN_ID);
      assert.equal(res.uninstalled, false);
      assert.equal(res.migratedStandalone, true);
      assert.equal(lstatSync(pluginDir).isSymbolicLink(), false);
      assert.equal(isNotesManagedPluginDir(pluginDir), true);
      assert.equal(readNotesManagedReceipt(pluginDir)?.managedBy, 'antigravity-notes');
      assert.equal(existsSync(join(pluginDir, 'assets', 'logo.svg')), true);
      assert.equal(existsSync(join(pluginDir, 'launch.mjs')), true);
      assert.equal(existsSync(join(pluginDir, 'mcp.mjs')), true);
      assert.equal(existsSync(legacyLink), false);

      const cfg = JSON.parse(readFileSync(sb.configJsonPath, 'utf8'));
      assert.equal(cfg.plugins?.[PLUGIN_ID]?.enabled, true);
      assert.equal(SIDECAR_ID in (cfg.sidecars || {}), false);
      assert.equal(cfg.sidecars?.other?.enabled, true);

      const mcpCfg = JSON.parse(readFileSync(sb.mcpConfigPath, 'utf8'));
      assert.equal(mcpCfg.mcpServers['antigravity-notes'].args[0], join(pluginDir, 'mcp.mjs'));
      assert.equal(mcpCfg.mcpServers['antigravity-notes'].disabled, false);

      assert.equal(
        rpcCalls.some((c) => c.method === 'ManageSidecar' && c.body?.sidecarId === PLUGIN_SIDECAR_ID),
        true
      );
      assert.equal(
        rpcCalls.some((c) => c.method === 'ManageSidecar' && c.body?.action === 'SIDECAR_ACTION_DISABLE' && c.body?.sidecarId === SIDECAR_ID),
        true
      );
    } finally {
      rmSync(sb.root, { recursive: true, force: true });
    }
  });

  it('rolls back plugin bridge and preserves legacy standalone link when config.json is malformed', async () => {
    const sb = mkSandbox();
    try {
      mkdirSync(sb.globalSidecarsDir, { recursive: true });
      const legacyTarget = join(sb.root, 'legacy-target');
      mkdirSync(legacyTarget, { recursive: true });
      const legacyLink = join(sb.globalSidecarsDir, SIDECAR_ID);
      symlinkSync(legacyTarget, legacyLink, process.platform === 'win32' ? 'junction' : 'dir');
      writeFileSync(sb.configJsonPath, '{ broken json', 'utf8');

      await assert.rejects(
        runNotesSetup(['--skip-tests'], {
          repoRoot: REPO_ROOT,
          dataDir: sb.dataDir,
          globalPluginsDir: sb.globalPluginsDir,
          globalSidecarsDir: sb.globalSidecarsDir,
          configJsonPath: sb.configJsonPath,
          mcpConfigPath: sb.mcpConfigPath,
          packagesDir: sb.packagesDir,
          log: () => {},
          warn: () => {},
        }),
        /malformed JSON|Failed to update/i
      );

      assert.equal(existsSync(join(sb.globalPluginsDir, PLUGIN_ID)), false);
      assert.equal(lstatSync(legacyLink).isSymbolicLink(), true);
    } finally {
      rmSync(sb.root, { recursive: true, force: true });
    }
  });

  it('executes launch.mjs and mcp.mjs bridges and exits 1 when target exports are missing', () => {
    const sb = mkSandbox();
    try {
      const okTarget = join(sb.root, 'ok-target');
      mkdirSync(join(okTarget, 'assets'), { recursive: true });
      mkdirSync(join(okTarget, 'sidecars', 'notes'), { recursive: true });
      writeFileSync(join(okTarget, 'plugin.json'), '{"name":"notes","version":"1.0.0"}');
      writeFileSync(join(okTarget, 'assets', 'logo.svg'), '<svg/>');
      writeFileSync(join(okTarget, 'sidecars', 'notes', 'sidecar.json'), '{"command":"node"}');
      writeFileSync(join(okTarget, 'launch.mjs'), 'export async function runNotesLauncherMain() { console.log("LAUNCH_BRIDGE_OK"); }\n');
      writeFileSync(join(okTarget, 'mcp.mjs'), 'export function startNotesMcpStdio() { console.log("MCP_BRIDGE_OK"); }\n');

      const bridgeDir = join(sb.root, 'ok-bridge');
      installNotesPluginBridge(okTarget, bridgeDir, { mode: 'link', version: '1.0.0' });
      assert.equal(existsSync(join(bridgeDir, PLUGIN_MANAGED_RECEIPT)), true);

      const runLaunch = spawnSync(process.execPath, ['../../launch.mjs'], {
        cwd: join(bridgeDir, 'sidecars', 'notes'),
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(runLaunch.status, 0, runLaunch.stderr);
      assert.match(runLaunch.stdout, /LAUNCH_BRIDGE_OK/);

      const runMcp = spawnSync(process.execPath, ['mcp.mjs'], {
        cwd: bridgeDir,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(runMcp.status, 0, runMcp.stderr);
      assert.match(runMcp.stdout, /MCP_BRIDGE_OK/);

      // Missing exports fail fast with exit 1 instead of silent exit 0
      writeFileSync(join(okTarget, 'launch.mjs'), 'export const legacy = true;\n');
      writeFileSync(join(okTarget, 'mcp.mjs'), 'export const legacy = true;\n');
      const badLaunch = spawnSync(process.execPath, ['../../launch.mjs'], {
        cwd: join(bridgeDir, 'sidecars', 'notes'),
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(badLaunch.status, 1);
      assert.match(badLaunch.stderr, /runNotesLauncherMain/);

      const badMcp = spawnSync(process.execPath, ['mcp.mjs'], {
        cwd: bridgeDir,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(badMcp.status, 1);
      assert.match(badMcp.stderr, /startNotesMcpStdio/);
    } finally {
      rmSync(sb.root, { recursive: true, force: true });
    }
  });

  it('refuses unmanaged dirs/files without --force, preserves them on --uninstall, and prunes --copy snapshots', async () => {
    const sb = mkSandbox();
    try {
      const unmanagedPlugin = join(sb.globalPluginsDir, PLUGIN_ID);
      mkdirSync(unmanagedPlugin, { recursive: true });
      writeFileSync(join(unmanagedPlugin, 'user.txt'), 'keep');
      writeFileSync(
        sb.configJsonPath,
        JSON.stringify({ plugins: { [PLUGIN_ID]: { enabled: true } } }),
        'utf8'
      );

      await assert.rejects(
        runNotesSetup(['--skip-tests'], {
          repoRoot: REPO_ROOT,
          dataDir: sb.dataDir,
          globalPluginsDir: sb.globalPluginsDir,
          globalSidecarsDir: sb.globalSidecarsDir,
          configJsonPath: sb.configJsonPath,
          mcpConfigPath: sb.mcpConfigPath,
          packagesDir: sb.packagesDir,
          log: () => {},
          warn: () => {},
        }),
        (err) => err?.code === 'EINPLACECHECKOUT'
      );

      const rpcCalls = [];
      const uRes = await runNotesSetup(['--uninstall'], {
        repoRoot: REPO_ROOT,
        dataDir: sb.dataDir,
        globalPluginsDir: sb.globalPluginsDir,
        globalSidecarsDir: sb.globalSidecarsDir,
        configJsonPath: sb.configJsonPath,
        mcpConfigPath: sb.mcpConfigPath,
        packagesDir: sb.packagesDir,
        rpcFn: async (method, body) => {
          rpcCalls.push({ method, body });
          return { ok: true };
        },
        log: () => {},
        warn: () => {},
      });
      assert.equal(uRes.pluginPreserved, true);
      assert.equal(existsSync(join(unmanagedPlugin, 'user.txt')), true);
      assert.equal(rpcCalls.length, 0);
      assert.equal(JSON.parse(readFileSync(sb.configJsonPath, 'utf8')).plugins?.[PLUGIN_ID]?.enabled, true);

      // Forced replacement restores the original unmanaged directory on rollback
      const forcedBridge = installNotesPluginBridge(REPO_ROOT, unmanagedPlugin, {
        mode: 'link',
        version: '1.1.1',
        force: true,
      });
      assert.equal(isNotesManagedPluginDir(unmanagedPlugin), true);
      forcedBridge.rollback();
      assert.equal(existsSync(join(unmanagedPlugin, 'user.txt')), true, 'rollback must restore prior unmanaged dir');
      assert.equal(isNotesManagedPluginDir(unmanagedPlugin), false);

      // Uninstall removes dangling plugin MCP entry even when legacy sidecars/notes is preserved
      await runNotesSetup(['--skip-tests', '--with-mcp', '--force'], {
        repoRoot: REPO_ROOT,
        dataDir: sb.dataDir,
        globalPluginsDir: sb.globalPluginsDir,
        globalSidecarsDir: sb.globalSidecarsDir,
        configJsonPath: sb.configJsonPath,
        mcpConfigPath: sb.mcpConfigPath,
        packagesDir: sb.packagesDir,
        log: () => {},
        warn: () => {},
      });
      const unmanagedLegacy = join(sb.globalSidecarsDir, SIDECAR_ID);
      mkdirSync(unmanagedLegacy, { recursive: true });
      writeFileSync(join(unmanagedLegacy, 'keep.txt'), 'keep');
      const mixedUninstall = await runNotesSetup(['--uninstall'], {
        repoRoot: REPO_ROOT,
        dataDir: sb.dataDir,
        globalPluginsDir: sb.globalPluginsDir,
        globalSidecarsDir: sb.globalSidecarsDir,
        configJsonPath: sb.configJsonPath,
        mcpConfigPath: sb.mcpConfigPath,
        packagesDir: sb.packagesDir,
        log: () => {},
        warn: () => {},
      });
      assert.equal(mixedUninstall.pluginPreserved, false);
      assert.equal(mixedUninstall.legacyPreserved, true);
      assert.equal(existsSync(join(unmanagedLegacy, 'keep.txt')), true);
      const mcpAfterMixed = JSON.parse(readFileSync(sb.mcpConfigPath, 'utf8'));
      assert.equal('antigravity-notes' in (mcpAfterMixed.mcpServers || {}), false);

      // --copy snapshot install + --uninstall pruning (after removing unmanaged legacy fixture)
      rmSync(unmanagedLegacy, { recursive: true, force: true });
      const copyRes = await runNotesSetup(['--copy', '--skip-tests'], {
        repoRoot: REPO_ROOT,
        dataDir: sb.dataDir,
        globalPluginsDir: sb.globalPluginsDir,
        globalSidecarsDir: sb.globalSidecarsDir,
        configJsonPath: sb.configJsonPath,
        mcpConfigPath: sb.mcpConfigPath,
        packagesDir: sb.packagesDir,
        log: () => {},
        warn: () => {},
      });
      assert.equal(copyRes.installMode, 'copy');
      assert.equal(existsSync(copyRes.linkedTo), true);
      await runNotesSetup(['--uninstall'], {
        repoRoot: REPO_ROOT,
        dataDir: sb.dataDir,
        globalPluginsDir: sb.globalPluginsDir,
        globalSidecarsDir: sb.globalSidecarsDir,
        configJsonPath: sb.configJsonPath,
        mcpConfigPath: sb.mcpConfigPath,
        packagesDir: sb.packagesDir,
        log: () => {},
        warn: () => {},
      });
      assert.equal(existsSync(copyRes.linkedTo), false);
    } finally {
      rmSync(sb.root, { recursive: true, force: true });
    }
  });

  it('pre-commit hook blocks dirty sidecars/notes/sidecar.json and UTF-8 BOM plugin.json', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'notes-hook-test-'));
    const git = (args) =>
      execFileSync('git', args, { cwd: tmp, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      mkdirSync(join(tmp, '.githooks'), { recursive: true });
      mkdirSync(join(tmp, 'sidecars', 'notes'), { recursive: true });
      writeFileSync(join(tmp, '.githooks', 'pre-commit'), readFileSync(join(REPO_ROOT, '.githooks', 'pre-commit')));
      chmodSync(join(tmp, '.githooks', 'pre-commit'), 0o755);
      writeFileSync(join(tmp, 'plugin.json'), readFileSync(join(REPO_ROOT, 'plugin.json')));
      writeFileSync(join(tmp, 'sidecar.json'), readFileSync(join(REPO_ROOT, 'sidecar.json')));
      writeFileSync(join(tmp, 'sidecars', 'notes', 'sidecar.json'), readFileSync(join(REPO_ROOT, 'sidecars', 'notes', 'sidecar.json')));

      git(['init']);
      git(['config', 'commit.gpgsign', 'false']);
      git(['config', 'user.name', 'Test User']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'core.hooksPath', '.githooks']);
      git(['add', '.']);
      git(['commit', '-m', 'clean baseline']);

      // BOM in plugin.json must be blocked
      writeFileSync(join(tmp, 'plugin.json'), `\uFEFF${readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf8')}`, 'utf8');
      git(['add', 'plugin.json']);
      const bomAttempt = spawnSync('git', ['commit', '-m', 'bad bom'], { cwd: tmp, encoding: 'utf8' });
      assert.notEqual(bomAttempt.status, 0);
      git(['checkout', '--', 'plugin.json']);
      git(['add', 'plugin.json']);

      // Dirty workspace_uris in sidecars/notes/sidecar.json must be blocked
      const dirty = JSON.parse(readFileSync(join(REPO_ROOT, 'sidecars', 'notes', 'sidecar.json'), 'utf8'));
      dirty.agent_permissions.workspace_uris = ['file:///tmp/project'];
      writeFileSync(join(tmp, 'sidecars', 'notes', 'sidecar.json'), JSON.stringify(dirty, null, 2));
      git(['add', 'sidecars/notes/sidecar.json']);
      const dirtyAttempt = spawnSync('git', ['commit', '-m', 'bad sidecar'], { cwd: tmp, encoding: 'utf8' });
      assert.notEqual(dirtyAttempt.status, 0);

      // Validator rejects missing assets/ dir and sneaky args[0]
      const cleanRootSc = JSON.parse(readFileSync(join(REPO_ROOT, 'sidecar.json'), 'utf8'));
      const sneakyPluginSc = { ...JSON.parse(readFileSync(join(REPO_ROOT, 'sidecars', 'notes', 'sidecar.json'), 'utf8')), args: ['evil.mjs', '../../launch.mjs'] };
      assert.equal(validateDualSidecarParity(cleanRootSc, sneakyPluginSc).some((e) => /args\[0\]/.test(e)), true);
      const missingAssets = validateRepoManifests(tmp, {
        pluginRaw: readFileSync(join(REPO_ROOT, 'plugin.json'), 'utf8'),
        sidecarRaw: readFileSync(join(REPO_ROOT, 'sidecar.json'), 'utf8'),
        pluginSidecarRaw: readFileSync(join(REPO_ROOT, 'sidecars', 'notes', 'sidecar.json'), 'utf8'),
      });
      assert.equal(missingAssets.errors.some((e) => /logo file not found/i.test(e.message)), true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('mcp-config matches profile plugin bridge case-insensitively on Windows and rejects relative receipt targetDir', async () => {
    const sb = mkSandbox();
    try {
      const profileDir = join(sb.root, 'CaseProfile');
      const pluginMcp = join(profileDir, 'plugins', PLUGIN_ID, 'mcp.mjs');
      mkdirSync(dirname(pluginMcp), { recursive: true });
      writeFileSync(pluginMcp, '// bridge stub\n', 'utf8');
      const mcpCfgPath = join(sb.root, 'caseprofile', 'mcp_config.json');
      await syncMcpRegistration({
        mcpRead: true,
        mcpWrite: false,
        env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: profileDir },
        mcpConfigPath: mcpCfgPath,
        callLsRpcFn: null,
      });
      if (process.platform === 'win32') {
        const written = JSON.parse(readFileSync(mcpCfgPath, 'utf8'));
        assert.equal(written.mcpServers['antigravity-notes'].args[0], pluginMcp);
      }

      // Non-absolute targetDir in bridge receipt fails with exit 1
      const bridgeDir = join(sb.root, 'rel-bridge');
      installNotesPluginBridge(REPO_ROOT, bridgeDir, { mode: 'link', version: '1.1.1' });
      writeFileSync(
        join(bridgeDir, PLUGIN_MANAGED_RECEIPT),
        JSON.stringify({ managedBy: 'antigravity-notes', targetDir: 'relative/path' }),
        'utf8'
      );
      const badRun = spawnSync(process.execPath, ['mcp.mjs'], {
        cwd: bridgeDir,
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.equal(badRun.status, 1);
    } finally {
      rmSync(sb.root, { recursive: true, force: true });
    }
  });

  it('syncNotesToolbarPin reconciles show_in_toolbar and createNotesServer/setup preserve pinToToolbar', async () => {
    const sb = mkSandbox();
    try {
      const pluginManifest = join(sb.globalPluginsDir, PLUGIN_ID, 'sidecars', SIDECAR_ID, 'sidecar.json');
      mkdirSync(dirname(pluginManifest), { recursive: true });
      const baseManifest = JSON.parse(readFileSync(join(REPO_ROOT, 'sidecars', 'notes', 'sidecar.json'), 'utf8'));
      baseManifest.ui_config.views[0].showInToolbar = true;
      writeFileSync(pluginManifest, JSON.stringify(baseManifest, null, 2), 'utf8');

      // true normalizes camelCase -> snake_case; second call is a no-op
      assert.equal(syncNotesToolbarPin(pluginManifest, true), true);
      const afterTrue = readFileSync(pluginManifest, 'utf8');
      assert.equal(afterTrue.charCodeAt(0) === 0xfeff, false);
      const parsedTrue = JSON.parse(afterTrue);
      assert.equal(parsedTrue.ui_config.views[0].show_in_toolbar, true);
      assert.equal('showInToolbar' in parsedTrue.ui_config.views[0], false);
      assert.equal(syncNotesToolbarPin(pluginManifest, true), false);

      // false deletes both show_in_toolbar and showInToolbar; second call is a no-op
      assert.equal(syncNotesToolbarPin(pluginManifest, false), true);
      const parsedFalse = JSON.parse(readFileSync(pluginManifest, 'utf8'));
      assert.equal('show_in_toolbar' in parsedFalse.ui_config.views[0], false);
      assert.equal('showInToolbar' in parsedFalse.ui_config.views[0], false);
      assert.equal(syncNotesToolbarPin(pluginManifest, false), false);

      // Re-seed show_in_toolbar: true and verify /api/mutate toggles it off then back on in isolation
      syncNotesToolbarPin(pluginManifest, true);
      const srv = createNotesServer({
        dataDir: sb.dataDir,
        port: 0,
        uiToken: 'pin-tok',
        globalPluginsDir: sb.globalPluginsDir,
        globalSidecarsDir: sb.globalSidecarsDir,
        callLsRpcFn: null,
      });
      const httpSrv = await srv.app.run();
      try {
        const addr = httpSrv.address();
        const postMutate = async (pinToToolbar) => {
          const res = await fetch(`http://127.0.0.1:${addr.port}/api/mutate`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Sidecar-Token': 'pin-tok',
              Origin: `http://127.0.0.1:${addr.port}`,
            },
            body: JSON.stringify({ action: 'settings-update', payload: { pinToToolbar } }),
          });
          assert.equal(res.status, 200);
          return res.json();
        };
        const offRes = await postMutate(false);
        assert.equal(offRes.state.settings.pinToToolbar, false);
        await new Promise((r) => setTimeout(r, 120));
        assert.equal('show_in_toolbar' in JSON.parse(readFileSync(pluginManifest, 'utf8')).ui_config.views[0], false);

        const onRes = await postMutate(true);
        assert.equal(onRes.state.settings.pinToToolbar, true);
        await new Promise((r) => setTimeout(r, 120));
        assert.equal(JSON.parse(readFileSync(pluginManifest, 'utf8')).ui_config.views[0].show_in_toolbar, true);
      } finally {
        srv.stateSync.stop();
        httpSrv.closeIdleConnections?.();
        await new Promise((resolve) => httpSrv.close(resolve));
      }

      // Persisted pinToToolbar: false survives runNotesSetup bridge reinstall
      const statePath = join(sb.dataDir, 'state.json');
      const savedState = JSON.parse(readFileSync(statePath, 'utf8'));
      savedState.settings.pinToToolbar = false;
      writeFileSync(statePath, JSON.stringify(savedState, null, 2), 'utf8');
      await runNotesSetup(['--skip-tests', '--force'], {
        repoRoot: REPO_ROOT,
        dataDir: sb.dataDir,
        globalPluginsDir: sb.globalPluginsDir,
        globalSidecarsDir: sb.globalSidecarsDir,
        configJsonPath: sb.configJsonPath,
        mcpConfigPath: sb.mcpConfigPath,
        packagesDir: sb.packagesDir,
        callLsRpcFn: null,
        log: () => {},
        warn: () => {},
      });
      const reinstalled = JSON.parse(readFileSync(pluginManifest, 'utf8'));
      assert.equal('show_in_toolbar' in reinstalled.ui_config.views[0], false);
    } finally {
      rmSync(sb.root, { recursive: true, force: true });
    }
  });
});
