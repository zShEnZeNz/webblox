#!/usr/bin/env node
'use strict';

// Build the static site for GitHub Pages into dist/.
// public/ is copied as-is, except the uncompressed engine binary: the service
// worker streams that from WebClient.wasm.gz, which keeps every file well under
// GitHub's 100 MB limit. The workflow in .github/workflows/pages.yml uploads dist/.

const fs = require('fs');
const path = require('path');
const { packIfStale } = require('./ensure-wasm');

const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const DIST_DIR = path.join(ROOT, 'dist');
const ENGINE_DIR = path.join(PUBLIC_DIR, 'engine');
const WASM = path.join(ENGINE_DIR, 'WebClient.wasm');
const WASM_GZ = path.join(ENGINE_DIR, 'WebClient.wasm.gz');
const LIMIT = 100 * 1024 * 1024;

function copyDir(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      copyDir(src, dst);
      continue;
    }
    if (!entry.isFile()) continue;
    if (src === WASM && fs.existsSync(WASM_GZ)) continue;
    fs.copyFileSync(src, dst);
  }
}

if (!fs.existsSync(WASM) && !fs.existsSync(WASM_GZ)) {
  console.error('Missing public/engine/WebClient.wasm and public/engine/WebClient.wasm.gz');
  process.exit(1);
}
if (packIfStale(ENGINE_DIR)) console.log('Updated public/engine/WebClient.wasm.gz');

fs.rmSync(DIST_DIR, { recursive: true, force: true });
copyDir(PUBLIC_DIR, DIST_DIR);
fs.writeFileSync(path.join(DIST_DIR, '.nojekyll'), '');

const stats = { files: 0, bytes: 0, largest: ['', 0] };
(function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full);
      continue;
    }
    if (!entry.isFile()) continue;
    const size = fs.statSync(full).size;
    stats.files++;
    stats.bytes += size;
    if (size > stats.largest[1]) stats.largest = [path.relative(DIST_DIR, full).split(path.sep).join('/'), size];
  }
})(DIST_DIR);

console.log(`dist: ${stats.files} files, ${(stats.bytes / 1048576).toFixed(1)} MB; largest ${stats.largest[0]} ${(stats.largest[1] / 1048576).toFixed(1)} MB`);
if (stats.largest[1] >= LIMIT) {
  console.error(`dist/${stats.largest[0]} is at least 100 MB, which GitHub rejects in a repository. Keep it compressed and served through the service worker.`);
  process.exit(1);
}
