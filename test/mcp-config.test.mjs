import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { REPO_ROOT, SIDECAR_ID } from '../lib/constants.mjs';
import * as constantsMod from '../lib/constants.mjs';
import {
  DEFAULT_MCP_CONFIG_PATH,
  MCP_SERVER_NAME,
  syncMcpRegistration,
} from '../lib/mcp-config.mjs';
import * as mcpConfigMod from '../lib/mcp-config.mjs';
import { runNotesSetup } from '../setup.mjs';

describe('lib/mcp-config.mjs — syncMcpRegistration lifecycle', () => {
  it('registers disabled by default (0 context tokens), enables on read/write opt-in, preserves unrelated servers, strips BOM, and removes entry on uninstall', async () => {
    assert.equal(MCP_SERVER_NAME, 'antigravity-notes');
    assert.ok(DEFAULT_MCP_CONFIG_PATH.endsWith('mcp_config.json'));

    const tmpDir = mkdtempSync(join(tmpdir(), 'notes-mcp-cfg-'));
    const mcpConfigPath = join(tmpDir, 'mcp_config.json');
    const customEntryPath = join(REPO_ROOT, 'mcp.mjs');
    const rpcCalls = [];

    const mockLsRpc = async (method, body, opts) => {
      rpcCalls.push({ method, body, opts });
      return { ok: true };
    };

    try {
      // Seed an existing user mcp_config.json with UTF-8 BOM and unrelated servers
      const initialUserConfig = {
        $schema: 'https://antigravity.google/schemas/mcp_config.json',
        mcpServers: {
          github: {
            command: 'npx',
            args: ['-y', '@modelcontextprotocol/server-github'],
          },
          postgres: {
            serverUrl: 'http://127.0.0.1:8888/mcp',
          },
        },
      };
      writeFileSync(mcpConfigPath, `\uFEFF${JSON.stringify(initialUserConfig, null, 2)}\n`, 'utf8');

      // 1. Default registration (mcpRead: false, mcpWrite: false) -> disabled: true
      const regOff = await syncMcpRegistration({
        mcpRead: false,
        mcpWrite: false,
        mcpEntryPath: customEntryPath,
        mcpConfigPath,
        callLsRpcFn: mockLsRpc,
      });
      assert.deepEqual(regOff, { registered: true, enabled: false });
      assert.equal(rpcCalls.length, 1);
      assert.deepEqual(rpcCalls[0], {
        method: 'RefreshMcpServers',
        body: {},
        opts: { sidecarId: SIDECAR_ID },
      });

      const rawAfterOff = readFileSync(mcpConfigPath, 'utf8');
      assert.equal(rawAfterOff.charCodeAt(0) === 0xfeff, false, 'Must write UTF-8 without BOM');
      const parsedOff = JSON.parse(rawAfterOff);
      assert.equal(parsedOff.$schema, initialUserConfig.$schema);
      assert.deepEqual(parsedOff.mcpServers.github, initialUserConfig.mcpServers.github);
      assert.deepEqual(parsedOff.mcpServers.postgres, initialUserConfig.mcpServers.postgres);
      assert.deepEqual(parsedOff.mcpServers['antigravity-notes'], {
        command: process.execPath,
        args: [customEntryPath],
        disabled: true,
      });

      // 2. Enable via mcpRead: true, mcpWrite: false -> disabled: false
      const regRead = await syncMcpRegistration({
        mcpRead: true,
        mcpWrite: false,
        mcpEntryPath: customEntryPath,
        mcpConfigPath,
        callLsRpcFn: mockLsRpc,
      });
      assert.deepEqual(regRead, { registered: true, enabled: true });
      const parsedRead = JSON.parse(readFileSync(mcpConfigPath, 'utf8'));
      assert.deepEqual(parsedRead.mcpServers['antigravity-notes'], {
        command: process.execPath,
        args: [customEntryPath],
        disabled: false,
      });

      // 3. Enable via mcpRead: false, mcpWrite: true -> disabled: false
      const regWrite = await syncMcpRegistration({
        mcpRead: false,
        mcpWrite: true,
        mcpEntryPath: customEntryPath,
        mcpConfigPath,
        callLsRpcFn: mockLsRpc,
      });
      assert.deepEqual(regWrite, { registered: true, enabled: true });
      const parsedWrite = JSON.parse(readFileSync(mcpConfigPath, 'utf8'));
      assert.equal(parsedWrite.mcpServers['antigravity-notes'].disabled, false);

      // 4. Disable back to (false, false) -> remains registered with disabled: true
      const regDisabledAgain = await syncMcpRegistration({
        mcpRead: false,
        mcpWrite: false,
        mcpEntryPath: customEntryPath,
        mcpConfigPath,
        callLsRpcFn: mockLsRpc,
      });
      assert.deepEqual(regDisabledAgain, { registered: true, enabled: false });
      assert.equal(
        JSON.parse(readFileSync(mcpConfigPath, 'utf8')).mcpServers['antigravity-notes'].disabled,
        true
      );

      // 5. Uninstall -> deletes antigravity-notes entry while preserving github & postgres
      const regUninstall = await syncMcpRegistration({
        mcpRead: true,
        mcpWrite: true,
        uninstall: true,
        mcpEntryPath: customEntryPath,
        mcpConfigPath,
        callLsRpcFn: mockLsRpc,
      });
      assert.deepEqual(regUninstall, { registered: false, enabled: false });
      assert.equal(rpcCalls.length, 5);

      const parsedUninstalled = JSON.parse(readFileSync(mcpConfigPath, 'utf8'));
      assert.equal(Object.hasOwn(parsedUninstalled.mcpServers, 'antigravity-notes'), false);
      assert.deepEqual(parsedUninstalled.mcpServers.github, initialUserConfig.mcpServers.github);
      assert.deepEqual(parsedUninstalled.mcpServers.postgres, initialUserConfig.mcpServers.postgres);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('creates missing mcp_config.json, degrades gracefully when Language Server RPC fails, handles uninstall on missing file, and refuses to clobber corrupt JSON', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'notes-mcp-cfg-offline-'));
    const missingPath = join(tmpDir, 'nested', 'mcp_config.json');

    const offlineRpc = async () => {
      throw new Error('Missing ANTIGRAVITY_LS_ADDRESS or ANTIGRAVITY_CSRF_TOKEN');
    };

    try {
      // Uninstall when file does not exist yet succeeds cleanly without creating junk files
      const uninstMissing = await syncMcpRegistration({
        uninstall: true,
        mcpConfigPath: missingPath,
        callLsRpcFn: offlineRpc,
      });
      assert.deepEqual(uninstMissing, { registered: false, enabled: false });
      assert.equal(existsSync(join(tmpDir, 'nested')), false);

      // Register when file does not exist yet + offline LS RPC
      const created = await syncMcpRegistration({
        mcpRead: true,
        mcpWrite: true,
        mcpConfigPath: missingPath,
        callLsRpcFn: offlineRpc,
      });
      assert.deepEqual(created, { registered: true, enabled: true });
      const parsed = JSON.parse(readFileSync(missingPath, 'utf8'));
      assert.equal(parsed.mcpServers['antigravity-notes'].command, process.execPath);
      assert.equal(parsed.mcpServers['antigravity-notes'].args[0], join(REPO_ROOT, 'mcp.mjs'));
      assert.equal(parsed.mcpServers['antigravity-notes'].disabled, false);

      // Corrupt JSON on disk must throw rather than silently wiping user's other MCP servers
      writeFileSync(missingPath, '{ broken json', 'utf8');
      await assert.rejects(
        () => syncMcpRegistration({
          mcpRead: false,
          mcpWrite: false,
          mcpConfigPath: missingPath,
          callLsRpcFn: offlineRpc,
        }),
        /SyntaxError|JSON/i
      );
      assert.equal(readFileSync(missingPath, 'utf8'), '{ broken json');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('registers stable sidecars/notes/mcp.mjs link path instead of versioned packages/notes@x.y.z path so upgrades do not break MCP', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'notes-mcp-stable-link-'));
    try {
      const sidecarsDir = join(tmpDir, 'sidecars');
      const packagesDir = join(tmpDir, 'packages');
      const npxSimDir = join(tmpDir, '_npx', 'hash1', 'node_modules', 'antigravity-notes');
      mkdirSync(join(npxSimDir, 'ui'), { recursive: true });
      mkdirSync(join(npxSimDir, 'assets'), { recursive: true });
      mkdirSync(join(npxSimDir, 'sidecars', 'notes'), { recursive: true });
      for (const rel of [
        'plugin.json',
        'assets/logo.svg',
        'sidecar.json',
        'sidecars/notes/sidecar.json',
        'hub-manifest.json',
        'launch.mjs',
        'server.mjs',
        'mcp.mjs',
        'ui/markdown.js',
      ]) {
        writeFileSync(
          join(npxSimDir, rel),
          rel.endsWith('.json') ? '{"version":"1.0.0"}\n' : rel.endsWith('.svg') ? '<svg/>\n' : '// stub\n',
          'utf8'
        );
      }
      writeFileSync(
        join(npxSimDir, 'package.json'),
        JSON.stringify({ name: 'antigravity-notes', version: '1.0.0', dependencies: { 'antigravity-sidecar-kit': '^1.9.0' } }),
        'utf8'
      );

      const mcpConfigPath = join(tmpDir, 'mcp_config.json');
      await runNotesSetup(['--skip-tests', '--with-mcp'], {
        repoRoot: npxSimDir,
        dataDir: join(tmpDir, 'data'),
        globalSidecarsDir: sidecarsDir,
        configJsonPath: join(tmpDir, 'config.json'),
        packagesDir,
        mcpConfigPath,
        restartDelayMs: 0,
        rpcOptions: { lsAddress: '', csrfToken: '', sidecarDataRoot: join(tmpDir, 'sidecar_data') },
        callLsRpcFn: async () => ({ ok: true }),
      });

      const stableEntry = join(tmpDir, 'plugins', SIDECAR_ID, 'mcp.mjs');
      const mcpCfg = JSON.parse(readFileSync(mcpConfigPath, 'utf8'));
      assert.equal(
        mcpCfg.mcpServers['antigravity-notes'].args[0],
        stableEntry,
        'mcp_config.json must point to stable plugins/notes/mcp.mjs bridge rather than versioned packages/notes@1.0.0'
      );

      // syncMcpRegistration with globalSidecarsDir also resolves sibling plugins/notes/mcp.mjs
      const mcpConfigPath2 = join(tmpDir, 'mcp_config_2.json');
      await syncMcpRegistration({
        mcpRead: true,
        mcpWrite: false,
        globalSidecarsDir: sidecarsDir,
        mcpConfigPath: mcpConfigPath2,
        callLsRpcFn: null,
      });
      const mcpCfg2 = JSON.parse(readFileSync(mcpConfigPath2, 'utf8'));
      assert.equal(mcpCfg2.mcpServers['antigravity-notes'].args[0], stableEntry);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates strict platform absolute paths and fails closed on invalid explicit ANTIGRAVITY_SIDECAR_APP_DATA_DIR / ANTIGRAVITY_APP_DATA_DIR (AN-2.1)', () => {
    const {
      isStrictPlatformAbsolutePath,
      resolveNotesAppDataDir,
      resolveNotesDataDir,
    } = constantsMod;
    assert.equal(typeof isStrictPlatformAbsolutePath, 'function');
    assert.equal(typeof resolveNotesAppDataDir, 'function');

    // Valid & invalid POSIX paths
    assert.equal(isStrictPlatformAbsolutePath('/tmp/agy-profile', 'linux'), true);
    assert.equal(isStrictPlatformAbsolutePath('', 'linux'), false);
    assert.equal(isStrictPlatformAbsolutePath(' /tmp/agy-profile', 'linux'), false);
    assert.equal(isStrictPlatformAbsolutePath('/tmp/agy-profile ', 'linux'), false);
    assert.equal(isStrictPlatformAbsolutePath('relative/dir', 'linux'), false);
    assert.equal(isStrictPlatformAbsolutePath('/tmp/../etc/agy', 'linux'), false);
    assert.equal(isStrictPlatformAbsolutePath('/tmp/a;b', 'linux'), false);
    assert.equal(isStrictPlatformAbsolutePath('/tmp/a,b', 'linux'), false);
    assert.equal(isStrictPlatformAbsolutePath('/tmp/a\0b', 'linux'), false);
    assert.equal(isStrictPlatformAbsolutePath('C:\\Users\\dev', 'linux'), false);

    // Valid & invalid Win32 paths
    assert.equal(isStrictPlatformAbsolutePath('C:\\Users\\dev\\.gemini\\config', 'win32'), true);
    assert.equal(isStrictPlatformAbsolutePath('c:/Users/dev/.gemini/config', 'win32'), true);
    assert.equal(isStrictPlatformAbsolutePath('\\\\server\\share\\agy', 'win32'), true);
    assert.equal(isStrictPlatformAbsolutePath('\\drive-relative', 'win32'), false);
    assert.equal(isStrictPlatformAbsolutePath('/drive-relative', 'win32'), false);
    assert.equal(isStrictPlatformAbsolutePath('C:drive-relative', 'win32'), false);
    assert.equal(isStrictPlatformAbsolutePath('C:\\Users\\..\\Admin', 'win32'), false);
    assert.equal(isStrictPlatformAbsolutePath('C:\\Users\\dev:ads', 'win32'), false);
    assert.equal(isStrictPlatformAbsolutePath('\\\\server\\share\\dir:ads', 'win32'), false);
    assert.equal(isStrictPlatformAbsolutePath('\\\\.\\PhysicalDrive0', 'win32'), false);
    assert.equal(isStrictPlatformAbsolutePath('\\\\?\\C:\\Users\\dev', 'win32'), false);
    assert.equal(isStrictPlatformAbsolutePath(' C:\\Users\\dev', 'win32'), false);

    // Precedence & fail-closed guarantees on resolveNotesAppDataDir + resolveNotesDataDir
    assert.equal(
      resolveNotesAppDataDir(
        {
          ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '/opt/agy-238',
          ANTIGRAVITY_APP_DATA_DIR: '/opt/legacy-app-data',
          HOME: '/home/alice',
        },
        { platform: 'linux' }
      ),
      '/opt/agy-238'
    );
    assert.equal(
      resolveNotesAppDataDir(
        {
          ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '../invalid-escape',
          ANTIGRAVITY_APP_DATA_DIR: '/opt/legacy-app-data',
          HOME: '/home/alice',
        },
        { platform: 'linux' }
      ),
      '',
      'Invalid explicit ANTIGRAVITY_SIDECAR_APP_DATA_DIR must fail closed to empty string'
    );
    assert.equal(
      resolveNotesDataDir(
        {
          ANTIGRAVITY_SIDECAR_APP_DATA_DIR: ' /untrimmed/path ',
          HOME: '/home/alice',
        },
        { platform: 'linux' }
      ),
      '',
      'resolveNotesDataDir must also fail closed when ANTIGRAVITY_SIDECAR_APP_DATA_DIR is invalid'
    );
    assert.equal(
      resolveNotesAppDataDir(
        {
          ANTIGRAVITY_APP_DATA_DIR: '  /opt/trimmed-app-data  ',
          HOME: '/home/alice',
        },
        { platform: 'linux' }
      ),
      '/opt/trimmed-app-data'
    );
    assert.equal(
      resolveNotesAppDataDir(
        {
          ANTIGRAVITY_APP_DATA_DIR: 'relative/app-data',
          HOME: '/home/alice',
        },
        { platform: 'linux' }
      ),
      '',
      'Invalid explicit ANTIGRAVITY_APP_DATA_DIR must fail closed to empty string'
    );
    assert.equal(
      resolveNotesAppDataDir(
        {
          ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/lib/agy-custom/sidecar_data/notes/data',
          HOME: '/home/alice',
        },
        { platform: 'linux' }
      ),
      '/var/lib/agy-custom'
    );
    assert.equal(
      resolveNotesAppDataDir({ HOME: '/home/alice' }, { platform: 'linux' }),
      '/home/alice/.gemini/antigravity'
    );
    assert.equal(
      resolveNotesDataDir({ ANTIGRAVITY_EXECUTABLE_DATA_DIR: 'relative/exec' }, { platform: 'linux' }),
      ''
    );

    // All 4 valid ANTIGRAVITY_EXECUTABLE_DATA_DIR shapes including plugin-scoped sidecar_data paths
    assert.equal(
      resolveNotesDataDir(
        { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/lib/agy/sidecar_data/notes-plugin/notes/data' },
        { platform: 'linux' }
      ),
      '/var/lib/agy/sidecar_data/notes-plugin/notes/data',
      'basename === data must preserve plugin-scoped data path intact'
    );
    assert.equal(
      resolveNotesDataDir(
        { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/lib/agy/sidecar_data' },
        { platform: 'linux' }
      ),
      '/var/lib/agy/sidecar_data/notes/data',
      'basename === sidecar_data must append <SIDECAR_ID>/data'
    );
    assert.equal(
      resolveNotesDataDir(
        { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/lib/agy/sidecar_data/notes-plugin/notes' },
        { platform: 'linux' }
      ),
      '/var/lib/agy/sidecar_data/notes-plugin/notes/data',
      'plugin-scoped path under sidecar_data must append data without truncating <plugin>'
    );
    assert.equal(
      resolveNotesDataDir(
        { ANTIGRAVITY_EXECUTABLE_DATA_DIR: '/var/lib/agy-exec-root' },
        { platform: 'linux' }
      ),
      '/var/lib/agy-exec-root/sidecar_data/notes/data',
      'generic root without sidecar_data must append sidecar_data/<SIDECAR_ID>/data'
    );
  });

  it('resolves mcp_config.json + sidecars from ANTIGRAVITY_SIDECAR_APP_DATA_DIR and persists ANTIGRAVITY_NOTES_DATA_DIR in mcpServers entry to prevent MCP split-brain (AN-2.1, AN-2.2)', async () => {
    assert.equal(typeof mcpConfigMod.resolveDefaultMcpConfigPath, 'function');

    const tmpDir = mkdtempSync(join(tmpdir(), 'notes-mcp-238-profile-'));
    try {
      const profileDir = join(tmpDir, 'agy-profile');
      const expectedMcpPath = join(profileDir, 'mcp_config.json');
      const expectedDataDir = join(profileDir, 'sidecar_data', SIDECAR_ID, 'data');

      assert.equal(
        mcpConfigMod.resolveDefaultMcpConfigPath({ ANTIGRAVITY_SIDECAR_APP_DATA_DIR: profileDir }),
        expectedMcpPath
      );
      assert.equal(
        mcpConfigMod.resolveDefaultMcpConfigPath({ ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '../bad-rel' }),
        ''
      );

      // Fail-closed rejection when mcpConfigPath omitted and ANTIGRAVITY_SIDECAR_APP_DATA_DIR is invalid
      await assert.rejects(
        () =>
          syncMcpRegistration({
            mcpRead: true,
            env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '../bad-rel' },
            callLsRpcFn: null,
          }),
        /invalid|mcp_config/i
      );

      // Seed existing entry with custom env var to verify merge preservation
      mkdirSync(profileDir, { recursive: true });
      writeFileSync(
        expectedMcpPath,
        JSON.stringify({
          mcpServers: {
            [MCP_SERVER_NAME]: {
              command: process.execPath,
              args: ['old.mjs'],
              disabled: true,
              env: { CUSTOM_USER_FLAG: 'keep-me' },
            },
          },
        }),
        'utf8'
      );

      // Setup with omitted mcpConfigPath / globalSidecarsDir / configJsonPath / dataDir honors ANTIGRAVITY_SIDECAR_APP_DATA_DIR
      await runNotesSetup(['--skip-tests', '--with-mcp'], {
        repoRoot: REPO_ROOT,
        env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: profileDir },
        packagesDir: join(tmpDir, 'packages'),
        restartDelayMs: 0,
        rpcOptions: { lsAddress: '', csrfToken: '' },
        callLsRpcFn: async () => ({ ok: true }),
      });

      assert.equal(existsSync(join(expectedDataDir, 'state.json')), true);
      assert.equal(existsSync(join(profileDir, 'plugins', SIDECAR_ID, 'mcp.mjs')), true);
      assert.equal(existsSync(join(profileDir, 'config.json')), true);

      const writtenCfg = JSON.parse(readFileSync(expectedMcpPath, 'utf8'));
      const entry = writtenCfg.mcpServers[MCP_SERVER_NAME];
      assert.equal(entry.disabled, false);
      assert.equal(entry.args[0], join(profileDir, 'plugins', SIDECAR_ID, 'mcp.mjs'));
      assert.deepEqual(entry.env, {
        CUSTOM_USER_FLAG: 'keep-me',
        ANTIGRAVITY_NOTES_DATA_DIR: expectedDataDir,
      });

      // Uninstall with omitted mcpConfigPath / globalSidecarsDir cleans up profileDir cleanly
      await runNotesSetup(['--uninstall'], {
        repoRoot: REPO_ROOT,
        env: { ANTIGRAVITY_SIDECAR_APP_DATA_DIR: profileDir },
        packagesDir: join(tmpDir, 'packages'),
        rpcOptions: { lsAddress: '', csrfToken: '' },
        callLsRpcFn: async () => ({ ok: true }),
      });
      const afterUninstall = JSON.parse(readFileSync(expectedMcpPath, 'utf8'));
      assert.equal(Object.hasOwn(afterUninstall.mcpServers, MCP_SERVER_NAME), false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves GLOBAL_SIDECARS_DIR link on default-env syncMcpRegistration (sidecar-kit@1.11.1) and isolates custom HOME/USERPROFILE in runNotesSetup without touching host GLOBAL_SIDECARS_DIR', async () => {
    const { execFileSync } = await import('node:child_process');
    const { pathToFileURL } = await import('node:url');

    const tmpDir = mkdtempSync(join(tmpdir(), 'notes-mcp-home-iso-'));
    try {
      const fakeHostHome = join(tmpDir, 'host-home');
      const customProfileHome = join(tmpDir, 'isolated-user-home');
      const hostGlobalStableMcp = join(fakeHostHome, '.gemini', 'config', 'sidecars', SIDECAR_ID, 'mcp.mjs');
      mkdirSync(join(fakeHostHome, '.gemini', 'config', 'sidecars', SIDECAR_ID), { recursive: true });
      writeFileSync(hostGlobalStableMcp, '// host global sidecar link stub\n', 'utf8');

      const mcpModHref = pathToFileURL(join(REPO_ROOT, 'lib', 'mcp-config.mjs')).href;
      const setupModHref = pathToFileURL(join(REPO_ROOT, 'setup.mjs')).href;
      const serverModHref = pathToFileURL(join(REPO_ROOT, 'server.mjs')).href;

      const childScript = `
        import assert from 'node:assert/strict';
        import { existsSync, readFileSync } from 'node:fs';
        import { join } from 'node:path';
        const { syncMcpRegistration, MCP_SERVER_NAME } = await import(${JSON.stringify(mcpModHref)});
        const { runNotesSetup } = await import(${JSON.stringify(setupModHref)});
        const { createNotesServer } = await import(${JSON.stringify(serverModHref)});

        const fakeHostHome = ${JSON.stringify(fakeHostHome)};
        const customProfileHome = ${JSON.stringify(customProfileHome)};
        const hostGlobalStableMcp = ${JSON.stringify(hostGlobalStableMcp)};
        const repoRoot = ${JSON.stringify(REPO_ROOT)};
        const pkgsDir = ${JSON.stringify(join(tmpDir, 'packages'))};

        // 1. Default-env MCP toggle (no mcpConfigPath, no ANTIGRAVITY_* overrides) must retain GLOBAL_SIDECARS_DIR/notes/mcp.mjs
        await syncMcpRegistration({ mcpRead: true, mcpWrite: false, callLsRpcFn: null });
        const hostMcpCfgPath = join(fakeHostHome, '.gemini', 'antigravity', 'mcp_config.json');
        const hostMcpCfg = JSON.parse(readFileSync(hostMcpCfgPath, 'utf8'));
        assert.equal(
          hostMcpCfg.mcpServers[MCP_SERVER_NAME].args[0],
          hostGlobalStableMcp,
          'Default-env syncMcpRegistration must preserve stable GLOBAL_SIDECARS_DIR/notes/mcp.mjs link'
        );

        // 1b. SidecarManager-spawned default host profile (ANTIGRAVITY_SIDECAR_APP_DATA_DIR + ANTIGRAVITY_EXECUTABLE_DATA_DIR pointing at <hostHome>/.gemini/antigravity) must ALSO retain GLOBAL_SIDECARS_DIR/notes/mcp.mjs
        await syncMcpRegistration({
          mcpRead: true,
          mcpWrite: true,
          env: {
            HOME: fakeHostHome,
            USERPROFILE: fakeHostHome,
            ANTIGRAVITY_SIDECAR_APP_DATA_DIR: join(fakeHostHome, '.gemini', 'antigravity'),
            ANTIGRAVITY_EXECUTABLE_DATA_DIR: join(fakeHostHome, '.gemini', 'antigravity', 'sidecar_data', 'notes', 'data'),
          },
          callLsRpcFn: null,
        });
        const hostSidecarMgrCfg = JSON.parse(readFileSync(hostMcpCfgPath, 'utf8'));
        assert.equal(
          hostSidecarMgrCfg.mcpServers[MCP_SERVER_NAME].args[0],
          hostGlobalStableMcp,
          'SidecarManager default-host-profile env must preserve GLOBAL_SIDECARS_DIR/notes/mcp.mjs link'
        );

        // 1b-server: server.mjs UI settings-update toggle under SidecarManager default-host-profile env must also preserve GLOBAL_SIDECARS_DIR/notes/mcp.mjs
        const srv = createNotesServer({
          env: {
            HOME: fakeHostHome,
            USERPROFILE: fakeHostHome,
            ANTIGRAVITY_SIDECAR_APP_DATA_DIR: join(fakeHostHome, '.gemini', 'antigravity'),
            ANTIGRAVITY_EXECUTABLE_DATA_DIR: join(fakeHostHome, '.gemini', 'antigravity', 'sidecar_data', 'notes', 'data'),
          },
          port: 0,
          uiToken: 'host-tok',
          callLsRpcFn: null,
        });
        try {
          await srv.stateSync.mutators['settings-update']({ mcpRead: false, mcpWrite: false });
          await srv.stateSync.mutators['settings-update']({ mcpRead: true, mcpWrite: false });
          const afterServerToggleCfg = JSON.parse(readFileSync(hostMcpCfgPath, 'utf8'));
          assert.equal(
            afterServerToggleCfg.mcpServers[MCP_SERVER_NAME].args[0],
            hostGlobalStableMcp,
            'server.mjs settings-update under SidecarManager default-host-profile env must preserve GLOBAL_SIDECARS_DIR/notes/mcp.mjs'
          );
        } finally {
          srv.stateSync.stop();
          await srv.app.close();
        }

        // 1c. Isolated canary ANTIGRAVITY_SIDECAR_APP_DATA_DIR (different from <hostHome>/.gemini/antigravity) must NOT leak host GLOBAL_SIDECARS_DIR link
        const canaryAppData = join(customProfileHome, 'canary-appdata');
        await syncMcpRegistration({
          mcpRead: true,
          mcpWrite: false,
          env: {
            HOME: fakeHostHome,
            USERPROFILE: fakeHostHome,
            ANTIGRAVITY_SIDECAR_APP_DATA_DIR: canaryAppData,
          },
          callLsRpcFn: null,
        });
        const canaryMcpCfg = JSON.parse(readFileSync(join(canaryAppData, 'mcp_config.json'), 'utf8'));
        assert.equal(
          canaryMcpCfg.mcpServers[MCP_SERVER_NAME].args[0],
          join(repoRoot, 'mcp.mjs'),
          'Isolated canary ANTIGRAVITY_SIDECAR_APP_DATA_DIR must not leak host GLOBAL_SIDECARS_DIR link'
        );

        // 2. runNotesSetup with isolated HOME/USERPROFILE (differing from os.homedir()) and no ANTIGRAVITY_* must NOT touch host GLOBAL_SIDECARS_DIR / CONFIG_JSON_PATH
        await runNotesSetup(['--skip-tests', '--with-mcp'], {
          repoRoot,
          env: { HOME: customProfileHome, USERPROFILE: customProfileHome },
          packagesDir: pkgsDir,
          restartDelayMs: 0,
          rpcOptions: { lsAddress: '', csrfToken: '' },
          callLsRpcFn: async () => ({ ok: true }),
        });

        const hostConfigJson = join(fakeHostHome, '.gemini', 'config', 'config.json');
        assert.equal(existsSync(hostConfigJson), false, 'Isolated HOME/USERPROFILE setup must never write host CONFIG_JSON_PATH');
        assert.equal(
          readFileSync(hostGlobalStableMcp, 'utf8'),
          '// host global sidecar link stub\\n',
          'Isolated HOME/USERPROFILE setup must never replace host GLOBAL_SIDECARS_DIR link'
        );

        const isoAppData = join(customProfileHome, '.gemini', 'antigravity');
        assert.equal(existsSync(join(isoAppData, 'config.json')), true);
        assert.equal(existsSync(join(isoAppData, 'plugins', 'notes', 'mcp.mjs')), true);
        const isoMcpCfg = JSON.parse(readFileSync(join(isoAppData, 'mcp_config.json'), 'utf8'));
        assert.equal(isoMcpCfg.mcpServers[MCP_SERVER_NAME].args[0], join(isoAppData, 'plugins', 'notes', 'mcp.mjs'));
        assert.equal(
          isoMcpCfg.mcpServers[MCP_SERVER_NAME].env?.ANTIGRAVITY_NOTES_DATA_DIR,
          join(isoAppData, 'sidecar_data', 'notes', 'data')
        );
      `;

      const childEnv = {
        ...process.env,
        HOME: fakeHostHome,
        USERPROFILE: fakeHostHome,
      };
      delete childEnv.ANTIGRAVITY_SIDECAR_APP_DATA_DIR;
      delete childEnv.ANTIGRAVITY_APP_DATA_DIR;
      delete childEnv.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
      delete childEnv.ANTIGRAVITY_NOTES_DATA_DIR;

      execFileSync(process.execPath, ['--input-type=module', '-e', childScript], {
        cwd: REPO_ROOT,
        env: childEnv,
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
