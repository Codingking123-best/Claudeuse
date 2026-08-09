// Test helpers: a tiny 6502 assembler and an iNES ROM builder.

import { findOpcode, MODE_OPERAND_SIZE } from '../src/cpu.js';

export class Assembler {
  constructor(origin = 0x8000) {
    this.origin = origin;
    this.bytes = [];
    this.labels = new Map();
    this.fixups = [];
  }

  get pc() { return this.origin + this.bytes.length; }

  label(name) {
    this.labels.set(name, this.pc);
    return this;
  }

  /** `op('LDA', 'IMM', 0x42)`; operands may be a label name for ABS/REL. */
  op(name, mode = 'IMP', operand = 0) {
    const opcode = findOpcode(name, mode);
    if (opcode < 0) throw new Error(`no opcode for ${name} ${mode}`);
    this.bytes.push(opcode);

    const size = MODE_OPERAND_SIZE[mode];
    if (size === 0) return this;

    if (typeof operand === 'string') {
      this.fixups.push({ index: this.bytes.length, label: operand, mode, at: this.pc - 1 });
      for (let i = 0; i < size; i++) this.bytes.push(0);
      return this;
    }

    if (size === 1) {
      this.bytes.push(operand & 0xff);
    } else {
      this.bytes.push(operand & 0xff, (operand >> 8) & 0xff);
    }
    return this;
  }

  byte(...values) {
    for (const value of values) this.bytes.push(value & 0xff);
    return this;
  }

  assemble() {
    for (const fixup of this.fixups) {
      const target = this.labels.get(fixup.label);
      if (target === undefined) throw new Error(`undefined label: ${fixup.label}`);

      if (fixup.mode === 'REL') {
        // Relative offsets are measured from the instruction after the branch.
        const next = fixup.at + 2;
        const offset = target - next;
        if (offset < -128 || offset > 127) throw new Error(`branch out of range to ${fixup.label}`);
        this.bytes[fixup.index] = offset & 0xff;
      } else {
        this.bytes[fixup.index] = target & 0xff;
        this.bytes[fixup.index + 1] = (target >> 8) & 0xff;
      }
    }
    return Uint8Array.from(this.bytes);
  }
}

/**
 * Build an iNES image.
 *
 * @param {object} options
 * @param {Uint8Array} options.code      program bytes, placed at `origin`
 * @param {number}     options.origin    load address inside the PRG bank
 * @param {number}     options.mapper
 * @param {number}     options.prgBanks  16KB units
 * @param {number}     options.chrBanks  8KB units (0 = CHR RAM)
 * @param {number}     options.reset     reset vector
 * @param {number}     options.nmi       NMI vector
 * @param {Uint8Array} options.prg       full PRG image, overrides code/origin
 * @param {Uint8Array} options.chr       full CHR image
 */
export function buildRom(options = {}) {
  const {
    code = new Uint8Array(0),
    origin = 0xc000,
    mapper = 0,
    prgBanks = 1,
    chrBanks = 0,
    reset = origin,
    nmi = origin,
    irq = origin,
    mirroring = 0,
    battery = false,
    prg = null,
    chr = null,
  } = options;

  const prgSize = prgBanks * 0x4000;
  const prgData = new Uint8Array(prgSize);

  if (prg) {
    prgData.set(prg.subarray(0, Math.min(prg.length, prgSize)));
  } else {
    // The CPU sees the PRG mirrored into $8000-$FFFF; place code by its offset
    // from the start of the mapped window.
    const windowBase = 0x10000 - prgSize;
    const offset = origin - windowBase;
    if (offset < 0 || offset + code.length > prgSize) {
      throw new Error(`code at $${origin.toString(16)} does not fit in ${prgSize} bytes of PRG`);
    }
    prgData.set(code, offset);
  }

  // Vectors always live in the last six bytes of the PRG image.
  const vectors = prgSize - 6;
  prgData[vectors] = nmi & 0xff;
  prgData[vectors + 1] = (nmi >> 8) & 0xff;
  prgData[vectors + 2] = reset & 0xff;
  prgData[vectors + 3] = (reset >> 8) & 0xff;
  prgData[vectors + 4] = irq & 0xff;
  prgData[vectors + 5] = (irq >> 8) & 0xff;

  const chrSize = chrBanks * 0x2000;
  const chrData = new Uint8Array(chrSize);
  if (chr) chrData.set(chr.subarray(0, Math.min(chr.length, chrSize)));

  const header = new Uint8Array(16);
  header.set([0x4e, 0x45, 0x53, 0x1a]);
  header[4] = prgBanks;
  header[5] = chrBanks;
  header[6] = (mirroring & 1) | (battery ? 0x02 : 0) | ((mapper & 0x0f) << 4);
  header[7] = mapper & 0xf0;

  const rom = new Uint8Array(16 + prgSize + chrSize);
  rom.set(header, 0);
  rom.set(prgData, 16);
  rom.set(chrData, 16 + prgSize);
  return rom;
}

/** A flat 64KB address space, for exercising the CPU without a cartridge. */
export class FlatBus {
  constructor() {
    this.memory = new Uint8Array(0x10000);
  }

  cpuRead(addr) { return this.memory[addr & 0xffff]; }
  cpuWrite(addr, value) { this.memory[addr & 0xffff] = value & 0xff; }

  load(addr, bytes) {
    this.memory.set(bytes, addr);
    return this;
  }

  setResetVector(addr) {
    this.memory[0xfffc] = addr & 0xff;
    this.memory[0xfffd] = (addr >> 8) & 0xff;
    return this;
  }
}

/** Run `count` instructions and return the cycles each one took. */
export function runInstructions(cpu, count) {
  const cycles = [];
  for (let i = 0; i < count; i++) cycles.push(cpu.step());
  return cycles;
}
