#!/usr/bin/env node
/**
 * @fileoverview Validates sidecar.json and hub-manifest.json using antigravity-sidecar-kit/validator.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readJsonSafe } from 'antigravity-sidecar-kit/config';
import { hasMachineLocalPath } from 'antigravity-sidecar-kit/scanner';
import { validateHubManifest, validateSidecarJson } from 'antigravity-sidecar-kit/validator';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function validateRepoManifests(repoRoot = REPO_ROOT, { sidecarRaw } = {}) {
  const pkg = readJsonSafe(join(repoRoot, 'package.json'), null);
  const sidecarPath = join(repoRoot, 'sidecar.json');
  const resolvedSidecarRaw =
    typeof sidecarRaw === 'string'
      ? sidecarRaw
      : existsSync(sidecarPath)
        ? readFileSync(sidecarPath, 'utf8')
        : null;
  let sidecarJson = null;
  if (typeof resolvedSidecarRaw === 'string') {
    try {
      sidecarJson = JSON.parse(resolvedSidecarRaw);
    } catch {
      sidecarJson = null;
    }
  }
  const hubManifest = readJsonSafe(join(repoRoot, 'hub-manifest.json'), null);

  const targetDir = existsSync(join(repoRoot, 'launch.mjs')) ? repoRoot : undefined;
  const sidecarResult = validateSidecarJson(sidecarJson, {
    targetDir,
    file: 'sidecar.json',
  });
  const hubResult = validateHubManifest(hubManifest, {
    packageVersion: typeof pkg?.version === 'string' ? pkg.version : undefined,
    file: 'hub-manifest.json',
  });

  const KNOWN_239_ROOT_SKEW_RE =
    /"(?:watch_files|watchFiles)" is not a recognized SidecarConfig field\.$/;
  const KNOWN_239_VIEW_SKEW_RE =
    /"(?:ui_config|uiConfig)\.views\[(\d+)\]\.(?:show_in_toolbar|showInToolbar|hide_floating_composer|hideFloatingComposer|tab_key_params|tabKeyParams)" is not a recognized SidecarUIView field\.$/;
  const sidecarViews = Array.isArray(sidecarJson?.ui_config?.views)
    ? sidecarJson.ui_config.views
    : Array.isArray(sidecarJson?.uiConfig?.views)
      ? sidecarJson.uiConfig.views
      : [];
  const errors = [...sidecarResult.errors, ...hubResult.errors];
  const warnings = [...sidecarResult.warnings, ...hubResult.warnings].map((w) => {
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
      file: 'sidecar.json',
      message: 'sidecar.json "agent_permissions.workspace_uris" must be empty ([]) in repository and release manifests.',
    });
  }
  if (typeof resolvedSidecarRaw === 'string' && hasMachineLocalPath(resolvedSidecarRaw)) {
    errors.push({
      ruleId: 'SIDECAR-DRIFT-04',
      severity: 'error',
      file: 'sidecar.json',
      message: 'sidecar.json must not contain machine-local path strings.',
    });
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
  logOut(`sidecar.json and hub-manifest.json are valid (${result.id} ${result.version})`);
}
