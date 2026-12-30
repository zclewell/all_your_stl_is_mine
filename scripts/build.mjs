#!/usr/bin/env node
// scripts/build.mjs
// Zero-dependency builder assembling self-contained WebExtension bundles for
// Chrome, Firefox, and Safari from the isolated core + shared UI + target adapters.

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');

const VALID_TARGETS = ['chrome', 'firefox', 'safari'];

const CONTENT_SCRIPT_SOURCES = [
  'packages/core/src/formats.js',
  'packages/core/src/headers.js',
  'packages/core/src/metadata.js',
  'packages/core/src/viewport.js',
  'packages/adapters/webextension/api.js',
  'packages/extension-ui/content/viewport-overlay.js'
];

function copyDirContents(srcDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirContents(srcPath, destPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function listJsFiles(dir, ignoreDirs = new Set()) {
  const results = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!ignoreDirs.has(entry.name)) {
        results.push(...listJsFiles(fullPath, ignoreDirs));
      }
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      results.push(fullPath);
    }
  }
  return results;
}

/**
 * Strips static ESM `import` declarations and `export` prefixes so our small set of
 * pure, zero-dependency modules can be wrapped into a classic IIFE content script
 * compatible with Chrome, Firefox, and Safari without requiring web_accessible_resources.
 */
function stripEsmSyntax(source) {
  return source
    // Remove multi-line or single-line static import statements
    .replace(/^import\s+[\s\S]*?from\s+['"][^'"]+['"];?\s*$/gm, '')
    // Convert `export const/let/var/function/async function/class` to plain declarations
    .replace(/^export\s+(?=(?:const|let|var|function|async\s+function|class)\b)/gm, '');
}

function buildContentScriptBundle() {
  const sections = [
    '// Auto-generated cross-browser content script bundle (IIFE).',
    '(function () {',
    '  "use strict";'
  ];

  for (const relPath of CONTENT_SCRIPT_SOURCES) {
    const absPath = path.join(ROOT, relPath);
    const raw = fs.readFileSync(absPath, 'utf8');
    const stripped = stripEsmSyntax(raw);
    sections.push(`\n  // --- ${relPath} ---\n${stripped}`);
  }

  sections.push('\n})();\n');
  const bundled = sections.join('\n');

  // Verify classic-script JS syntax immediately via V8 parser
  new vm.Script(bundled, { filename: 'content-script.js' });
  return bundled;
}

function validateBundle(target, outDir) {
  const manifestPath = path.join(outDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  const requiredFiles = [];
  if (manifest.background?.service_worker) {
    requiredFiles.push(manifest.background.service_worker);
  }
  if (Array.isArray(manifest.background?.scripts)) {
    requiredFiles.push(...manifest.background.scripts);
  }
  if (Array.isArray(manifest.content_scripts)) {
    for (const cs of manifest.content_scripts) {
      if (Array.isArray(cs.js)) requiredFiles.push(...cs.js);
      if (Array.isArray(cs.css)) requiredFiles.push(...cs.css);
    }
  }
  if (manifest.action?.default_popup) {
    requiredFiles.push(manifest.action.default_popup);
  }
  if (manifest.action?.default_icon) {
    requiredFiles.push(...Object.values(manifest.action.default_icon));
  }
  if (manifest.icons) {
    requiredFiles.push(...Object.values(manifest.icons));
  }

  for (const rel of requiredFiles) {
    const abs = path.join(outDir, rel);
    if (!fs.existsSync(abs)) {
      throw new Error(`[${target}] Manifest references missing file: ${rel}`);
    }
  }

  // Verify every static ESM import resolves inside outDir (skip classic content-script.js and vendor lib/)
  const jsFiles = listJsFiles(outDir, new Set(['lib']));
  const importRegex = /(?:import|export)\s+(?:[^'"]+\s+from\s+)?['"](\.[^'"]+)['"]/g;

  for (const jsFile of jsFiles) {
    if (path.basename(jsFile) === 'content-script.js') {
      const src = fs.readFileSync(jsFile, 'utf8');
      new vm.Script(src, { filename: `${target}/content-script.js` });
      continue;
    }
    const source = fs.readFileSync(jsFile, 'utf8');
    let match;
    while ((match = importRegex.exec(source)) !== null) {
      const specifier = match[1];
      const resolved = path.resolve(path.dirname(jsFile), specifier);
      if (!resolved.startsWith(outDir)) {
        throw new Error(
          `[${target}] Import escapes bundle root in ${path.relative(outDir, jsFile)}: ${specifier}`
        );
      }
      if (!fs.existsSync(resolved)) {
        throw new Error(
          `[${target}] Unresolved import in ${path.relative(outDir, jsFile)}: ${specifier}`
        );
      }
    }
  }

  // Verify WASM geometry binary exists and starts with valid WebAssembly magic (\0asm)
  const wasmPath = path.join(outDir, 'wasm', 'geometry.wasm');
  if (!fs.existsSync(wasmPath)) {
    throw new Error(`[${target}] Missing compiled WebAssembly binary: wasm/geometry.wasm`);
  }
  const wasmHeader = fs.readFileSync(wasmPath).subarray(0, 4);
  if (
    wasmHeader[0] !== 0x00 ||
    wasmHeader[1] !== 0x61 ||
    wasmHeader[2] !== 0x73 ||
    wasmHeader[3] !== 0x6d
  ) {
    throw new Error(`[${target}] Invalid WebAssembly binary header in wasm/geometry.wasm`);
  }

  return { target, version: manifest.version, jsCount: jsFiles.length };
}

export function buildTarget(target) {
  if (!VALID_TARGETS.includes(target)) {
    throw new Error(`Unknown build target "${target}". Valid targets: ${VALID_TARGETS.join(', ')}`);
  }

  const outDir = path.join(DIST, target);
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  // 1. Isolated platform-agnostic core
  copyDirContents(path.join(ROOT, 'packages/core/src'), path.join(outDir, 'core'));

  // 2. Shared WebExtension adapter bridge
  copyDirContents(path.join(ROOT, 'packages/adapters/webextension'), path.join(outDir, 'adapter'));

  // 3. Lazy-loaded WebAssembly geometry engine (only loaded in preview Web Worker)
  const wasmOutDir = path.join(outDir, 'wasm');
  fs.mkdirSync(wasmOutDir, { recursive: true });
  fs.copyFileSync(
    path.join(ROOT, 'packages/wasm-geometry/src/index.js'),
    path.join(wasmOutDir, 'index.js')
  );
  fs.copyFileSync(
    path.join(ROOT, 'packages/wasm-geometry/src/zip-3mf.js'),
    path.join(wasmOutDir, 'zip-3mf.js')
  );
  fs.copyFileSync(
    path.join(ROOT, 'packages/wasm-geometry/dist/geometry.wasm'),
    path.join(wasmOutDir, 'geometry.wasm')
  );

  // 4. Shared UI (popup, preview, worker, vendor Three.js libs, PNG icons)
  copyDirContents(path.join(ROOT, 'packages/extension-ui/popup'), outDir);
  copyDirContents(path.join(ROOT, 'packages/extension-ui/preview'), outDir);
  copyDirContents(path.join(ROOT, 'packages/extension-ui/lib'), path.join(outDir, 'lib'));
  copyDirContents(path.join(ROOT, 'packages/extension-ui/assets'), path.join(outDir, 'assets'));

  // 5. Cross-browser classic IIFE content script for in-viewport 3D download overlay
  fs.writeFileSync(path.join(outDir, 'content-script.js'), buildContentScriptBundle(), 'utf8');

  // 6. Browser-specific manifest and background entrypoint
  copyDirContents(path.join(ROOT, `packages/adapters/${target}`), outDir);

  return validateBundle(target, outDir);
}

const isDirectCli = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isDirectCli) {
  const requested = process.argv.slice(2);
  const targets = requested.length > 0 ? requested : VALID_TARGETS;

  for (const target of targets) {
    const info = buildTarget(target);
    console.log(
      `Built dist/${info.target} (v${info.version}, ${info.jsCount} JS files verified)`
    );
  }
}
