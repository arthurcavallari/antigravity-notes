#!/usr/bin/env node
/**
 * @fileoverview Validates hub-manifest.json, plugin.json, assets/logo.svg, root sidecar.json,
 * and plugin-bundled sidecars/notes/sidecar.json using antigravity-sidecar-kit/validator.
 */

import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readJsonSafe } from 'antigravity-sidecar-kit/config';
import { hasMachineLocalPath } from 'antigravity-sidecar-kit/scanner';
import { validateHubManifest, validateSidecarJson } from 'antigravity-sidecar-kit/validator';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?$/i;
const PLUGIN_NAME = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const ALLOWED_PLUGIN_KEYS = new Set([
  '$schema',
  'name',
  'displayName',
  'description',
  'version',
  'author',
  'license',
  'homepage',
  'repository',
  'keywords',
  'logo',
  'disabled',
  'suggestedPrompts',
]);

const KNOWN_239_ROOT_SKEW_RE =
  /"(?:watch_files|watchFiles)" is not a recognized SidecarConfig field\.$/;
const KNOWN_239_VIEW_SKEW_RE =
  /"(?:ui_config|uiConfig)\.views\[(\d+)\]\.(?:show_in_toolbar|showInToolbar|hide_floating_composer|hideFloatingComposer|tab_key_params|tabKeyParams)" is not a recognized SidecarUIView field\.$/;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isNonEmptyString = (v) => typeof v === 'string' && v.trim() !== '';

function mapCliSkewWarnings(warnings, sidecarJson) {
  const sidecarViews = Array.isArray(sidecarJson?.ui_config?.views)
    ? sidecarJson.ui_config.views
    : Array.isArray(sidecarJson?.uiConfig?.views)
      ? sidecarJson.uiConfig.views
      : [];
  return warnings.map((w) => {
    if (w?.ruleId !== 'SIDECAR-DRIFT-04') return w;
    const msg = String(w.message || '');
    if (KNOWN_239_ROOT_SKEW_RE.test(msg)) {
      return { ...w, ruleId: 'SIDECAR-CLI-SKEW-01', advisory: true };
    }
    const viewMatch = msg.match(KNOWN_239_VIEW_SKEW_RE);
    if (viewMatch && sidecarViews[Number(viewMatch[1])]?.entrypoint === 'SIDECAR_UI_ENTRYPOINT_AUX_PANE') {
      return { ...w, ruleId: 'SIDECAR-CLI-SKEW-01', advisory: true };
    }
    return w;
  });
}

function checkSidecarCleanliness(sidecarJson, rawText, fileLabel) {
  const errors = [];
  const hasWorkspaceUris = [
    sidecarJson?.agent_permissions?.workspace_uris,
    sidecarJson?.agentPermissions?.workspaceUris,
    sidecarJson?.agent_permissions?.workspaceUris,
    sidecarJson?.agentPermissions?.workspace_uris,
  ].some((u) => (Array.isArray(u) ? u.length > 0 : Boolean(u)));
  if (hasWorkspaceUris) {
    errors.push({
      ruleId: 'SIDECAR-DRIFT-04',
      severity: 'error',
      file: fileLabel,
      message: `${fileLabel} "agent_permissions.workspace_uris" must be empty ([]) in repository and release manifests.`,
    });
  }
  if (typeof rawText === 'string' && hasMachineLocalPath(rawText)) {
    errors.push({
      ruleId: 'SIDECAR-DRIFT-04',
      severity: 'error',
      file: fileLabel,
      message: `${fileLabel} must not contain machine-local path strings.`,
    });
  }
  return errors;
}

export function validatePluginManifest(plugin, { packageVersion = '', repoRoot = '' } = {}) {
  const errors = [];
  if (!isObject(plugin)) {
    return ['plugin.json: must be a JSON object'];
  }
  if (!PLUGIN_NAME.test(String(plugin.name || ''))) {
    errors.push(`plugin.json: name must match ${PLUGIN_NAME}`);
  }
  if (!isNonEmptyString(plugin.displayName)) {
    errors.push('plugin.json: displayName is required');
  }
  if (!SEMVER.test(String(plugin.version || ''))) {
    errors.push('plugin.json: version must be semver');
  }
  if (packageVersion && plugin.version !== packageVersion) {
    errors.push(`plugin.json: version (${plugin.version}) must match package.json version (${packageVersion})`);
  }
  if (!isNonEmptyString(plugin.logo)) {
    errors.push('plugin.json: logo is required');
  } else if (repoRoot) {
    const rawLogo = plugin.logo.trim();
    if (/^[\\/]|^[a-z]:/i.test(rawLogo) || rawLogo.split(/[\\/]/).includes('..')) {
      errors.push(`plugin.json: logo "${rawLogo}" must be a relative path inside the repository`);
    } else {
      const rootReal = realpathSync(resolve(repoRoot));
      const logoPath = resolve(rootReal, rawLogo);
      const rel = relative(rootReal, logoPath);
      if (!rel || rel.startsWith('..') || isAbsolute(rel) || !existsSync(logoPath)) {
        errors.push(`plugin.json: logo file not found inside repository (${rawLogo})`);
      } else {
        const st = lstatSync(logoPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size === 0) {
          errors.push(`plugin.json: logo must be a non-empty regular file (${rawLogo})`);
        } else {
          const logoReal = realpathSync(logoPath);
          const relReal = relative(rootReal, logoReal);
          if (!relReal || relReal.startsWith('..') || isAbsolute(relReal)) {
            errors.push(`plugin.json: logo resolves outside the repository (${rawLogo})`);
          }
        }
      }
    }
  }
  for (const key of Object.keys(plugin)) {
    if (!ALLOWED_PLUGIN_KEYS.has(key)) {
      errors.push(`plugin.json: unrecognized top-level key "${key}"`);
    }
  }
  return errors;
}

export function validateDualSidecarParity(rootSidecar, pluginSidecar) {
  const errors = [];
  if (!isObject(rootSidecar) || !isObject(pluginSidecar)) {
    return ['Both root sidecar.json and sidecars/notes/sidecar.json must be JSON objects'];
  }
  if (!Array.isArray(pluginSidecar.args) || pluginSidecar.args[0] !== '../../launch.mjs') {
    errors.push('sidecars/notes/sidecar.json: args[0] must be "../../launch.mjs"');
  }
  for (const field of ['command', 'has_web_ui', 'restart_policy', 'display_name']) {
    if (rootSidecar[field] !== pluginSidecar[field]) {
      errors.push(
        `sidecars/notes/sidecar.json: ${field} (${JSON.stringify(pluginSidecar[field])}) must match root sidecar.json (${JSON.stringify(rootSidecar[field])})`
      );
    }
  }
  for (const field of ['sandbox', 'agent_permissions']) {
    if (JSON.stringify(rootSidecar[field]) !== JSON.stringify(pluginSidecar[field])) {
      errors.push(`sidecars/notes/sidecar.json: ${field} must match root sidecar.json`);
    }
  }
  const rootView = rootSidecar.ui_config?.views?.[0] || rootSidecar.uiConfig?.views?.[0] || {};
  const pluginView = pluginSidecar.ui_config?.views?.[0] || pluginSidecar.uiConfig?.views?.[0] || {};
  for (const field of ['entrypoint', 'path', 'title', 'show_in_toolbar', 'hide_floating_composer', 'tab_key_params']) {
    if (JSON.stringify(rootView[field]) !== JSON.stringify(pluginView[field])) {
      errors.push(
        `sidecars/notes/sidecar.json: ui_config.views[0].${field} (${JSON.stringify(pluginView[field])}) must match root sidecar.json (${JSON.stringify(rootView[field])})`
      );
    }
  }
  return errors;
}

export function validateRepoManifests(
  repoRoot = REPO_ROOT,
  { sidecarRaw, pluginSidecarRaw, pluginRaw } = {}
) {
  const pkg = readJsonSafe(join(repoRoot, 'package.json'), null);
  const pkgVersion = typeof pkg?.version === 'string' ? pkg.version : undefined;

  const readManifestText = (relPath, overrideRaw) => {
    if (typeof overrideRaw === 'string') return overrideRaw;
    const full = join(repoRoot, relPath);
    return existsSync(full) ? readFileSync(full, 'utf8') : null;
  };

  const resolvedHubRaw = readManifestText('hub-manifest.json');
  const resolvedSidecarRaw = readManifestText('sidecar.json', sidecarRaw);
  const resolvedPluginRaw = readManifestText('plugin.json', pluginRaw);
  const resolvedPluginSidecarRaw = readManifestText(join('sidecars', 'notes', 'sidecar.json'), pluginSidecarRaw);

  const bomErrors = [];
  for (const [label, raw] of [
    ['hub-manifest.json', resolvedHubRaw],
    ['sidecar.json', resolvedSidecarRaw],
    ['plugin.json', resolvedPluginRaw],
    ['sidecars/notes/sidecar.json', resolvedPluginSidecarRaw],
  ]) {
    if (typeof raw === 'string' && raw.startsWith('\uFEFF')) {
      bomErrors.push({
        ruleId: 'SIDECAR-DRIFT-04',
        severity: 'error',
        file: label,
        message: `${label}: must not start with a UTF-8 BOM`,
      });
    }
  }

  const parseNoBom = (raw) => {
    if (typeof raw !== 'string') return null;
    try {
      return JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch {
      return null;
    }
  };

  const hubManifest = parseNoBom(resolvedHubRaw);
  const sidecarJson = parseNoBom(resolvedSidecarRaw);
  const pluginJson = parseNoBom(resolvedPluginRaw);
  const pluginSidecarJson = parseNoBom(resolvedPluginSidecarRaw);

  const targetDir = existsSync(join(repoRoot, 'launch.mjs')) ? repoRoot : undefined;
  const sidecarResult = validateSidecarJson(sidecarJson, {
    targetDir,
    file: 'sidecar.json',
  });
  const hubResult = validateHubManifest(hubManifest, {
    packageVersion: pkgVersion,
    file: 'hub-manifest.json',
  });

  const errors = [
    ...bomErrors,
    ...sidecarResult.errors,
    ...hubResult.errors,
    ...checkSidecarCleanliness(sidecarJson, resolvedSidecarRaw, 'sidecar.json'),
  ];
  let warnings = [
    ...mapCliSkewWarnings(sidecarResult.warnings, sidecarJson),
    ...hubResult.warnings,
  ];

  // Validate plugin.json + sidecars/notes/sidecar.json whenever present (or explicitly passed)
  if (resolvedPluginRaw !== null || resolvedPluginSidecarRaw !== null) {
    const pluginErrors = validatePluginManifest(pluginJson, {
      packageVersion: pkgVersion || '',
      repoRoot,
    });
    for (const msg of pluginErrors) {
      errors.push({ ruleId: 'PLUGIN-MANIFEST', severity: 'error', file: 'plugin.json', message: msg });
    }
    const pluginSidecarDir = join(repoRoot, 'sidecars', 'notes');
    const pluginSidecarResult = validateSidecarJson(pluginSidecarJson, {
      targetDir: existsSync(pluginSidecarDir) ? pluginSidecarDir : undefined,
      file: 'sidecars/notes/sidecar.json',
    });
    errors.push(
      ...pluginSidecarResult.errors,
      ...checkSidecarCleanliness(pluginSidecarJson, resolvedPluginSidecarRaw, 'sidecars/notes/sidecar.json')
    );
    warnings.push(...mapCliSkewWarnings(pluginSidecarResult.warnings, pluginSidecarJson));
    for (const msg of validateDualSidecarParity(sidecarJson, pluginSidecarJson)) {
      errors.push({
        ruleId: 'PLUGIN-SIDECAR-PARITY',
        severity: 'error',
        file: 'sidecars/notes/sidecar.json',
        message: msg,
      });
    }
  }

  return {
    valid: errors.length === 0 && warnings.every((w) => w?.advisory === true),
    errors,
    warnings,
    id: hubManifest?.id || '',
    version: hubManifest?.version || '',
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const result = validateRepoManifests();
  for (const warn of result.warnings) {
    console.error(`[WARN] ${warn.file} (${warn.ruleId}): ${warn.message}`);
  }
  for (const err of result.errors) {
    console.error(`[ERROR] ${err.file} (${err.ruleId}): ${err.message}`);
  }
  if (!result.valid) {
    process.exit(1);
  }
  const logOut = process.env.npm_config_json === 'true' ? console.error : console.log;
  logOut(`hub-manifest.json, plugin.json, and dual sidecar manifests are valid (${result.id} ${result.version})`);
}
