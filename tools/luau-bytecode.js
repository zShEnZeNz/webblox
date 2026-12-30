const ROBLOX_PREFIX = Buffer.from('527a104a5b3209e0', 'hex');
const ROBLOX_TRAILER = Buffer.from('d066c6d3e10d461e30066c5e84906662a07ed1a7e2a2acd2', 'hex');
const ROBLOX_VERSION = 14;
const OPCODE_KEY = 227;
// Opcodes that are followed by a 32-bit auxiliary word (Luau Bytecode.h v14 order).
const AUX_OPS = new Set([7, 8, 12, 15, 16, 20, 27, 28, 29, 30, 31, 32, 53, 55, 58, 60, 66, 74, 75, 77, 78, 79, 80, 83, 84, 85, 86, 87, 88, 90, 91, 93, 94]);
const MAX_ROBLOX_OP = 89;

function readVarint(buf, at) {
  let result = 0;
  let scale = 1;
  for (;;) {
    const byte = buf[at++];
    result += (byte & 0x7f) * scale;
    scale *= 128;
    if (byte < 0x80) return [result, at];
  }
}

function writeVarint(value) {
  const out = [];
  let x = value;
  do {
    let byte = x & 0x7f;
    x >>= 7;
    if (x) byte |= 0x80;
    out.push(byte);
  } while (x);
  return Buffer.from(out);
}

function layout(buf) {
  let o = 0;
  const u8 = () => buf[o++];
  const varint = () => {
    const [value, next] = readVarint(buf, o);
    o = next;
    return value;
  };
  const version = u8();
  if (version < 3 || version > ROBLOX_VERSION) throw new Error(`unsupported Luau bytecode version ${version}`);
  const typesVersion = version >= 4 ? u8() : 0;
  const stringCount = varint();
  for (let k = 0; k < stringCount; k++) {
    const length = varint();
    o += length;
  }
  if (typesVersion === 3) {
    for (let idx = u8(); idx !== 0; idx = u8()) varint();
  }
  const protoCount = varint();
  const headerEnd = o;
  const protos = [];
  for (let p = 0; p < protoCount; p++) {
    const sizeStart = o;
    let size = 0;
    if (version >= 12) size = varint();
    const start = o;
    o += 4;
    if (version >= 4) {
      o++;
      const typeSize = varint();
      o += typeSize;
    }
    const count = varint();
    const codeOffset = o;
    o += 4 * count;
    const sizek = varint();
    for (let k = 0; k < sizek; k++) {
      const t = u8();
      if (t === 1) o++;
      else if (t === 2) o += 8;
      else if (t === 3 || t === 6) varint();
      else if (t === 4) o += 4;
      else if (t === 5) { const n = varint(); for (let q = 0; q < n; q++) varint(); }
      else if (t === 7) o += 16;
      else if (t === 8) { const n = varint(); for (let q = 0; q < n; q++) { varint(); o += 4; } }
      else if (t === 9) { o++; while (buf[o++] >= 0x80); }
      else if (t === 11) o += 32;
      else if (t !== 0) throw new Error(`unknown constant type ${t}`);
    }
    const sizep = varint();
    for (let k = 0; k < sizep; k++) varint();
    varint();
    varint();
    if (u8()) {
      const gap = u8();
      o += count + 4 * (((count - 1) >> gap) + 1);
    }
    if (u8()) {
      const locals = varint();
      for (let k = 0; k < locals; k++) { varint(); varint(); varint(); o++; }
      const upvalues = varint();
      for (let k = 0; k < upvalues; k++) varint();
    }
    const bodyEnd = o;
    if (version >= 11) {
      const feedback = varint();
      if (feedback && version < 12) throw new Error('feedback vectors cannot be expressed in Roblox bytecode; compile with LuauEmitCallFeedback=false');
    }
    const end = version >= 12 ? start + size : o;
    protos.push({ start, bodyEnd, end, codeOffset, count });
    o = end;
  }
  return { version, typesVersion, headerEnd, protos, tail: o };
}

function encodeOps(buf, protos) {
  for (const { codeOffset, count } of protos) {
    for (let pc = 0; pc < count; pc++) {
      const at = codeOffset + pc * 4;
      const op = buf[at];
      if (op > MAX_ROBLOX_OP) throw new Error(`opcode ${op} is newer than Roblox bytecode version ${ROBLOX_VERSION}`);
      buf[at] = (op * OPCODE_KEY) & 0xff;
      if (AUX_OPS.has(op)) pc++;
    }
  }
}

function encodeForRoblox(compiled) {
  const parsed = layout(compiled);
  const out = Buffer.from(compiled);
  encodeOps(out, parsed.protos);
  if (parsed.version >= 12) {
    // Version 12 and newer store a per-proto size and feedback vector. Roblox strips call
    // feedback (all shipped models carry 0), so keep the proto body and write a zero feedback
    // byte, recomputing the proto size.
    const parts = [out.subarray(0, parsed.headerEnd)];
    for (const proto of parsed.protos) {
      const body = out.subarray(proto.start, proto.bodyEnd);
      parts.push(writeVarint(body.length + 1), body, Buffer.from([0]));
    }
    parts.push(out.subarray(parsed.tail));
    return Buffer.concat([ROBLOX_PREFIX, ...parts, ROBLOX_TRAILER]);
  }
  // Older compilers already emit a flat proto layout with no feedback vectors.
  const body = Buffer.from(out.subarray(0, parsed.tail));
  body[0] = Math.min(parsed.version, ROBLOX_VERSION);
  return Buffer.concat([ROBLOX_PREFIX, body, ROBLOX_TRAILER]);
}

function withEngineTrailer(source) {
  const body = source.subarray(ROBLOX_PREFIX.length);
  const { tail } = layout(body);
  let end = tail;
  while (body[end] >= 0x80) end++;
  end++;
  return Buffer.concat([source.subarray(0, ROBLOX_PREFIX.length), body.subarray(0, end), ROBLOX_TRAILER]);
}

const COMPILE_FLAGS = [
  'LuauEmitCallFeedback=false',
  'LuauCompileFastpcall=false',
  'LuauFastpcall=false',
  'LuauBytecodeCostModel=false',
  'LuauCompileCallFbRemap=false',
  'LuauCompileRefactorFeedback=false',
];

module.exports = { encodeForRoblox, COMPILE_FLAGS, withEngineTrailer, ROBLOX_VERSION };
