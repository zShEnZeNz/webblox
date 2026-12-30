const fs = require('fs');
const path = require('path');
const fsindex = require('./fsindex');
const { ensureWasm, packIfStale } = require('./ensure-wasm');

const publicArg = process.argv.indexOf('--public');
const BASE = publicArg >= 0 ? path.resolve(process.argv[publicArg + 1]) : path.join(__dirname, '..', 'public');
const ENGINE_DIR = path.join(BASE, 'engine');
ensureWasm(ENGINE_DIR);

const files = new Map();
const byName = new Map();

function walk(dir, prefix) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) { walk(full, rel); continue; }
    if (!e.isFile()) continue;
    files.set(rel, { full, size: fs.statSync(full).size });
    const k = e.name.toLowerCase();
    if (!byName.has(k)) byName.set(k, new Set());
    byName.get(k).add(rel);
  }
}
walk(ENGINE_DIR, '');

function findBySuffix(rel) {
  const wanted = rel.split('/').filter(Boolean).map(s => s.toLowerCase());
  if (!wanted.length) return null;
  const candidates = byName.get(wanted[wanted.length - 1]);
  if (!candidates) return null;
  let best = null, bestScore = -1;
  for (const c of candidates) {
    const have = c.split('/').map(s => s.toLowerCase());
    let score = 0;
    while (score < have.length && score < wanted.length &&
           have[have.length - 1 - score] === wanted[wanted.length - 1 - score]) score++;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return (bestScore >= 2 || (bestScore >= 1 && candidates.size === 1)) ? best : null;
}

const served = rel => '/' + path.relative(BASE, files.get(rel).full).split(path.sep).join('/');

const routes = {};
for (const rel of files.keys()) routes[rel] = served(rel);

const fsFile = path.join(ENGINE_DIR, 'WebClient.fsindex.txt');
const metaFile = path.join(ENGINE_DIR, 'WebClient.metadata.json');
let kind;
let entries;
if (fs.existsSync(fsFile)) {
  kind = 'fsindex';
  entries = fsindex.parse(fs.readFileSync(fsFile));
} else if (fs.existsSync(metaFile)) {
  kind = 'metadata';
  entries = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
} else {
  throw new Error('engine has neither WebClient.fsindex.txt nor WebClient.metadata.json');
}

const lookup = rel => {
  const file = files.get(rel);
  if (file) return { rel, size: file.size };
  const alt = findBySuffix(rel);
  return alt ? { rel: alt, size: files.get(alt).size } : null;
};
const extra = [];
for (const [rel, file] of files) {
  if (!/^(content|ExtraContent|PlatformContent|shaders)\//i.test(rel)) continue;
  extra.push({ rel, size: file.size });
}
const result = fsindex.reconcile(entries, lookup, extra);
for (const [rel, target] of Object.entries(result.routes)) routes[rel] = served(target);

const genDir = path.join(BASE, 'gen');
fs.mkdirSync(genDir, { recursive: true });
fs.writeFileSync(path.join(genDir, 'WebClient.metadata.json'), JSON.stringify(result.entries));
if (kind === 'fsindex') {
  const encoded = fsindex.encode(result.entries);
  fs.writeFileSync(fsFile, encoded);
  fs.writeFileSync(path.join(genDir, 'WebClient.fsindex.txt'), encoded);
  routes['WebClient.fsindex.txt'] = '/gen/WebClient.fsindex.txt';
} else {
  routes['WebClient.metadata.json'] = '/gen/WebClient.metadata.json';
}
fs.writeFileSync(path.join(genDir, 'routes.json'), JSON.stringify(routes));
console.log(`routes: ${Object.keys(routes).length}, ${kind}: ${result.corrected} size(s) corrected, ${result.added} added, ${result.aliased} aliased`);
if (packIfStale(ENGINE_DIR)) console.log('engine/WebClient.wasm.gz updated');
