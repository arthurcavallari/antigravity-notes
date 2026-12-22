#!/usr/bin/env node
/**
 * @fileoverview Packs antigravity-notes, installs the tarball into an empty project, verifies
 * published vs. excluded files, bin shims, strict plugin validation, isolated plugin-bridge
 * setup (including legacy standalone migration and MCP bridge registration), /logo.svg HTTP
 * serving with Cache-Control, and clean --uninstall.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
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
import { fileURLToPath, pathToFileURL } from 'node:url';
import { hasMachineLocalPath } from 'antigravity-sidecar-kit/scanner';
import { lintPluginOrSidecar } from 'antigravity-sidecar-kit/validator';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const work = mkdtempSync(join(tmpdir(), 'notes-pack-smoke-'));

function resolveNpmCli() {
  const envCli = process.env.npm_execpath;
  if (envCli && existsSync(envCli)) return envCli;
  const nodeDir = dirname(process.execPath);
  for (const c of [
    join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]) {
    if (existsSync(c)) return c;
  }
  return null;
}

const NPM_CLI = resolveNpmCli();
const runNpm = (args, cwd) => {
  if (NPM_CLI) {
    return execFileSync(process.execPath, [NPM_CLI, ...args], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    });
  }
  const bin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const res = spawnSync(bin, args, {
    cwd,
    encoding: 'utf8',
    shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`npm ${args.join(' ')} exited with ${res.status}`);
  return res.stdout;
};

function parseSemver(text) {
  const m = String(text || '').match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

function semverGte(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
}

function resolveAgyExe(env = process.env) {
  const pathVal = env?.PATH || env?.Path || '';
  const names = process.platform === 'win32' ? ['agy.exe', 'agy.cmd', 'agy'] : ['agy'];
  const sep = process.platform === 'win32' ? ';' : ':';
  for (const rawDir of String(pathVal).split(sep)) {
    const dir = rawDir.trim().replace(/^"+|"+$/g, '');
    if (!dir) continue;
    for (const name of names) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return '';
}

function tryAgyStrictValidate(dirPath, env) {
  const agyPath = resolveAgyExe(process.env);
  if (!agyPath) return { ran: false, reason: 'agy not found' };
  const isCmd = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(agyPath);
  const quoteCmd = (val) => `"${String(val).replace(/"/g, '""').replace(/%/g, '%%')}"`;
  const spawnAgy = (args, timeout) =>
    isCmd
      ? spawnSync(
          process.env.ComSpec || 'cmd.exe',
          ['/d', '/s', '/c', `"${[agyPath, ...args].map(quoteCmd).join(' ')}"`],
          { env, encoding: 'utf8', timeout, windowsHide: true, windowsVerbatimArguments: true }
        )
      : spawnSync(agyPath, args, { env, encoding: 'utf8', timeout, windowsHide: true });
  const verRun = spawnAgy(['--version'], 15_000);
  if (verRun.error || verRun.status !== 0) return { ran: false, reason: 'agy not runnable' };
  const ver = parseSemver(`${verRun.stdout || ''} ${verRun.stderr || ''}`);
  if (!ver || !semverGte(ver, [1, 5, 27])) {
    return { ran: false, reason: `agy version ${ver ? ver.join('.') : 'unknown'} < 1.5.27` };
  }
  const valRun = spawnAgy(['plugin', 'validate', '--strict', '--json', dirPath], 30_000);
  if (valRun.error || valRun.status !== 0) {
    const out = `${valRun.stderr ?? ''}\n${valRun.stdout ?? ''}`.trim();
    throw new Error(`agy plugin validate --strict failed: ${valRun.error?.message || out}`);
  }
  const parsed = JSON.parse(String(valRun.stdout || '{}'));
  if (parsed?.components?.sidecars !== 1 || !Array.isArray(parsed?.findings) || parsed.findings.length > 0) {
    throw new Error(`Unexpected agy plugin validate output: ${valRun.stdout}`);
  }
  return { ran: true, version: ver.join('.') };
}

try {
  const [{ filename }] = JSON.parse(runNpm(['pack', '--json', '--pack-destination', work], ROOT));
  const localKitDir = join(ROOT, 'node_modules', 'antigravity-sidecar-kit');
  const kitFilename = existsSync(join(localKitDir, 'package.json'))
    ? JSON.parse(runNpm(['pack', '--ignore-scripts', '--json', '--pack-destination', work], localKitDir))[0]?.filename
    : null;
  const appDir = join(work, 'app');
  mkdirSync(appDir, { recursive: true });
  writeFileSync(
    join(appDir, 'package.json'),
    JSON.stringify({
      name: 'notes-smoke',
      private: true,
      type: 'module',
      ...(kitFilename
        ? {
            overrides: {
              'antigravity-sidecar-kit': `file:../${kitFilename}`,
            },
          }
        : {}),
    })
  );
  const installTargets = kitFilename ? [join(work, kitFilename), join(work, filename)] : [join(work, filename)];
  runNpm(['install', '--no-audit', '--no-fund', ...installTargets], appDir);

  const installed = join(appDir, 'node_modules', pkg.name);
  for (const excluded of ['test', 'scripts', 'docs', '.github', '.githooks']) {
    assert.equal(existsSync(join(installed, excluded)), false, `${excluded}/ must not be published`);
  }

  const requiredPublished = [
    'LICENSE',
    'README.md',
    'package.json',
    'plugin.json',
    'assets/logo.svg',
    'sidecar.json',
    'sidecars/notes/sidecar.json',
    'hub-manifest.json',
    'launch.mjs',
    'server.mjs',
    'mcp.mjs',
    'setup.mjs',
    'lib/constants.mjs',
    'lib/notes-store.mjs',
    'lib/mcp-guard.mjs',
    'lib/exporter.mjs',
    'ui/index.html',
    'ui/markdown.js',
    'ui/styles.css',
    'ui/components.css',
    'ui/app.js',
  ];
  for (const rel of requiredPublished) {
    assert.equal(existsSync(join(installed, rel)), true, `${rel} must be published`);
  }
  for (const scRel of ['sidecar.json', 'sidecars/notes/sidecar.json']) {
    const packedSidecarRaw = readFileSync(join(installed, scRel), 'utf8');
    assert.equal(hasMachineLocalPath(packedSidecarRaw), false, `Packed ${scRel} leaked local path`);
    const packedSidecar = JSON.parse(packedSidecarRaw);
    const hasPackedWsUris = [
      packedSidecar?.agent_permissions?.workspace_uris,
      packedSidecar?.agentPermissions?.workspaceUris,
      packedSidecar?.agent_permissions?.workspaceUris,
      packedSidecar?.agentPermissions?.workspace_uris,
    ].some((u) => (Array.isArray(u) ? u.length > 0 : Boolean(u)));
    assert.equal(hasPackedWsUris, false, `Packed ${scRel} must have empty workspace_uris`);
  }

  const lint = lintPluginOrSidecar(installed, { strict: true });
  assert.equal(lint.valid, true, `Strict manifest lint failed: ${JSON.stringify(lint.errors)}`);

  const fakeHome = join(work, 'fake-home');
  mkdirSync(fakeHome, { recursive: true });
  const isolatedEnv = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    APPDATA: join(fakeHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(fakeHome, 'AppData', 'Local'),
    XDG_CONFIG_HOME: join(fakeHome, '.config'),
    SIDECAR_REPO_ROOT: '',
    ANTIGRAVITY_APP_DATA_DIR: join(fakeHome, '.gemini', 'antigravity'),
    ANTIGRAVITY_SIDECAR_APP_DATA_DIR: '',
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: '',
    ANTIGRAVITY_NOTES_DATA_DIR: '',
    ANTIGRAVITY_SIDECAR_ID: '',
    ANTIGRAVITY_LS_ADDRESS: '',
    ANTIGRAVITY_CSRF_TOKEN: '',
  };
  const agyRes = tryAgyStrictValidate(installed, isolatedEnv);

  for (const binName of Object.keys(pkg.bin)) {
    const binWin = join(appDir, 'node_modules', '.bin', `${binName}.cmd`);
    const binPosix = join(appDir, 'node_modules', '.bin', binName);
    assert.equal(existsSync(binWin) || existsSync(binPosix), true, `Expected .bin/${binName} shim`);
  }

  const sandboxDir = join(work, 'sandbox');
  const legacyTarget = join(sandboxDir, 'legacy-src');
  const legacyLink = join(sandboxDir, 'sidecars', 'notes');
  mkdirSync(legacyTarget, { recursive: true });
  mkdirSync(join(sandboxDir, 'sidecars'), { recursive: true });
  symlinkSync(legacyTarget, legacyLink, process.platform === 'win32' ? 'junction' : 'dir');
  writeFileSync(
    join(sandboxDir, 'config.json'),
    JSON.stringify({ sidecars: { notes: { enabled: true } } }),
    'utf8'
  );

  const { runNotesSetup } = await import(pathToFileURL(join(installed, 'setup.mjs')).href);
  const setupOpts = {
    env: isolatedEnv,
    repoRoot: installed,
    dataDir: join(sandboxDir, 'data'),
    mcpConfigPath: join(sandboxDir, 'mcp_config.json'),
    globalPluginsDir: join(sandboxDir, 'plugins'),
    globalSidecarsDir: join(sandboxDir, 'sidecars'),
    configJsonPath: join(sandboxDir, 'config.json'),
    packagesDir: join(sandboxDir, 'packages'),
    restartDelayMs: 0,
    rpcOptions: { lsAddress: '', csrfToken: '', sidecarDataRoot: join(sandboxDir, 'sidecar_data') },
    callLsRpcFn: async () => ({ ok: true }),
    log: () => {},
    warn: () => {},
  };

  const setupRes = await runNotesSetup(['--skip-tests', '--with-mcp'], setupOpts);
  const pluginDir = join(sandboxDir, 'plugins', 'notes');
  assert.equal(existsSync(join(pluginDir, '.notes-plugin.json')), true, 'Packed setup must install plugin bridge receipt');
  assert.equal(existsSync(join(pluginDir, 'launch.mjs')), true, 'Packed setup must install launch.mjs bridge');
  assert.equal(existsSync(join(pluginDir, 'mcp.mjs')), true, 'Packed setup must install mcp.mjs bridge');
  assert.equal(lstatSync(pluginDir).isSymbolicLink(), false, 'Plugin bridge must be a real directory');
  assert.equal(setupRes.migratedStandalone, true, 'Packed setup must migrate legacy standalone junction');
  assert.equal(existsSync(legacyLink), false, 'Legacy standalone junction must be removed');

  const mcpCfg = JSON.parse(readFileSync(join(sandboxDir, 'mcp_config.json'), 'utf8'));
  assert.equal(mcpCfg.mcpServers['antigravity-notes'].disabled, false);
  assert.equal(mcpCfg.mcpServers['antigravity-notes'].args[0], join(pluginDir, 'mcp.mjs'));

  const { createNotesServer } = await import(pathToFileURL(join(installed, 'server.mjs')).href);
  const { app: serverApp, stateSync } = createNotesServer({
    dataDir: join(sandboxDir, 'srv-data'),
    downloadsDir: join(sandboxDir, 'Downloads'),
    mcpConfigPath: join(sandboxDir, 'mcp_config.json'),
    port: 0,
    uiToken: 'smoke-token',
    callLsRpcFn: async () => ({ trajectorySummaries: {} }),
  });
  try {
    const httpSrv = await serverApp.run();
    const base = `http://127.0.0.1:${httpSrv.address().port}`;
    const health = await fetch(`${base}/_sidecar/health`);
    assert.equal(health.status, 200);
    const html = await fetch(`${base}/index.html?token=smoke-token`);
    assert.equal(html.status, 200);
    const mdJs = await fetch(`${base}/markdown.js?token=smoke-token`);
    assert.equal(mdJs.status, 200);
    const logoRes = await fetch(`${base}/logo.svg?token=smoke-token`);
    assert.equal(logoRes.status, 200);
    assert.match(logoRes.headers.get('content-type') || '', /image\/svg\+xml/i);
    assert.equal(logoRes.headers.get('cache-control'), 'private, max-age=300');
  } finally {
    stateSync.stop();
    await serverApp.close();
  }

  await runNotesSetup(['--uninstall'], setupOpts);
  assert.equal(existsSync(pluginDir), false, 'Packed uninstall must remove plugin bridge');
  assert.equal(existsSync(setupRes.linkedTo), false, 'Packed uninstall must prune managed notes@* snapshot');

  console.log(
    `[pack-smoke] Passed (${filename}; plugin bridge verified; agy=${agyRes.ran ? agyRes.version : agyRes.reason})`
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
