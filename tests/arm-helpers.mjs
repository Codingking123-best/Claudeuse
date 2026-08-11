// Test helpers: a small ARM/Thumb assembler and a flat memory bus.
//
// The assembler covers the instruction forms the tests need. Encoding the
// instructions here rather than hard-coding opcode words keeps the tests
// readable and means a decoding bug cannot be masked by a matching mistake in
// the test data.

export const R = {
  r0: 0, r1: 1, r2: 2, r3: 3, r4: 4, r5: 5, r6: 6, r7: 7,
  r8: 8, r9: 9, r10: 10, r11: 11, r12: 12, sp: 13, lr: 14, pc: 15,
};

export const COND = {
  eq: 0x0, ne: 0x1, cs: 0x2, cc: 0x3, mi: 0x4, pl: 0x5, vs: 0x6, vc: 0x7,
  hi: 0x8, ls: 0x9, ge: 0xa, lt: 0xb, gt: 0xc, le: 0xd, al: 0xe,
};

const OP = {
  and: 0x0, eor: 0x1, sub: 0x2, rsb: 0x3, add: 0x4, adc: 0x5, sbc: 0x6,
  rsc: 0x7, tst: 0x8, teq: 0x9, cmp: 0xa, cmn: 0xb, orr: 0xc, mov: 0xd,
  bic: 0xe, mvn: 0xf,
};

const SHIFT = { lsl: 0, lsr: 1, asr: 2, ror: 3 };

/** Encode a value as an ARM rotated 8-bit immediate, or throw if impossible. */
export function encodeImmediate(value) {
  value = value >>> 0;
  for (let rotate = 0; rotate < 16; rotate++) {
    const shift = rotate * 2;
    const rotated = shift === 0
      ? value
      : (((value << shift) | (value >>> (32 - shift))) >>> 0);
    if (rotated <= 0xff) return (rotate << 8) | rotated;
  }
  throw new Error(`0x${value.toString(16)} is not a valid ARM immediate`);
}

// ---------------------------------------------------------------------- ARM

/** Data processing with an immediate operand: `op rd, rn, #imm`. */
export function dpImm(op, rd, rn, imm, { s = false, cond = COND.al } = {}) {
  return ((cond << 28) | (1 << 25) | (OP[op] << 21) | (s ? 1 << 20 : 0) |
    (rn << 16) | (rd << 12) | encodeImmediate(imm)) >>> 0;
}

/** Data processing with a register operand, optionally shifted. */
export function dpReg(op, rd, rn, rm, {
  s = false, cond = COND.al, shift = 'lsl', amount = 0, shiftReg = null,
} = {}) {
  let operand;
  if (shiftReg !== null) {
    operand = (shiftReg << 8) | (SHIFT[shift] << 5) | (1 << 4) | rm;
  } else {
    operand = ((amount & 0x1f) << 7) | (SHIFT[shift] << 5) | rm;
  }
  return ((cond << 28) | (OP[op] << 21) | (s ? 1 << 20 : 0) |
    (rn << 16) | (rd << 12) | operand) >>> 0;
}

export const mov = (rd, imm, options) => dpImm('mov', rd, 0, imm, options);
export const movReg = (rd, rm, options) => dpReg('mov', rd, 0, rm, options);

/** Load or store a word/byte with an immediate offset. */
export function ldrStr(load, rd, rn, offset, {
  byte = false, pre = true, writeBack = false, cond = COND.al,
} = {}) {
  const up = offset >= 0;
  const magnitude = Math.abs(offset);
  if (magnitude > 0xfff) throw new Error('offset out of range');
  return ((cond << 28) | (1 << 26) | (pre ? 1 << 24 : 0) | (up ? 1 << 23 : 0) |
    (byte ? 1 << 22 : 0) | (writeBack ? 1 << 21 : 0) | (load ? 1 << 20 : 0) |
    (rn << 16) | (rd << 12) | magnitude) >>> 0;
}

export const ldr = (rd, rn, offset, options) => ldrStr(true, rd, rn, offset, options);
export const str = (rd, rn, offset, options) => ldrStr(false, rd, rn, offset, options);

/** Halfword and signed byte transfers. `op` is one of h, sb, sh, d. */
export function halfword(load, op, rd, rn, offset, {
  pre = true, writeBack = false, cond = COND.al,
} = {}) {
  const codes = { h: 1, sb: 2, sh: 3, d: load ? 2 : 3 };
  const isDouble = op === 'd';
  const up = offset >= 0;
  const magnitude = Math.abs(offset);
  return ((cond << 28) | (pre ? 1 << 24 : 0) | (up ? 1 << 23 : 0) |
    (1 << 22) | (writeBack ? 1 << 21 : 0) | ((isDouble ? 0 : load) ? 1 << 20 : 0) |
    (rn << 16) | (rd << 12) | ((magnitude & 0xf0) << 4) | (1 << 7) |
    (codes[op] << 5) | (1 << 4) | (magnitude & 0xf)) >>> 0;
}

/** Block transfer. `mode` is one of ia, ib, da, db. */
export function blockTransfer(load, mode, rn, registers, {
  writeBack = false, userBank = false, cond = COND.al,
} = {}) {
  const pre = mode === 'ib' || mode === 'db';
  const up = mode === 'ia' || mode === 'ib';
  let list = 0;
  for (const reg of registers) list |= 1 << reg;
  return ((cond << 28) | (1 << 27) | (pre ? 1 << 24 : 0) | (up ? 1 << 23 : 0) |
    (userBank ? 1 << 22 : 0) | (writeBack ? 1 << 21 : 0) | (load ? 1 << 20 : 0) |
    (rn << 16) | list) >>> 0;
}

export const ldm = (mode, rn, registers, options) =>
  blockTransfer(true, mode, rn, registers, options);
export const stm = (mode, rn, registers, options) =>
  blockTransfer(false, mode, rn, registers, options);

/** Branch to a byte offset relative to the instruction's own address. */
export function branch(offset, { link = false, cond = COND.al } = {}) {
  const words = (offset - 8) >> 2;
  return ((cond << 28) | (0x5 << 25) | (link ? 1 << 24 : 0) |
    (words & 0x00ffffff)) >>> 0;
}

export function bx(rm, { cond = COND.al } = {}) {
  return ((cond << 28) | 0x012fff10 | rm) >>> 0;
}

export function blx(rm, { cond = COND.al } = {}) {
  return ((cond << 28) | 0x012fff30 | rm) >>> 0;
}

export function mul(rd, rm, rs, { s = false, cond = COND.al } = {}) {
  return ((cond << 28) | (s ? 1 << 20 : 0) | (rd << 16) | (rs << 8) |
    0x90 | rm) >>> 0;
}

export function mla(rd, rm, rs, rn, { s = false, cond = COND.al } = {}) {
  return ((cond << 28) | (1 << 21) | (s ? 1 << 20 : 0) | (rd << 16) |
    (rn << 12) | (rs << 8) | 0x90 | rm) >>> 0;
}

/** UMULL/SMULL/UMLAL/SMLAL. */
export function mullong(signed, accumulate, rdLo, rdHi, rm, rs, {
  s = false, cond = COND.al,
} = {}) {
  return ((cond << 28) | (1 << 23) | (signed ? 1 << 22 : 0) |
    (accumulate ? 1 << 21 : 0) | (s ? 1 << 20 : 0) | (rdHi << 16) |
    (rdLo << 12) | (rs << 8) | 0x90 | rm) >>> 0;
}

export function clz(rd, rm, { cond = COND.al } = {}) {
  return ((cond << 28) | 0x016f0f10 | (rd << 12) | rm) >>> 0;
}

/** QADD/QSUB/QDADD/QDSUB, selected by `op`. */
export function saturating(op, rd, rm, rn, { cond = COND.al } = {}) {
  const codes = { qadd: 0, qsub: 1, qdadd: 2, qdsub: 3 };
  return ((cond << 28) | (1 << 24) | (codes[op] << 21) | (rn << 16) |
    (rd << 12) | 0x50 | rm) >>> 0;
}

/** SMULxy / SMLAxy / SMULWy / SMLAWy / SMLALxy. */
export function halfMultiply(op, rd, rm, rs, rn, {
  x = false, y = false, cond = COND.al,
} = {}) {
  const codes = { smla: 0, smlaw: 1, smulw: 1, smlal: 2, smul: 3 };
  const xBit = op === 'smulw' ? true : x;
  return ((cond << 28) | (1 << 24) | (codes[op] << 21) | (rd << 16) |
    (rn << 12) | (rs << 8) | (1 << 7) | (yBit(y) << 6) | (xBit ? 1 << 5 : 0) |
    rm) >>> 0;
}

function yBit(y) { return y ? 1 : 0; }

export function swp(rd, rm, rn, { byte = false, cond = COND.al } = {}) {
  return ((cond << 28) | (1 << 24) | (byte ? 1 << 22 : 0) | (rn << 16) |
    (rd << 12) | 0x90 | rm) >>> 0;
}

export function mrs(rd, { spsr = false, cond = COND.al } = {}) {
  return ((cond << 28) | 0x010f0000 | (spsr ? 1 << 22 : 0) | (rd << 12)) >>> 0;
}

export function msrReg(rm, { spsr = false, fields = 0xf, cond = COND.al } = {}) {
  return ((cond << 28) | 0x0120f000 | (spsr ? 1 << 22 : 0) |
    (fields << 16) | rm) >>> 0;
}

export function msrImm(imm, { spsr = false, fields = 0xf, cond = COND.al } = {}) {
  return ((cond << 28) | 0x0320f000 | (spsr ? 1 << 22 : 0) |
    (fields << 16) | encodeImmediate(imm)) >>> 0;
}

/**
 * SWI. The DS BIOS takes the call number from bits 23-16 of an ARM SWI (and
 * from the low byte of a Thumb one), which is where this puts it.
 */
export function swi(number, { cond = COND.al } = {}) {
  return ((cond << 28) | 0x0f000000 | ((number & 0xff) << 16)) >>> 0;
}

export const nop = () => movReg(R.r0, R.r0);

// -------------------------------------------------------------------- Thumb

export const thumb = {
  shift: (op, rd, rs, amount) =>
    ((({ lsl: 0, lsr: 1, asr: 2 })[op] << 11) | (amount << 6) | (rs << 3) | rd) & 0xffff,

  addReg: (rd, rs, rn) => (0x1800 | (rn << 6) | (rs << 3) | rd) & 0xffff,
  subReg: (rd, rs, rn) => (0x1a00 | (rn << 6) | (rs << 3) | rd) & 0xffff,
  addImm3: (rd, rs, imm) => (0x1c00 | (imm << 6) | (rs << 3) | rd) & 0xffff,
  subImm3: (rd, rs, imm) => (0x1e00 | (imm << 6) | (rs << 3) | rd) & 0xffff,

  movImm: (rd, imm) => (0x2000 | (rd << 8) | (imm & 0xff)) & 0xffff,
  cmpImm: (rd, imm) => (0x2800 | (rd << 8) | (imm & 0xff)) & 0xffff,
  addImm: (rd, imm) => (0x3000 | (rd << 8) | (imm & 0xff)) & 0xffff,
  subImm: (rd, imm) => (0x3800 | (rd << 8) | (imm & 0xff)) & 0xffff,

  alu: (op, rd, rs) => {
    const codes = {
      and: 0, eor: 1, lsl: 2, lsr: 3, asr: 4, adc: 5, sbc: 6, ror: 7,
      tst: 8, neg: 9, cmp: 10, cmn: 11, orr: 12, mul: 13, bic: 14, mvn: 15,
    };
    return (0x4000 | (codes[op] << 6) | (rs << 3) | rd) & 0xffff;
  },

  hiReg: (op, rd, rs) => {
    const codes = { add: 0, cmp: 1, mov: 2, bx: 3 };
    return (0x4400 | (codes[op] << 8) | ((rd & 8) << 4) | ((rs & 0xf) << 3) |
      (rd & 7)) & 0xffff;
  },
  bx: (rs) => (0x4700 | ((rs & 0xf) << 3)) & 0xffff,
  blx: (rs) => (0x4780 | ((rs & 0xf) << 3)) & 0xffff,

  ldrPC: (rd, wordOffset) => (0x4800 | (rd << 8) | wordOffset) & 0xffff,

  ldrImm: (rd, rb, wordOffset) => (0x6800 | (wordOffset << 6) | (rb << 3) | rd) & 0xffff,
  strImm: (rd, rb, wordOffset) => (0x6000 | (wordOffset << 6) | (rb << 3) | rd) & 0xffff,
  ldrbImm: (rd, rb, offset) => (0x7800 | (offset << 6) | (rb << 3) | rd) & 0xffff,
  strbImm: (rd, rb, offset) => (0x7000 | (offset << 6) | (rb << 3) | rd) & 0xffff,
  ldrhImm: (rd, rb, halfOffset) => (0x8800 | (halfOffset << 6) | (rb << 3) | rd) & 0xffff,
  strhImm: (rd, rb, halfOffset) => (0x8000 | (halfOffset << 6) | (rb << 3) | rd) & 0xffff,

  push: (registers, lr = false) => {
    let list = 0;
    for (const reg of registers) list |= 1 << reg;
    return (0xb400 | (lr ? 0x100 : 0) | list) & 0xffff;
  },
  pop: (registers, pc = false) => {
    let list = 0;
    for (const reg of registers) list |= 1 << reg;
    return (0xbc00 | (pc ? 0x100 : 0) | list) & 0xffff;
  },
  addSP: (offset) => (0xb000 | ((offset / 4) & 0x7f)) & 0xffff,
  subSP: (offset) => (0xb080 | ((offset / 4) & 0x7f)) & 0xffff,

  stmia: (rb, registers) => {
    let list = 0;
    for (const reg of registers) list |= 1 << reg;
    return (0xc000 | (rb << 8) | list) & 0xffff;
  },
  ldmia: (rb, registers) => {
    let list = 0;
    for (const reg of registers) list |= 1 << reg;
    return (0xc800 | (rb << 8) | list) & 0xffff;
  },

  /** Conditional branch; `offset` is in bytes from the instruction address. */
  bcond: (cond, offset) => (0xd000 | (COND[cond] << 8) | (((offset - 4) >> 1) & 0xff)) & 0xffff,
  b: (offset) => (0xe000 | (((offset - 4) >> 1) & 0x7ff)) & 0xffff,
  swi: (comment) => (0xdf00 | (comment & 0xff)) & 0xffff,

  /** BL is a pair of halfwords; returns both. */
  bl: (offset) => {
    const target = offset - 4;
    const high = (target >> 12) & 0x7ff;
    const low = (target >> 1) & 0x7ff;
    return [(0xf000 | high) & 0xffff, (0xf800 | low) & 0xffff];
  },
  /** BLX to an ARM target; the low halfword uses the 0xE800 encoding. */
  blx_imm: (offset) => {
    const target = offset - 4;
    const high = (target >> 12) & 0x7ff;
    const low = (target >> 1) & 0x7ff;
    return [(0xf000 | high) & 0xffff, (0xe800 | low) & 0xffff];
  },
};

// ----------------------------------------------------------------- test bus

/** A flat little-endian memory with no I/O, for exercising the CPU alone. */
export class FlatBus {
  constructor(size = 1 << 20) {
    this.data = new Uint8Array(size);
    this.view = new DataView(this.data.buffer);
    this.mask = size - 1;
  }

  read8(address) { return this.data[address & this.mask]; }
  read16(address) { return this.view.getUint16(address & this.mask & ~1, true); }
  read32(address) { return this.view.getInt32(address & this.mask & ~3, true); }

  write8(address, value) { this.data[address & this.mask] = value & 0xff; }
  write16(address, value) { this.view.setUint16(address & this.mask & ~1, value & 0xffff, true); }
  write32(address, value) { this.view.setInt32(address & this.mask & ~3, value | 0, true); }

  /** Write a list of 32-bit words. */
  loadWords(address, words) {
    words.forEach((word, i) => this.write32(address + i * 4, word));
    return this;
  }

  /** Write a list of 16-bit halfwords, flattening nested arrays (Thumb BL). */
  loadHalfwords(address, halfwords) {
    halfwords.flat().forEach((half, i) => this.write16(address + i * 2, half));
    return this;
  }
}
