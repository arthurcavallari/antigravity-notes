/**
 * @fileoverview Self-healing standalone & Hangar launcher for Antigravity Notes.
 */

import { createHash, timingSafeEqual } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_PATH = realpathSync(fileURLToPath(import.meta.url));
const MODULE_DIR = dirname(MODULE_PATH);
const DEFAULT_PORT = 52325;

const isMain = (() => {
  try {
    return !process.execArgv.includes('--test') && realpathSync(resolve(process.argv[1] || '')) === MODULE_PATH;
  } catch {
    return false;
  }
})();

export const LAUNCHER_CONFIG = Object.freeze({
  sidecarId: 'notes',
  sidecarName: 'Notes',
  title: 'Notes',
  sidecarDir: MODULE_DIR,
  repoRoot: MODULE_DIR,
  entryScript: 'server.mjs',
  targetPath: join(MODULE_DIR, 'server.mjs'),
  port: DEFAULT_PORT,
  healthPath: '/_sidecar/health',
  requiredPaths: [
    join(MODULE_DIR, 'node_modules', 'antigravity-sidecar-kit', 'package.json'),
    join(MODULE_DIR, 'ui', 'index.html'),
  ],
  remediationCommand: 'npm install && npm run setup',
  registerSignalHandlers: true,
});

export async function startNotesLauncher(overrides = {}) {
  const run = overrides.runLauncher || (await import('antigravity-sidecar-kit/launcher')).runSidecarLauncher;
  const env = overrides.env || process.env;
  const rawEnvId = typeof env?.ANTIGRAVITY_SIDECAR_ID === 'string' ? env.ANTIGRAVITY_SIDECAR_ID.trim() : '';
  const envSidecarId =
    rawEnvId === LAUNCHER_CONFIG.sidecarId ||
    (!rawEnvId.includes('..') && /^[a-z0-9][a-z0-9._-]*\/notes$/i.test(rawEnvId))
      ? rawEnvId
      : '';
  const sidecarId = overrides.sidecarId || envSidecarId || LAUNCHER_CONFIG.sidecarId;
  const port = Number(overrides.port || env.ANTIGRAVITY_SIDECAR_WEB_PORT || LAUNCHER_CONFIG.port);
  return run({
    ...LAUNCHER_CONFIG,
    ...overrides,
    sidecarId,
    port,
    env: {
      ...env,
      ANTIGRAVITY_SIDECAR_WEB_PORT: String(port),
    },
  });
}

function escapeFallbackHtml(str) {
  return String(str || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function tokensMatchSafe(provided, expected) {
  if (!provided || !expected) {
    return false;
  }
  const a = Buffer.from(String(provided), 'utf8');
  const b = Buffer.from(String(expected), 'utf8');
  const digestA = createHash('sha256').update(a).digest();
  const digestB = createHash('sha256').update(b).digest();
  return timingSafeEqual(digestA, digestB) && a.byteLength === b.byteLength;
}

export function serveMissingKitFallback(port, rawOptions = {}) {
  const opts = rawOptions && typeof rawOptions === 'object' ? rawOptions : {};
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const onRetryExit = typeof opts.onRetryExit === 'function' ? opts.onRetryExit : () => process.exit(1);
  const allowedOriginRe = /^(?:https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?|plugin:\/\/[a-z0-9][a-z0-9._-]*)$/i;
  const retryScript = [
    "const btn = document.getElementById('retry-btn');",
    "btn.addEventListener('click', () => {",
    '  const cfg = window.__ANTIGRAVITY_SIDECAR_CONFIG__;',
    "  const rawSearch = (typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__) || location.search || '';",
    "  const search = rawSearch && rawSearch.charAt(0) !== '?' ? '?' + rawSearch : rawSearch;",
    "  const tok = (cfg && cfg.token) || new URLSearchParams(search).get('token') || '';",
    "  const hdrs = tok ? { 'X-Sidecar-Token': tok } : {};",
    "  const isBlob = location.protocol === 'blob:' || /^blob:/i.test(String(location.href || ''));",
    "  const hasSidecarFetch = Boolean(window.sidecar && typeof window.sidecar.fetch === 'function');",
    '  const doFetch = hasSidecarFetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;',
    "  const retryUrl = !hasSidecarFetch && isBlob && cfg && typeof cfg.origin === 'string' && cfg.origin ? cfg.origin.replace(/\\/+$/, '') + '/__launcher/retry' + search : '/__launcher/retry' + search;",
    "  doFetch(retryUrl, { method: 'POST', headers: hdrs })",
    '    .then((res) => {',
    '      if (!res || !res.ok) return;',
    '      setTimeout(() => {',
    '        if (isBlob) {',
    "          if (window.sidecar && typeof window.sidecar.reload === 'function') {",
    '            window.sidecar.reload();',
    '            return;',
    '          }',
    "          var nextPath = '';",
    '          try {',
    "            if (typeof Request === 'function') nextPath = new Request('./' + search).url;",
    '          } catch (e) {}',
    "          if (!nextPath && cfg && typeof cfg.origin === 'string' && cfg.origin) {",
    "            nextPath = cfg.origin.replace(/\\/+$/, '') + '/' + search;",
    '          }',
    '          if (/^https?:\\/\\//i.test(nextPath) && window.parent && window.parent !== window) {',
    "            window.parent.postMessage({ type: 'URL_CHANGED', path: nextPath }, '*');",
    '            return;',
    '          }',
    '        }',
    '        location.reload();',
    '      }, 800);',
    '    })',
    '    .catch(() => {});',
    '});',
  ].join('\n');
  const pageHtml = [
    '<!doctype html><html><body style="font-family:system-ui;padding:24px">',
    '<h1>Notes dependencies missing</h1>',
    `<p>Run <code>npm install &amp;&amp; npm run setup</code> in <code>${escapeFallbackHtml(MODULE_DIR)}</code>, then click Retry.</p>`,
    '<button id="retry-btn" type="button">Retry</button>',
    `<script>\n${retryScript}\n</script>`,
    '</body></html>',
  ].join('\n');

  const srv = createServer((req, res) => {
    if (req.method === 'POST' && req.url?.startsWith('/__launcher/retry')) {
      if (req.headers.origin && !allowedOriginRe.test(req.headers.origin)) {
        res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end('{"error":"Forbidden origin"}');
        return;
      }
      const expectedTok = env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
      if (expectedTok) {
        const reqTok = req.headers['x-sidecar-token'] || new URL(req.url, 'http://127.0.0.1').searchParams.get('token');
        if (!tokensMatchSafe(reqTok, expectedTok)) {
          res.writeHead(401, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end('{"error":"Unauthorized"}');
          return;
        }
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', Connection: 'close' });
      res.end('{"ok":true}');
      srv.close(() => onRetryExit());
      srv.closeIdleConnections?.();
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(pageHtml);
  });
  srv.on('error', (listenErr) => {
    console.error('[notes] Fallback launcher server failed:', listenErr?.message || listenErr);
    onRetryExit();
  });
  srv.listen(port, '127.0.0.1');
  return srv;
}

export async function runNotesLauncherMain(overrides = {}) {
  const exitFn = overrides.exitFn || process.exit;
  const env = overrides.env || process.env;
  try {
    const exitCode = (await startNotesLauncher(overrides)) ?? 0;
    exitFn(exitCode);
    return exitCode;
  } catch (err) {
    const port = Number(overrides.port || env.ANTIGRAVITY_SIDECAR_WEB_PORT || LAUNCHER_CONFIG.port);
    const hasKitLauncher = existsSync(join(MODULE_DIR, 'node_modules', 'antigravity-sidecar-kit', 'lib', 'launcher.mjs'));
    if (!port || hasKitLauncher) {
      console.error('[notes] Launcher failed:', err?.message || err);
      exitFn(1);
      return 1;
    }
    return serveMissingKitFallback(port, { env, onRetryExit: () => exitFn(1) });
  }
}

if (isMain) {
  await runNotesLauncherMain();
}
