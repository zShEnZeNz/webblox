'use strict';

// WebClient.fsindex.txt replaced WebClient.metadata.json in the 0.751 web client.
// Format: "rbxfsindex 1\n" then one "<shared prefix bytes>\t<path suffix>\t<size>\n" line per file.
// Each path is the previous path with the last <shared> UTF-8 bytes replaced by the suffix.

const HEADER = 'rbxfsindex 1\n';
const HEADER_BYTES = Buffer.byteLength(HEADER);

function parse(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < HEADER_BYTES || buf.toString('latin1', 0, HEADER_BYTES) !== HEADER) {
    throw new Error('WebClient.fsindex.txt: unsupported header');
  }
  const entries = [];
  let at = HEADER_BYTES;
  let prev = Buffer.alloc(0);
  while (at < buf.length) {
    const first = buf.indexOf(0x09, at);
    if (first < 0) throw new Error('WebClient.fsindex.txt: truncated line');
    const sharedText = buf.toString('latin1', at, first);
    if (!/^[0-9]+$/.test(sharedText)) throw new Error('WebClient.fsindex.txt: malformed line');
    const shared = Number(sharedText);
    const second = buf.indexOf(0x09, first + 1);
    if (second < 0) throw new Error('WebClient.fsindex.txt: truncated line');
    const suffix = buf.subarray(first + 1, second);
    if (suffix.includes(10)) throw new Error('WebClient.fsindex.txt: malformed line');
    const end = buf.indexOf(10, second + 1);
    if (end < 0) throw new Error('WebClient.fsindex.txt: truncated line');
    const sizeText = buf.toString('latin1', second + 1, end);
    if (!/^[0-9]+$/.test(sizeText)) throw new Error('WebClient.fsindex.txt: malformed line');
    if (shared > prev.length) throw new Error('WebClient.fsindex.txt: malformed line');
    const full = Buffer.concat([prev.subarray(0, shared), suffix]);
    entries.push({ path: full.toString('utf8'), size: Number(sizeText) });
    prev = full;
    at = end + 1;
  }
  return entries;
}

function encode(entries) {
  const parts = [Buffer.from(HEADER, 'latin1')];
  let prev = Buffer.alloc(0);
  for (const entry of entries) {
    const path = String(entry.path || '');
    const size = Number(entry.size);
    if (!/^[0-9]+$/.test(String(size))) throw new Error(`fsindex size for ${path} is not a number`);
    const current = Buffer.from(path, 'utf8');
    if (current.includes(10) || current.includes(9)) throw new Error(`fsindex path contains a tab or newline: ${path}`);
    let shared = 0;
    const max = Math.min(prev.length, current.length);
    while (shared < max && prev[shared] === current[shared]) shared++;
    parts.push(Buffer.from(`${shared}\t`, 'latin1'), current.subarray(shared), Buffer.from(`\t${size}\n`, 'latin1'));
    prev = current;
  }
  return Buffer.concat(parts);
}

// Match the index against the files that are actually served:
// lookup(rel) returns { rel, size } for the file that answers for rel, or null when nothing matches.
// extra is a list of { rel, size } files on disk that the index does not list.
function reconcile(entries, lookup, extra = []) {
  const out = [];
  const routes = {};
  const known = new Set();
  let corrected = 0, aliased = 0, added = 0;
  for (const entry of entries) {
    const rel = String(entry.path || '').replace(/^\/+/, '');
    known.add(rel.toLowerCase());
    const hit = lookup(rel);
    if (hit) {
      if (hit.rel !== rel) {
        routes[rel] = hit.rel;
        aliased++;
      }
      if (hit.size !== entry.size) {
        corrected++;
        out.push({ path: entry.path, size: hit.size });
        continue;
      }
    }
    out.push({ path: entry.path, size: entry.size });
  }
  for (const file of extra) {
    if (known.has(file.rel.toLowerCase())) continue;
    known.add(file.rel.toLowerCase());
    out.push({ path: `/${file.rel}`, size: file.size });
    added++;
  }
  return { entries: out, routes, corrected, aliased, added };
}

module.exports = { parse, encode, reconcile, HEADER };
