const http = require('http');
const http2 = require('http2');
const https = require('https');
const zlib = require('zlib');
const dns = require('dns');
const net = require('net');
const { COOKIE_HOST } = require('./shared');

const agentOptions = { keepAlive: true, maxSockets: 64, maxFreeSockets: 32, scheduling: 'lifo' };
const agents = { 'http:': new http.Agent(agentOptions), 'https:': new https.Agent(agentOptions) };
const REDIRECT = new Set([301, 302, 303, 307, 308]);
const TIMEOUT_MS = 60 * 1000;
const MAX_HOPS = 5;
const CONNECT_TIMEOUT_MS = 8 * 1000;
const HEADER_TIMEOUT_MS = 8 * 1000;
const HEDGE_COUNT = 4;
const BAD_ADDRESS_MS = 2 * 60 * 1000;
const DNS_TTL_MS = 5 * 60 * 1000;
const DNS_TIMEOUT_MS = 3 * 1000;
const UNSENT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);

const USE_H2 = process.env.UPSTREAM_H2 !== '0';
const H2_STREAM_WINDOW = 16 * 1024 * 1024;
const H2_SESSION_WINDOW = 64 * 1024 * 1024;
const H2_SESSION_MEMORY_MB = 256;
const H2_RETRY_AFTER_MS = 5 * 60 * 1000;
const H2_SKIP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'host', 'http2-settings']);
const WARM_INTERVAL_MS = 30 * 1000;
const WARM_IDLE_LIMIT_MS = 10 * 60 * 1000;
const WARM_ORIGINS = [
  'games', 'thumbnails', 'catalog', 'avatar', 'friends', 'apis', 'users', 'assetdelivery', 'inventory', 'economy', 'contentdelivery',
].map(name => `https://${name}.roblox.com`).concat('https://fts.rbxcdn.com');

// Every *.roblox.com hostname is served by the same pool of Roblox edge servers, and the
// local DNS server sometimes returns only one of them. When that edge is down or
// overloaded (503 or a stalled connection) every Roblox request fails even though the
// other edges work. Collect edge addresses from public resolvers too and fail over.
const EDGE_HOST = /(^|\.)roblox\.com$/i;
const EDGE_KEY = 'roblox-edge';
const PUBLIC_DNS_SERVERS = ['1.1.1.1', '8.8.8.8'];
const DOH_ENDPOINTS = [
  { url: 'https://cloudflare-dns.com/dns-query', headers: { accept: 'application/dns-json' } },
  { url: 'https://dns.google/resolve', headers: {} },
];
const udpResolver = new dns.promises.Resolver({ timeout: DNS_TIMEOUT_MS, tries: 1 });
udpResolver.setServers(PUBLIC_DNS_SERVERS);

const addressCache = new Map();     // hostname -> { addresses, expires }
const addressLookups = new Map();   // hostname -> pending lookup
const preferredAddress = new Map(); // state key -> address that recently worked
const badAddress = new Map();       // address -> time when it is tried in normal order again
const h1Agents = new Map();         // protocol|address -> Agent
const sessions = new Map();         // origin|address -> pending HTTP/2 session
const h2Blocked = new Map();        // origin -> time when HTTP/2 may be tried again
let lastUsed = 0;

const stateKey = hostname => (EDGE_HOST.test(hostname) ? EDGE_KEY : hostname);
const isBadAddress = address => Boolean(address) && (badAddress.get(address) || 0) > Date.now();

function markBadAddress(address) {
  if (!address) return;
  badAddress.set(address, Date.now() + BAD_ADDRESS_MS);
  for (const [key, preferred] of preferredAddress) if (preferred === address) preferredAddress.delete(key);
}

function markGoodAddress(hostname, address) {
  if (!address) return;
  preferredAddress.set(stateKey(hostname), address);
  badAddress.delete(address);
}

function deadline(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out`)), ms); }),
  ]);
}

async function systemAddresses(hostname) {
  try {
    const list = await deadline(dns.promises.lookup(hostname, { all: true, family: 4 }), DNS_TIMEOUT_MS, 'dns lookup');
    return list.map(item => item.address);
  } catch {
    return [];
  }
}

async function publicAddresses(hostname) {
  const found = [];
  const queries = DOH_ENDPOINTS.map(({ url, headers }) => (async () => {
    try {
      const res = await fetch(`${url}?name=${encodeURIComponent(hostname)}&type=A`, { headers, signal: AbortSignal.timeout(DNS_TIMEOUT_MS) });
      if (!res.ok) return;
      const body = await res.json();
      for (const answer of body.Answer || []) if (answer.type === 1 && net.isIPv4(answer.data)) found.push(answer.data);
    } catch {}
  })());
  queries.push((async () => {
    try {
      const list = await deadline(udpResolver.resolve4(hostname), DNS_TIMEOUT_MS, 'dns resolve');
      for (const ip of list) if (net.isIPv4(ip)) found.push(ip);
    } catch {}
  })());
  await Promise.all(queries);
  return found;
}

function resolveAddresses(hostname) {
  const cached = addressCache.get(hostname);
  if (cached && cached.expires > Date.now()) return Promise.resolve(cached.addresses);
  const pending = addressLookups.get(hostname);
  if (pending) return pending;
  const lookup = (async () => {
    const [local, extra] = await Promise.all([
      systemAddresses(hostname),
      EDGE_HOST.test(hostname) ? publicAddresses(hostname) : Promise.resolve([]),
    ]);
    const addresses = [];
    const add = ip => { if (net.isIPv4(ip) && !addresses.includes(ip)) addresses.push(ip); };
    // Public resolvers drop a failed edge sooner than ISP resolvers, so try them first.
    extra.forEach(add);
    local.forEach(add);
    if (addresses.length) addressCache.set(hostname, { addresses, expires: Date.now() + DNS_TTL_MS });
    return addresses;
  })();
  addressLookups.set(hostname, lookup);
  lookup.then(() => addressLookups.delete(hostname), () => addressLookups.delete(hostname));
  return lookup;
}

function candidateAddresses(hostname, addresses) {
  const preferred = preferredAddress.get(stateKey(hostname));
  const first = preferred && addresses.includes(preferred) ? [preferred] : [];
  return first
    .concat(addresses.filter(ip => ip !== preferred && !isBadAddress(ip)))
    .concat(addresses.filter(ip => ip !== preferred && isBadAddress(ip)));
}

function forcedLookup(address) {
  return (hostname, options, callback) => {
    if (typeof options === 'function') { callback = options; options = {}; }
    if (options && options.all) return callback(null, [{ address, family: 4 }]);
    return callback(null, address, 4);
  };
}

function agentFor(protocol, address) {
  if (!address) return agents[protocol];
  const key = `${protocol}|${address}`;
  let agent = h1Agents.get(key);
  if (!agent) {
    agent = protocol === 'https:' ? new https.Agent(agentOptions) : new http.Agent(agentOptions);
    h1Agents.set(key, agent);
  }
  return agent;
}

function h2Session(origin, address) {
  const key = `${origin}|${address || ''}`;
  const known = sessions.get(key);
  if (known) return known;
  const pending = new Promise((resolve, reject) => {
    let done = false;
    let connected = false;
    let timer = null;
    const forget = () => { if (sessions.get(key) === pending) sessions.delete(key); };
    const succeed = session => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(session);
    };
    const fail = err => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      forget();
      if (!connected) err.unsent = true;
      reject(err);
    };
    const options = {
      settings: { enablePush: false, initialWindowSize: H2_STREAM_WINDOW },
      maxSessionMemory: H2_SESSION_MEMORY_MB,
    };
    if (address) options.lookup = forcedLookup(address);
    const session = http2.connect(origin, options);
    timer = setTimeout(() => {
      const err = new Error(`upstream connect timeout after ${CONNECT_TIMEOUT_MS} ms`);
      err.timeout = true;
      fail(err);
      try { session.destroy(); } catch {}
    }, CONNECT_TIMEOUT_MS);
    session.on('error', fail);
    session.on('goaway', forget);
    session.on('close', () => {
      if (connected) forget();
      else fail(new Error('upstream session closed before connect'));
    });
    session.once('connect', () => {
      connected = true;
      session.setLocalWindowSize(H2_SESSION_WINDOW);
      session.unref();
      succeed(session);
    });
  });
  pending.catch(() => {});
  sessions.set(key, pending);
  return pending;
}

function h2Once(session, url, method, headers, body, headerTimeout = HEADER_TIMEOUT_MS, cancel = null) {
  return new Promise((resolve, reject) => {
    const out = { ':method': method, ':scheme': 'https', ':authority': url.host, ':path': url.pathname + url.search };
    for (const [name, value] of Object.entries(headers)) {
      const key = name.toLowerCase();
      if (value !== undefined && !H2_SKIP_HEADERS.has(key)) out[key] = value;
    }
    const stream = session.request(out, { endStream: !body });
    if (cancel) cancel.add(() => { try { stream.close(); } catch {} });
    const chunks = [];
    let size = 0;
    let answer = null;
    let done = false;
    let headerTimer = null;
    const succeed = value => {
      if (done) return;
      done = true;
      clearTimeout(headerTimer);
      resolve(value);
    };
    const fail = err => {
      if (done) return;
      done = true;
      clearTimeout(headerTimer);
      reject(err);
    };
    headerTimer = setTimeout(() => {
      const err = new Error(`upstream headers timeout after ${headerTimeout} ms`);
      err.unanswered = true;
      err.timeout = true;
      try { stream.destroy(); } catch {}
      fail(err);
    }, headerTimeout);
    stream.on('response', responseHeaders => {
      clearTimeout(headerTimer);
      const { ':status': status, ...rest } = responseHeaders;
      answer = { status, headers: rest };
    });
    stream.on('data', chunk => {
      chunks.push(chunk);
      size += chunk.length;
    });
    stream.on('end', () => {
      if (answer) succeed({ ...answer, body: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size) });
    });
    stream.on('error', err => {
      if (err.unanswered === undefined) err.unanswered = !answer;
      fail(err);
    });
    stream.on('close', () => {
      if (answer && stream.readableEnded) return;
      const err = new Error(`upstream stream closed (${stream.rstCode})`);
      err.unanswered = !answer;
      err.refused = stream.rstCode === http2.constants.NGHTTP2_REFUSED_STREAM;
      fail(err);
    });
    stream.setTimeout(TIMEOUT_MS, () => stream.destroy(new Error(`upstream timeout after ${TIMEOUT_MS} ms`)));
    if (body) stream.end(body);
  });
}

function h1Once(url, method, headers, body, address, headerTimeout = HEADER_TIMEOUT_MS, cancel = null) {
  return new Promise((resolve, reject) => {
    const lib = url.protocol === 'https:' ? https : http;
    const options = { method, headers, agent: agentFor(url.protocol, address) };
    if (address) options.lookup = forcedLookup(address);
    let headerTimer = null;
    let response = null;
    let done = false;
    const succeed = value => {
      if (done) return;
      done = true;
      clearTimeout(headerTimer);
      resolve(value);
    };
    const fail = err => {
      if (done) return;
      done = true;
      clearTimeout(headerTimer);
      reject(err);
    };
    const req = lib.request(url, options, res => {
      clearTimeout(headerTimer);
      response = res;
      const chunks = [];
      let size = 0;
      res.on('data', chunk => {
        chunks.push(chunk);
        size += chunk.length;
      });
      res.on('end', () => succeed({
        status: res.statusCode,
        headers: res.headers,
        body: chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, size),
      }));
      res.on('error', fail);
    });
    headerTimer = setTimeout(() => {
      const err = new Error(`upstream headers timeout after ${headerTimeout} ms`);
      err.unanswered = true;
      err.timeout = true;
      if (!response && (!req.socket || req.socket.connecting)) err.unsent = true;
      try { req.destroy(); } catch {}
      fail(err);
    }, headerTimeout);
    req.setTimeout(TIMEOUT_MS, () => req.destroy(new Error(`upstream timeout after ${TIMEOUT_MS} ms`)));
    req.on('error', err => {
      if (err.unanswered === undefined) err.unanswered = !response;
      if (!response && (UNSENT_CODES.has(err.code) || (req.socket && req.socket.connecting))) err.unsent = true;
      fail(err);
    });
    if (cancel) cancel.add(() => { try { req.destroy(); } catch {} });
    req.end(body);
  });
}

async function attempt(url, method, headers, body, address, headerTimeout = HEADER_TIMEOUT_MS, cancel = null) {
  const origin = url.origin;
  if (!USE_H2 || url.protocol !== 'https:' || h2Blocked.get(origin) > Date.now()) return h1Once(url, method, headers, body, address, headerTimeout, cancel);
  let session;
  try {
    session = await h2Session(origin, address);
  } catch (err) {
    // A connect timeout means the address itself is unreachable, so try another address
    // instead of retrying it. Other HTTP/2 failures may be a host without h2 support.
    if (err.timeout) throw err;
    let res;
    try {
      res = await h1Once(url, method, headers, body, address, headerTimeout, cancel);
    } catch {
      throw err;
    }
    h2Blocked.set(origin, Date.now() + H2_RETRY_AFTER_MS);
    return res;
  }
  try {
    return await h2Once(session, url, method, headers, body, headerTimeout, cancel);
  } catch (err) {
    // A header timeout means this edge is not answering; try another address instead
    // of waiting on the same one again over HTTP/1.1.
    if (err.timeout) throw err;
    const idempotent = method === 'GET' || method === 'HEAD';
    const unsent = err.refused || err.code === 'ERR_HTTP2_INVALID_SESSION' || err.code === 'ERR_HTTP2_GOAWAY_SESSION';
    if (!unsent && !(idempotent && err.unanswered)) throw err;
    return h1Once(url, method, headers, body, address, headerTimeout, cancel);
  }
}

function makeCancel() {
  const cancels = [];
  return {
    add(fn) { cancels.push(fn); },
    cancel() {
      for (const fn of cancels.splice(0)) {
        try { fn(); } catch {}
      }
    },
  };
}

// Race read-only requests against several edges at once while no working edge is known,
// so one dead edge does not hold up the request. The first edge that answers wins.
function hedgeAttempt(url, method, headers, body, hostname, candidates) {
  const racers = candidates.slice(0, HEDGE_COUNT);
  const cancel = makeCancel();
  return new Promise((resolve, reject) => {
    let pending = racers.length;
    let settled = false;
    let lastError = null;
    let lastResponse = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      cancel.cancel();
      fn(value);
    };
    const miss = () => {
      pending--;
      if (pending > 0 || settled) return;
      if (lastResponse) finish(resolve, lastResponse);
      else finish(reject, lastError || new Error(`upstream request failed: ${hostname}`));
    };
    for (const address of racers) {
      attempt(url, method, headers, body, address, HEADER_TIMEOUT_MS, cancel).then(res => {
        if (settled) return;
        if (res.status === 503) {
          markBadAddress(address);
          lastResponse = res;
          miss();
          return;
        }
        markGoodAddress(hostname, address);
        finish(resolve, res);
      }, err => {
        if (settled) return;
        markBadAddress(address);
        lastError = err;
        miss();
      });
    }
  });
}

async function once(url, method, headers, body) {
  noteUse();
  const hostname = url.hostname;
  let addresses = [];
  if (!net.isIP(hostname)) {
    try { addresses = await resolveAddresses(hostname); } catch { addresses = []; }
  }
  const candidates = addresses.length ? candidateAddresses(hostname, addresses) : [null];
  const idempotent = method === 'GET' || method === 'HEAD';
  let lastError = null;
  let lastResponse = null;
  for (let i = 0; i < candidates.length; i++) {
    const address = candidates[i];
    const more = i < candidates.length - 1;
    const known = Boolean(address) && preferredAddress.get(stateKey(hostname)) === address;
    if (idempotent && !known && more) {
      try {
        return await hedgeAttempt(url, method, headers, body, hostname, candidates.slice(i));
      } catch (err) {
        if (addresses.length) addressCache.delete(hostname);
        throw err;
      }
    }
    // Probe an untried edge quickly, but allow the same slow responses as before on an edge that already worked.
    const headerTimeout = known ? TIMEOUT_MS : HEADER_TIMEOUT_MS;
    try {
      const res = await attempt(url, method, headers, body, address, headerTimeout);
      if (res.status === 503) {
        // This edge is up but temporarily unavailable; another edge may serve the request.
        markBadAddress(address);
        lastResponse = res;
        if (more) continue;
        return res;
      }
      markGoodAddress(hostname, address);
      return res;
    } catch (err) {
      markBadAddress(address);
      lastError = err;
      // Only repeat a request that may have reached Roblox when it is safe to do so:
      // GET/HEAD, or a request that failed before anything was sent.
      if (!more || (!idempotent && !err.unsent)) break;
    }
  }
  if (lastResponse) return lastResponse;
  if (addresses.length) addressCache.delete(hostname);
  throw lastError || new Error(`upstream request failed: ${hostname}`);
}

function noteUse() {
  const now = Date.now();
  if (USE_H2 && now - lastUsed > WARM_IDLE_LIMIT_MS) warm();
  lastUsed = now;
}

async function warmOrigin(origin) {
  try {
    const { hostname } = new URL(origin);
    const addresses = await resolveAddresses(hostname);
    for (const address of candidateAddresses(hostname, addresses)) {
      if (isBadAddress(address)) continue;
      try {
        await h2Session(origin, address);
        return;
      } catch {
        markBadAddress(address);
      }
    }
  } catch {}
}

function warm() {
  for (const origin of WARM_ORIGINS) warmOrigin(origin);
}

function startWarming() {
  if (!USE_H2) return;
  lastUsed = Date.now();
  warm();
  setInterval(() => {
    if (Date.now() - lastUsed > WARM_IDLE_LIMIT_MS) return;
    warm();
    for (const pending of sessions.values()) {
      pending.then(session => {
        if (!session.destroyed && !session.closed) session.ping(() => {});
      }).catch(() => {});
    }
  }, WARM_INTERVAL_MS).unref();
}

async function request(target, { method = 'GET', headers = {}, body } = {}) {
  let url = typeof target === 'string' ? new URL(target) : target;
  const out = { ...headers, 'accept-encoding': 'gzip, br' };
  const cookies = [];
  for (let hop = 0; ; hop++) {
    if (body && body.length) out['content-length'] = String(body.length);
    else delete out['content-length'];
    const res = await once(url, method, out, body && body.length ? body : undefined);
    const set = res.headers['set-cookie'];
    if (set && COOKIE_HOST.test(url.hostname)) cookies.push(...set);
    if (!REDIRECT.has(res.status) || !res.headers.location || hop >= MAX_HOPS) return { ...res, url, cookies };
    url = new URL(res.headers.location, url);
    if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
      method = 'GET';
      body = undefined;
      delete out['content-type'];
    }
    if (!COOKIE_HOST.test(url.hostname)) delete out.cookie;
  }
}

const DECODERS = {
  gzip: zlib.gunzip,
  'x-gzip': zlib.gunzip,
  deflate: zlib.inflate,
  br: zlib.brotliDecompress,
};

function contentEncoding(headers) {
  const value = String(headers['content-encoding'] || '').trim().toLowerCase();
  return value && value !== 'identity' ? value : '';
}

function decode(body, encoding) {
  const decoder = DECODERS[encoding];
  if (!encoding || !decoder) return Promise.resolve(body);
  return new Promise((resolve, reject) => decoder(body, (err, out) => (err ? reject(err) : resolve(out))));
}

function accepts(req, encoding) {
  if (!encoding) return true;
  for (const part of String(req.headers['accept-encoding'] || '').toLowerCase().split(',')) {
    const [name, ...params] = part.split(';').map(s => s.trim());
    if (name !== encoding && name !== '*') continue;
    const q = params.find(p => p.startsWith('q='));
    return !q || Number(q.slice(2)) > 0;
  }
  return false;
}

module.exports = { request, decode, contentEncoding, accepts, startWarming };
