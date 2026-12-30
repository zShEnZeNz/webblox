#!/usr/bin/env node
'use strict';

// WebClient.wasm is over GitHub's 100 MB file limit, so the repository stores it
// gzipped as WebClient.wasm.gz. This restores the plain file when it is missing
// (the Node server and patch tools need it) and packs it again after changes.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const DEFAULT_DIR = path.join(__dirname, '..', 'public', 'engine');
const files = dir => ({
  wasm: path.join(dir, 'WebClient.wasm'),
  gz: path.join(dir, 'WebClient.wasm.gz'),
});

function ensureWasm(dir = DEFAULT_DIR) {
  const { wasm, gz } = files(dir);
  if (fs.existsSync(wasm)) return wasm;
  if (!fs.existsSync(gz)) {
    throw new Error(`WebClient.wasm is missing: ${wasm}. Restore WebClient.wasm.gz from the repository or run npm run update-engine.`);
  }
  fs.writeFileSync(wasm, zlib.gunzipSync(fs.readFileSync(gz)));
  return wasm;
}

function packWasm(dir = DEFAULT_DIR) {
  const { wasm, gz } = files(dir);
  const out = zlib.gzipSync(fs.readFileSync(wasm), { level: 9 });
  fs.writeFileSync(gz, out);
  return out.length;
}

function packIfStale(dir = DEFAULT_DIR) {
  const { wasm, gz } = files(dir);
  if (!fs.existsSync(wasm)) return false;
  if (fs.existsSync(gz)) {
    const source = fs.statSync(wasm);
    const packed = fs.statSync(gz);
    if (packed.size > 0 && packed.mtimeMs >= source.mtimeMs) return false;
  }
  packWasm(dir);
  return true;
}

module.exports = { ensureWasm, packWasm, packIfStale };

if (require.main === module) {
  const dir = process.env.WEBBLOX_ENGINE_DIR || DEFAULT_DIR;
  const { wasm, gz } = files(dir);
  if (process.argv.includes('--pack')) {
    if (!fs.existsSync(wasm)) {
      console.error('No WebClient.wasm to pack. Run npm run prep or place the file in public/engine first.');
      process.exit(1);
    }
    const bytes = packWasm(dir);
    console.log(`Wrote ${path.relative(process.cwd(), gz)} (${(bytes / 1048576).toFixed(2)} MB)`);
  } else {
    const had = fs.existsSync(wasm);
    ensureWasm(dir);
    console.log(had ? 'WebClient.wasm is present' : 'Restored WebClient.wasm from WebClient.wasm.gz');
  }
}
