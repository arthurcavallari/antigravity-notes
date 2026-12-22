import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildSidecarGitHooks } from 'antigravity-sidecar-kit/scaffolder';
import { hasMachineLocalPath } from 'antigravity-sidecar-kit/scanner';
import { lintPluginOrSidecar, validateHubManifest, validateSidecarJson } from 'antigravity-sidecar-kit/validator';
import { validateRepoManifests } from '../scripts/validate-manifest.mjs';

const GIT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
];
function stripGitEnv(baseEnv = process.env) {
  const next = { ...baseEnv };
  for (const k of GIT_ENV_KEYS) delete next[k];
  return next;
}

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (rel) => JSON.parse(readFileSync(join(REPO_ROOT, rel), 'utf8'));
const readCommittedRaw = (rel) => {
  if (process.env.CI) return readFileSync(join(REPO_ROOT, rel), 'utf8');
  const cleanGitEnv = stripGitEnv(process.env);
  try {
    const staged = execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '--', rel], {
      cwd: REPO_ROOT,
      env: cleanGitEnv,
      encoding: 'utf8',
    }).trim();
    return execFileSync('git', ['show', staged ? `:${rel}` : `HEAD:${rel}`], {
      cwd: REPO_ROOT,
      env: cleanGitEnv,
      encoding: 'utf8',
    });
  } catch {
    return readFileSync(join(REPO_ROOT, rel), 'utf8');
  }
};

describe('hub-manifest.json, sidecar.json & package-lock.json alignment', () => {
  it('validates shipped hub-manifest.json, sidecar.json, and strict sidecar lint cleanly', () => {
    const res = validateRepoManifests(REPO_ROOT, { sidecarRaw: readCommittedRaw('sidecar.json') });
    assert.deepEqual(res.errors, []);
    assert.equal(res.warnings.every((w) => w.advisory === true), true, JSON.stringify(res.warnings));
    assert.equal(res.valid, true);

    const workingSidecarRes = validateSidecarJson(readJson('sidecar.json'), {
      targetDir: REPO_ROOT,
      file: 'sidecar.json',
    });
    assert.deepEqual(workingSidecarRes.errors, []);

    const hub = readJson('hub-manifest.json');
    assert.equal(hub.workspaceTriggers, undefined, 'TIER_3_AGENT_CONTROL sidecar must omit workspaceTriggers');

    const strictLint = lintPluginOrSidecar(REPO_ROOT, { strict: true });
    assert.deepEqual(strictLint.errors, []);
    assert.equal(strictLint.warnings.every((w) => w.advisory === true), true, JSON.stringify(strictLint.warnings));
    assert.equal(strictLint.valid, true);
  });

  it('rejects manifests that would break or endanger installs', () => {
    const base = readJson('hub-manifest.json');
    const errorsFor = (overrides, opts = {}) =>
      validateHubManifest({ ...base, ...overrides }, opts)
        .errors.map((e) => e.message)
        .join('\n');

    assert.match(errorsFor({ id: '' }), /id/i);
    assert.match(errorsFor({ capabilityTier: 'TIER_0' }), /capabilityTier/i);
    assert.match(errorsFor({ version: '' }), /version/i);
    assert.match(errorsFor({}, { packageVersion: '9.9.9' }), /package\.json/i);
    assert.match(errorsFor({ workspaceTriggers: { files: ['*'] } }), /workspaceTriggers/i);
    assert.match(errorsFor({ workspaceTriggers: { files: ['../../.ssh/id_rsa'] } }), /workspaceTriggers/i);
    assert.match(errorsFor({ workspaceTriggers: { files: ['C:/Windows/win.ini'] } }), /workspaceTriggers/i);
    assert.match(errorsFor({ workspaceTriggers: { files: ['/etc/passwd'] } }), /workspaceTriggers/i);
    assert.match(
      validateSidecarJson({ args: ['launch.mjs'] }).errors.map((e) => e.message).join('\n'),
      /command/i
    );
    assert.match(
      validateSidecarJson({
        command: 'node',
        args: ['launch.mjs'],
        restart_policy: 'invalid-policy',
      })
        .errors.map((e) => e.message)
        .join('\n'),
      /restart_policy/i
    );
    assert.match(
      validateSidecarJson({
        command: 'node',
        args: ['launch.mjs'],
        ui_config: { views: [{ entrypoint: 'INVALID_ENTRYPOINT' }] },
      })
        .errors.map((e) => e.message)
        .join('\n'),
      /entrypoint/i
    );
  });

  it('keeps package.json, hub-manifest.json, and package-lock.json aligned and sidecar-kit ^1.14.0 with zero file: or personal paths', () => {
    const pkgRaw = readFileSync(join(REPO_ROOT, 'package.json'), 'utf8');
    const lockRaw = readFileSync(join(REPO_ROOT, 'package-lock.json'), 'utf8');
    const sidecarRaw = readCommittedRaw('sidecar.json');
    assert.doesNotMatch(pkgRaw, /"file:/i);
    assert.doesNotMatch(lockRaw, /"file:/i);
    assert.equal(hasMachineLocalPath(sidecarRaw), false);

    const pkg = JSON.parse(pkgRaw);
    const hub = readJson('hub-manifest.json');
    const plugin = readJson('plugin.json');
    const sidecar = JSON.parse(sidecarRaw);
    const pluginSidecar = readJson('sidecars/notes/sidecar.json');
    const lock = JSON.parse(lockRaw);
    const installedKitPkg = readJson('node_modules/antigravity-sidecar-kit/package.json');
    assert.deepEqual(sidecar.agent_permissions?.workspace_uris, []);
    assert.deepEqual(pluginSidecar.agent_permissions?.workspace_uris, []);
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
    assert.equal(hub.version, pkg.version);
    assert.equal(plugin.version, pkg.version);
    assert.equal(plugin.name, 'notes');
    assert.equal(plugin.logo, 'assets/logo.svg');
    assert.equal(existsSync(join(REPO_ROOT, plugin.logo)), true);
    assert.equal(lock.version, pkg.version);
    assert.equal(lock.lockfileVersion, 3);
    assert.equal(pkg.scripts?.prepare, 'git config core.hooksPath .githooks || true');
    assert.equal(pkg.dependencies['antigravity-sidecar-kit'], '^1.14.0');
    assert.equal(lock.packages?.['']?.version, pkg.version);
    assert.match(lock.packages?.['node_modules/antigravity-sidecar-kit']?.version || '', /^1\.(?:1[4-9]|[2-9]\d)\./);
    assert.match(installedKitPkg.version || '', /^1\.(?:1[4-9]|[2-9]\d)\./);
  });

  it('rejects live SidecarManager-written workspace_uris or machine-local paths in sidecar.json during validateRepoManifests while allowing URLs and Power Users', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'notes-manifest-dirty-'));
    try {
      writeFileSync(join(tmp, 'package.json'), readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
      writeFileSync(join(tmp, 'hub-manifest.json'), readFileSync(join(REPO_ROOT, 'hub-manifest.json'), 'utf8'));
      const baseSidecar = readJson('sidecar.json');
      const dirtySidecar = structuredClone(baseSidecar);
      dirtySidecar.agent_permissions = {
        ...dirtySidecar.agent_permissions,
        workspace_uris: ['file:///c:/Users/dev/leaked-workspace'],
      };
      writeFileSync(join(tmp, 'sidecar.json'), JSON.stringify(dirtySidecar, null, 2));
      const res = validateRepoManifests(tmp);
      assert.equal(res.valid, false);
      assert.ok(res.errors.some((e) => /workspace_uris/i.test(e.message)));

      // Mixed snake_case [] + camelCase non-empty must not be bypassed by ?? short-circuiting
      const mixedSidecar = {
        ...baseSidecar,
        agent_permissions: { workspace_uris: [] },
        agentPermissions: { workspaceUris: ['workspace-a'] },
      };
      const mixedRes = validateRepoManifests(tmp, { sidecarRaw: JSON.stringify(mixedSidecar, null, 2) });
      assert.equal(mixedRes.valid, false);
      assert.ok(mixedRes.errors.some((e) => /workspace_uris/i.test(e.message)));

      for (const safeDescription of [
        'Docs at https://github.com/Users/example/notes',
        'Built for Power Users and teams',
      ]) {
        const safeSidecar = {
          ...baseSidecar,
          description: safeDescription,
          agent_permissions: { workspace_uris: [] },
        };
        const safeRes = validateRepoManifests(tmp, { sidecarRaw: JSON.stringify(safeSidecar, null, 2) });
        assert.equal(safeRes.valid, true, `Expected safe description "${safeDescription}" to pass: ${JSON.stringify(safeRes.errors)}`);
      }

      for (const leakedDescription of [
        'Loaded from /home/alice/notes',
        'Loaded from /Users/alice/notes',
        'Loaded from C:\\Users\\alice\\notes',
        'Loaded from D:/work/notes',
        'Loaded from file:///Users/alice/notes',
        'Loaded from file:///c:/work/notes',
      ]) {
        const leakedSidecar = {
          ...baseSidecar,
          description: leakedDescription,
          agent_permissions: { workspace_uris: [] },
        };
        const leakedRes = validateRepoManifests(tmp, { sidecarRaw: JSON.stringify(leakedSidecar, null, 2) });
        assert.equal(leakedRes.valid, false, `Expected "${leakedDescription}" to fail local-path check`);
        assert.ok(leakedRes.errors.some((e) => /machine-local path/i.test(e.message)));
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('ships .githooks/pre-commit, post-merge, and post-checkout and blocks staged dirty sidecar.json while allowing unstaged-dirty commits', () => {
    const expectedHooks = buildSidecarGitHooks();
    for (const [hookName, expectedContent] of [
      ['post-merge', expectedHooks.postMerge],
      ['post-checkout', expectedHooks.postCheckout],
    ]) {
      const hookPath = join(REPO_ROOT, '.githooks', hookName);
      assert.equal(existsSync(hookPath), true, `Expected .githooks/${hookName} to exist`);
      assert.equal(readFileSync(hookPath, 'utf8'), expectedContent, `Expected .githooks/${hookName} to match sidecar-kit verbatim`);
    }
    const preCommitHook = readFileSync(join(REPO_ROOT, '.githooks', 'pre-commit'), 'utf8');
    assert.match(preCommitHook, /sidecar\.json/);
    assert.match(preCommitHook, /sidecars\/notes\/sidecar\.json/);
    assert.match(preCommitHook, /plugin\.json/);

    const tmp = mkdtempSync(join(tmpdir(), 'notes-githook-test-'));
    try {
      mkdirSync(join(tmp, '.githooks'), { recursive: true });
      for (const hookName of ['pre-commit', 'post-merge', 'post-checkout']) {
        const src = readFileSync(join(REPO_ROOT, '.githooks', hookName), 'utf8');
        const dest = join(tmp, '.githooks', hookName);
        writeFileSync(dest, src, { encoding: 'utf8', mode: 0o755 });
        try {
          chmodSync(dest, 0o755);
        } catch {
          // ignore on Windows
        }
      }

      const cleanSidecarRaw = readCommittedRaw('sidecar.json');
      writeFileSync(join(tmp, 'sidecar.json'), cleanSidecarRaw, 'utf8');
      writeFileSync(join(tmp, 'README.md'), '# Notes\n', 'utf8');

      const cleanGitEnv = { ...process.env };
      for (const k of [
        'GIT_DIR',
        'GIT_WORK_TREE',
        'GIT_INDEX_FILE',
        'GIT_COMMON_DIR',
        'GIT_OBJECT_DIRECTORY',
        'GIT_ALTERNATE_OBJECT_DIRECTORIES',
      ]) {
        delete cleanGitEnv[k];
      }
      const git = (args) => execFileSync('git', args, { cwd: tmp, env: cleanGitEnv, stdio: 'pipe' });

      git(['init']);
      git(['config', 'commit.gpgsign', 'false']);
      git(['config', 'user.name', 'Test User']);
      git(['config', 'user.email', 'test@example.com']);
      git(['config', 'core.hooksPath', '.githooks']);
      git(['add', '.']);
      git(['commit', '-m', 'initial clean commit']);

      // Unstaged-dirty sidecar.json must NOT block unrelated commits
      const dirtySidecar = JSON.parse(cleanSidecarRaw);
      dirtySidecar.agent_permissions = { workspace_uris: ['file:///c:/Users/dev/live-ws'] };
      writeFileSync(join(tmp, 'sidecar.json'), `${JSON.stringify(dirtySidecar, null, 2)}\n`, 'utf8');
      writeFileSync(join(tmp, 'README.md'), '# Notes v2\n', 'utf8');
      git(['add', 'README.md']);

      const unstagedCommit = spawnSync('git', ['commit', '-m', 'unrelated commit with unstaged dirty sidecar.json'], {
        cwd: tmp,
        env: cleanGitEnv,
        encoding: 'utf8',
      });
      assert.equal(unstagedCommit.status, 0, unstagedCommit.stderr);

      // Staging dirty sidecar.json MUST block commit
      git(['add', 'sidecar.json']);
      const blockedCommit = spawnSync('git', ['commit', '-m', 'accidental dirty sidecar commit'], {
        cwd: tmp,
        env: cleanGitEnv,
        encoding: 'utf8',
      });
      assert.notEqual(blockedCommit.status, 0);
      assert.match(
        `${blockedCommit.stderr}\n${blockedCommit.stdout}`,
        /Blocked commit: staged sidecar\.json contains workspace_uris or machine-local paths/
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('2.39.0: validateRepoManifests keeps valid: true for advisory CLI-skew warnings (watch_files, show_in_toolbar) while failing on unknown fields', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'notes-manifest-239-'));
    try {
      writeFileSync(join(tmp, 'package.json'), readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
      writeFileSync(join(tmp, 'hub-manifest.json'), readFileSync(join(REPO_ROOT, 'hub-manifest.json'), 'utf8'));
      const baseSidecar = JSON.parse(readCommittedRaw('sidecar.json'));
      const with239Fields = {
        ...baseSidecar,
        watch_files: ['server.mjs'],
        ui_config: {
          ...baseSidecar.ui_config,
          views: [
            {
              ...baseSidecar.ui_config.views[0],
              show_in_toolbar: true,
              hide_floating_composer: true,
              tab_key_params: ['note_id'],
            },
          ],
        },
        agent_permissions: { ...baseSidecar.agent_permissions, workspace_uris: [] },
      };
      const okRes = validateRepoManifests(tmp, { sidecarRaw: JSON.stringify(with239Fields, null, 2) });
      assert.equal(okRes.valid, true, 'advisory SIDECAR-CLI-SKEW-01 warnings must not fail validateRepoManifests');
      assert.equal(okRes.warnings.every((w) => w.advisory === true), true);

      const withReservedTabKeyParam = {
        ...with239Fields,
        ui_config: {
          ...with239Fields.ui_config,
          views: [{ ...with239Fields.ui_config.views[0], tab_key_params: ['token'] }],
        },
      };
      const reservedRes = validateRepoManifests(tmp, {
        sidecarRaw: JSON.stringify(withReservedTabKeyParam, null, 2),
      });
      assert.equal(reservedRes.valid, false, 'reserved tab_key_params must fail validateRepoManifests');

      const withUnknownField = {
        ...with239Fields,
        unknown_bogus_field: true,
      };
      const badRes = validateRepoManifests(tmp, { sidecarRaw: JSON.stringify(withUnknownField, null, 2) });
      assert.equal(badRes.valid, false, 'non-advisory unknown field warning must still fail validateRepoManifests');
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
