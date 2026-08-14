// WDC 65816 — the SNES main CPU (a "5A22" with extra glue).
//
// The awkward part of this chip is that register widths are runtime state:
// the M flag selects an 8- or 16-bit accumulator and the X flag does the same
// for the index registers, so most instructions have two behaviours. In
// emulation mode (E=1) it behaves as a 6502 with a stack pinned to page one.
//
// Timing is instruction-level. Each instruction reports cycles from the
// standard table plus the documented penalties (page crossing, direct-page
// misalignment, width, branches taken).

export const FLAG_C = 0x01;
export const FLAG_Z = 0x02;
export const FLAG_I = 0x04;
export const FLAG_D = 0x08;
export const FLAG_X = 0x10;   // index width, or B (break) in emulation mode
export const FLAG_M = 0x20;   // accumulator width
export const FLAG_V = 0x40;
export const FLAG_N = 0x80;

export const VECTOR_COP_E = 0xfff4;
export const VECTOR_ABORT_E = 0xfff8;
export const VECTOR_NMI_E = 0xfffa;
export const VECTOR_RESET = 0xfffc;
export const VECTOR_IRQ_E = 0xfffe;
export const VECTOR_COP_N = 0xffe4;
export const VECTOR_BRK_N = 0xffe6;
export const VECTOR_ABORT_N = 0xffe8;
export const VECTOR_NMI_N = 0xffea;
export const VECTOR_IRQ_N = 0xffee;

export class CPU {
  constructor(bus) {
    this.bus = bus;
    this.reset();
  }

  reset() {
    this.a = 0;          // accumulator (16-bit storage; C = full, A = low byte)
    this.x = 0;
    this.y = 0;
    this.sp = 0x01ff;
    this.dp = 0;         // direct page register
    this.pc = 0;
    this.pbr = 0;        // program bank
    this.dbr = 0;        // data bank

    this.p = FLAG_M | FLAG_X | FLAG_I;
    this.emulation = true;

    this.cycles = 0;
    this.stopped = false;    // STP
    this.waiting = false;    // WAI

    this.nmiPending = false;
    this.irqLine = 0;

    if (this.bus) {
      this.pc = this.read16(0, VECTOR_RESET);
    }
  }

  // ---- Flag helpers ----

  get memory8() { return this.emulation || (this.p & FLAG_M) !== 0; }
  get index8() { return this.emulation || (this.p & FLAG_X) !== 0; }

  setFlag(flag, on) {
    if (on) this.p |= flag; else this.p &= ~flag;
  }

  setZN8(value) {
    this.setFlag(FLAG_Z, (value & 0xff) === 0);
    this.setFlag(FLAG_N, (value & 0x80) !== 0);
  }

  setZN16(value) {
    this.setFlag(FLAG_Z, (value & 0xffff) === 0);
    this.setFlag(FLAG_N, (value & 0x8000) !== 0);
  }

  setZN(value, is8) {
    if (is8) this.setZN8(value); else this.setZN16(value);
  }

  /**
   * Applying the width flags truncates the registers: narrowing the index
   * registers clears their high bytes, and emulation mode forces both widths.
   */
  applyWidths() {
    if (this.emulation) {
      this.p |= FLAG_M | FLAG_X;
      this.sp = 0x0100 | (this.sp & 0xff);
    }
    if (this.index8) {
      this.x &= 0xff;
      this.y &= 0xff;
    }
  }

  // ---- Bus access ----

  read8(bank, address) {
    return this.bus.read((bank << 16) | (address & 0xffff));
  }

  write8(bank, address, value) {
    this.bus.write((bank << 16) | (address & 0xffff), value & 0xff);
  }

  read16(bank, address) {
    return this.read8(bank, address) | (this.read8(bank, address + 1) << 8);
  }

  write16(bank, address, value) {
    this.write8(bank, address, value & 0xff);
    this.write8(bank, address + 1, (value >> 8) & 0xff);
  }

  /** Read honouring the current accumulator width. */
  readWidth(bank, address, is8) {
    return is8 ? this.read8(bank, address) : this.read16(bank, address);
  }

  writeWidth(bank, address, value, is8) {
    if (is8) this.write8(bank, address, value);
    else this.write16(bank, address, value);
  }

  // ---- Instruction fetch ----

  fetch8() {
    const value = this.read8(this.pbr, this.pc);
    this.pc = (this.pc + 1) & 0xffff;
    return value;
  }

  fetch16() {
    return this.fetch8() | (this.fetch8() << 8);
  }

  fetch24() {
    return this.fetch8() | (this.fetch8() << 8) | (this.fetch8() << 16);
  }

  // ---- Stack ----

  push8(value) {
    this.write8(0, this.sp, value);
    this.sp = this.emulation
      ? 0x0100 | ((this.sp - 1) & 0xff)
      : (this.sp - 1) & 0xffff;
  }

  pull8() {
    this.sp = this.emulation
      ? 0x0100 | ((this.sp + 1) & 0xff)
      : (this.sp + 1) & 0xffff;
    return this.read8(0, this.sp);
  }

  push16(value) {
    this.push8((value >> 8) & 0xff);
    this.push8(value & 0xff);
  }

  pull16() {
    return this.pull8() | (this.pull8() << 8);
  }

  // ---- Addressing modes ----
  //
  // Each returns a 24-bit effective address. `extra` accumulates the
  // conditional cycle penalties for the instruction being decoded.

  addrDirect() {
    const offset = this.fetch8();
    // A direct page that is not page-aligned costs an extra cycle.
    if (this.dp & 0xff) this.extra++;
    return (this.dp + offset) & 0xffff;
  }

  addrDirectX() {
    const offset = this.fetch8();
    if (this.dp & 0xff) this.extra++;
    if (this.emulation && (this.dp & 0xff) === 0) {
      // In emulation mode with an aligned DP the index wraps inside the page.
      return (this.dp & 0xff00) | ((offset + this.x) & 0xff);
    }
    return (this.dp + offset + this.x) & 0xffff;
  }

  addrDirectY() {
    const offset = this.fetch8();
    if (this.dp & 0xff) this.extra++;
    if (this.emulation && (this.dp & 0xff) === 0) {
      return (this.dp & 0xff00) | ((offset + this.y) & 0xff);
    }
    return (this.dp + offset + this.y) & 0xffff;
  }

  addrIndirect() {
    const pointer = this.addrDirect();
    return (this.dbr << 16) | this.read16(0, pointer);
  }

  addrIndirectX() {
    const pointer = this.addrDirectX();
    return (this.dbr << 16) | this.read16(0, pointer);
  }

  addrIndirectY(write) {
    const pointer = this.addrDirect();
    const base = ((this.dbr << 16) | this.read16(0, pointer)) >>> 0;
    const address = (base + this.y) >>> 0;
    // Reads pay a penalty only when the index carries into a new page.
    if (!write && ((base & 0xff00) !== (address & 0xff00) || !this.index8)) this.extra++;
    return address;
  }

  addrIndirectLong() {
    const pointer = this.addrDirect();
    return (this.read16(0, pointer) | (this.read8(0, pointer + 2) << 16)) >>> 0;
  }

  addrIndirectLongY() {
    const pointer = this.addrDirect();
    const base = (this.read16(0, pointer) | (this.read8(0, pointer + 2) << 16)) >>> 0;
    return (base + this.y) >>> 0;
  }

  addrAbsolute() {
    return (this.dbr << 16) | this.fetch16();
  }

  addrAbsoluteX(write) {
    const base = ((this.dbr << 16) | this.fetch16()) >>> 0;
    const address = (base + this.x) >>> 0;
    if (!write && ((base & 0xff00) !== (address & 0xff00) || !this.index8)) this.extra++;
    return address;
  }

  addrAbsoluteY(write) {
    const base = ((this.dbr << 16) | this.fetch16()) >>> 0;
    const address = (base + this.y) >>> 0;
    if (!write && ((base & 0xff00) !== (address & 0xff00) || !this.index8)) this.extra++;
    return address;
  }

  addrLong() {
    return this.fetch24() >>> 0;
  }

  addrLongX() {
    return ((this.fetch24() + this.x) & 0xffffff) >>> 0;
  }

  addrStackRelative() {
    const offset = this.fetch8();
    return (this.sp + offset) & 0xffff;
  }

  addrStackRelativeY() {
    const pointer = this.addrStackRelative();
    const base = ((this.dbr << 16) | this.read16(0, pointer)) >>> 0;
    return (base + this.y) >>> 0;
  }

  // ---- Arithmetic ----

  adc(operand) {
    const is8 = this.memory8;
    const width = is8 ? 0xff : 0xffff;
    const sign = is8 ? 0x80 : 0x8000;
    const a = is8 ? (this.a & 0xff) : this.a;
    const carry = this.p & FLAG_C ? 1 : 0;
    let result;

    if (this.p & FLAG_D) {
      // Decimal mode adjusts each nibble as it goes.
      result = (a & 0x000f) + (operand & 0x000f) + carry;
      if (result > 0x0009) result += 0x0006;
      let nextCarry = result > 0x000f ? 1 : 0;
      result = (a & 0x00f0) + (operand & 0x00f0) + (nextCarry << 4) + (result & 0x000f);
      if (result > 0x009f) result += 0x0060;

      if (!is8) {
        nextCarry = result > 0x00ff ? 1 : 0;
        result = (a & 0x0f00) + (operand & 0x0f00) + (nextCarry << 8) + (result & 0x00ff);
        if (result > 0x09ff) result += 0x0600;
        nextCarry = result > 0x0fff ? 1 : 0;
        result = (a & 0xf000) + (operand & 0xf000) + (nextCarry << 12) + (result & 0x0fff);
        if (result > 0x9fff) result += 0x6000;
      }
    } else {
      result = a + operand + carry;
    }

    // Overflow is computed on the binary result of the two signed operands.
    this.setFlag(FLAG_V, ((~(a ^ operand) & (a ^ result)) & sign) !== 0);
    this.setFlag(FLAG_C, result > width);

    result &= width;
    if (is8) this.a = (this.a & 0xff00) | result;
    else this.a = result;
    this.setZN(result, is8);
  }

  sbc(operand) {
    const is8 = this.memory8;
    const width = is8 ? 0xff : 0xffff;
    const sign = is8 ? 0x80 : 0x8000;
    const a = is8 ? (this.a & 0xff) : this.a;
    const carry = this.p & FLAG_C ? 1 : 0;
    const inverted = operand ^ width;
    let result;

    if (this.p & FLAG_D) {
      result = (a & 0x000f) + (inverted & 0x000f) + carry;
      if (result <= 0x000f) result -= 0x0006;
      let nextCarry = result > 0x000f ? 1 : 0;
      result = (a & 0x00f0) + (inverted & 0x00f0) + (nextCarry << 4) + (result & 0x000f);
      if (result <= 0x00ff) result -= 0x0060;

      if (!is8) {
        nextCarry = result > 0x00ff ? 1 : 0;
        result = (a & 0x0f00) + (inverted & 0x0f00) + (nextCarry << 8) + (result & 0x00ff);
        if (result <= 0x0fff) result -= 0x0600;
        nextCarry = result > 0x0fff ? 1 : 0;
        result = (a & 0xf000) + (inverted & 0xf000) + (nextCarry << 12) + (result & 0x0fff);
        if (result <= 0xffff) result -= 0x6000;
      }
    } else {
      result = a + inverted + carry;
    }

    this.setFlag(FLAG_V, ((~(a ^ inverted) & (a ^ result)) & sign) !== 0);
    this.setFlag(FLAG_C, result > width);

    result &= width;
    if (is8) this.a = (this.a & 0xff00) | result;
    else this.a = result;
    this.setZN(result, is8);
  }

  compare(register, operand, is8) {
    const width = is8 ? 0xff : 0xffff;
    const value = register & width;
    const result = (value - operand) & width;
    this.setFlag(FLAG_C, value >= operand);
    this.setZN(result, is8);
  }

  // ---- Read-modify-write helpers ----

  /** Apply `operation` to memory at `address`, honouring the accumulator width. */
  modify(address, operation) {
    const is8 = this.memory8;
    const bank = (address >>> 16) & 0xff;
    const value = this.readWidth(bank, address, is8);
    const result = operation(value, is8);
    this.writeWidth(bank, address, result, is8);
  }

  asl(value, is8) {
    const width = is8 ? 0xff : 0xffff;
    const sign = is8 ? 0x80 : 0x8000;
    this.setFlag(FLAG_C, (value & sign) !== 0);
    const result = (value << 1) & width;
    this.setZN(result, is8);
    return result;
  }

  lsr(value, is8) {
    this.setFlag(FLAG_C, (value & 1) !== 0);
    const result = value >>> 1;
    this.setZN(result, is8);
    return result;
  }

  rol(value, is8) {
    const width = is8 ? 0xff : 0xffff;
    const sign = is8 ? 0x80 : 0x8000;
    const carryIn = this.p & FLAG_C ? 1 : 0;
    this.setFlag(FLAG_C, (value & sign) !== 0);
    const result = ((value << 1) | carryIn) & width;
    this.setZN(result, is8);
    return result;
  }

  ror(value, is8) {
    const sign = is8 ? 0x80 : 0x8000;
    const carryIn = this.p & FLAG_C ? sign : 0;
    this.setFlag(FLAG_C, (value & 1) !== 0);
    const result = (value >>> 1) | carryIn;
    this.setZN(result, is8);
    return result;
  }

  inc(value, is8) {
    const width = is8 ? 0xff : 0xffff;
    const result = (value + 1) & width;
    this.setZN(result, is8);
    return result;
  }

  dec(value, is8) {
    const width = is8 ? 0xff : 0xffff;
    const result = (value - 1) & width;
    this.setZN(result, is8);
    return result;
  }

  /** TSB/TRB test the operand against A and set Z from the AND. */
  testBits(address, set) {
    const is8 = this.memory8;
    const bank = (address >>> 16) & 0xff;
    const a = is8 ? (this.a & 0xff) : this.a;
    const value = this.readWidth(bank, address, is8);
    this.setFlag(FLAG_Z, (value & a) === 0);
    const result = set ? (value | a) : (value & ~a);
    this.writeWidth(bank, address, result, is8);
  }

  bit(operand, immediate) {
    const is8 = this.memory8;
    const a = is8 ? (this.a & 0xff) : this.a;
    this.setFlag(FLAG_Z, (operand & a) === 0);
    // BIT #imm only affects Z; the other forms copy the top two bits.
    if (!immediate) {
      this.setFlag(FLAG_N, (operand & (is8 ? 0x80 : 0x8000)) !== 0);
      this.setFlag(FLAG_V, (operand & (is8 ? 0x40 : 0x4000)) !== 0);
    }
  }

  branch(condition) {
    const offset = (this.fetch8() << 24) >> 24;   // sign-extend
    if (!condition) return;
    const target = (this.pc + offset) & 0xffff;
    this.extra++;
    // In emulation mode a branch crossing a page costs one more cycle.
    if (this.emulation && (this.pc & 0xff00) !== (target & 0xff00)) this.extra++;
    this.pc = target;
  }

  // ---- Interrupts ----

  interrupt(vectorNative, vectorEmulated, setBreak) {
    if (this.emulation) {
      this.push16(this.pc);
      this.push8(setBreak ? (this.p | FLAG_X) : (this.p & ~FLAG_X));
      this.pc = this.read16(0, vectorEmulated);
    } else {
      this.push8(this.pbr);
      this.push16(this.pc);
      this.push8(this.p);
      this.pc = this.read16(0, vectorNative);
    }
    this.pbr = 0;
    this.p |= FLAG_I;
    this.p &= ~FLAG_D;
    this.waiting = false;
  }

  triggerNMI() {
    this.nmiPending = true;
    this.waiting = false;
  }

  setIRQ(source, asserted) {
    if (asserted) {
      this.irqLine |= source;
      this.waiting = false;
    } else {
      this.irqLine &= ~source;
    }
  }

  /** Take a pending interrupt if one is due. Returns cycles, or 0. */
  serviceInterrupts() {
    if (this.nmiPending) {
      this.nmiPending = false;
      this.interrupt(VECTOR_NMI_N, VECTOR_NMI_E, false);
      return 8;
    }
    if (this.irqLine !== 0 && (this.p & FLAG_I) === 0) {
      this.interrupt(VECTOR_IRQ_N, VECTOR_IRQ_E, false);
      return 8;
    }
    return 0;
  }

  /** Execute one instruction. Returns the cycles it consumed. */
  step() {
    if (this.stopped) return 1;

    const serviced = this.serviceInterrupts();
    if (serviced) return serviced;

    // WAI parks the CPU until an interrupt arrives.
    if (this.waiting) return 1;

    this.extra = 0;
    const opcode = this.fetch8();
    const base = CYCLES[opcode];
    this.execute(opcode);

    const total = base + this.extra;
    this.cycles += total;
    return total;
  }

  execute(opcode) {
    const memory8 = this.memory8;
    const index8 = this.index8;
    // Sixteen-bit operations touch one extra byte of memory.
    if (!memory8 && (WIDTH_M[opcode] === 1)) this.extra++;
    if (!index8 && (WIDTH_X[opcode] === 1)) this.extra++;

    switch (opcode) {
      // ---- Loads and stores ----
      case 0xa9: this.loadA(this.immediate(memory8), memory8); break;             // LDA #
      case 0xa5: this.loadA(this.readAt(this.addrDirect(), memory8), memory8); break;
      case 0xb5: this.loadA(this.readAt(this.addrDirectX(), memory8), memory8); break;
      case 0xad: this.loadA(this.readAt(this.addrAbsolute(), memory8), memory8); break;
      case 0xbd: this.loadA(this.readAt(this.addrAbsoluteX(false), memory8), memory8); break;
      case 0xb9: this.loadA(this.readAt(this.addrAbsoluteY(false), memory8), memory8); break;
      case 0xa1: this.loadA(this.readAt(this.addrIndirectX(), memory8), memory8); break;
      case 0xb1: this.loadA(this.readAt(this.addrIndirectY(false), memory8), memory8); break;
      case 0xb2: this.loadA(this.readAt(this.addrIndirect(), memory8), memory8); break;
      case 0xa7: this.loadA(this.readAt(this.addrIndirectLong(), memory8), memory8); break;
      case 0xb7: this.loadA(this.readAt(this.addrIndirectLongY(), memory8), memory8); break;
      case 0xaf: this.loadA(this.readAt(this.addrLong(), memory8), memory8); break;
      case 0xbf: this.loadA(this.readAt(this.addrLongX(), memory8), memory8); break;
      case 0xa3: this.loadA(this.readAt(this.addrStackRelative(), memory8), memory8); break;
      case 0xb3: this.loadA(this.readAt(this.addrStackRelativeY(), memory8), memory8); break;

      case 0xa2: this.x = this.immediate(index8); this.setZN(this.x, index8); break;   // LDX #
      case 0xa6: this.x = this.readAt(this.addrDirect(), index8); this.setZN(this.x, index8); break;
      case 0xb6: this.x = this.readAt(this.addrDirectY(), index8); this.setZN(this.x, index8); break;
      case 0xae: this.x = this.readAt(this.addrAbsolute(), index8); this.setZN(this.x, index8); break;
      case 0xbe: this.x = this.readAt(this.addrAbsoluteY(false), index8); this.setZN(this.x, index8); break;

      case 0xa0: this.y = this.immediate(index8); this.setZN(this.y, index8); break;   // LDY #
      case 0xa4: this.y = this.readAt(this.addrDirect(), index8); this.setZN(this.y, index8); break;
      case 0xb4: this.y = this.readAt(this.addrDirectX(), index8); this.setZN(this.y, index8); break;
      case 0xac: this.y = this.readAt(this.addrAbsolute(), index8); this.setZN(this.y, index8); break;
      case 0xbc: this.y = this.readAt(this.addrAbsoluteX(false), index8); this.setZN(this.y, index8); break;

      case 0x85: this.storeA(this.addrDirect(), memory8); break;
      case 0x95: this.storeA(this.addrDirectX(), memory8); break;
      case 0x8d: this.storeA(this.addrAbsolute(), memory8); break;
      case 0x9d: this.storeA(this.addrAbsoluteX(true), memory8); break;
      case 0x99: this.storeA(this.addrAbsoluteY(true), memory8); break;
      case 0x81: this.storeA(this.addrIndirectX(), memory8); break;
      case 0x91: this.storeA(this.addrIndirectY(true), memory8); break;
      case 0x92: this.storeA(this.addrIndirect(), memory8); break;
      case 0x87: this.storeA(this.addrIndirectLong(), memory8); break;
      case 0x97: this.storeA(this.addrIndirectLongY(), memory8); break;
      case 0x8f: this.storeA(this.addrLong(), memory8); break;
      case 0x9f: this.storeA(this.addrLongX(), memory8); break;
      case 0x83: this.storeA(this.addrStackRelative(), memory8); break;
      case 0x93: this.storeA(this.addrStackRelativeY(), memory8); break;

      case 0x86: this.storeValue(this.addrDirect(), this.x, index8); break;
      case 0x96: this.storeValue(this.addrDirectY(), this.x, index8); break;
      case 0x8e: this.storeValue(this.addrAbsolute(), this.x, index8); break;

      case 0x84: this.storeValue(this.addrDirect(), this.y, index8); break;
      case 0x94: this.storeValue(this.addrDirectX(), this.y, index8); break;
      case 0x8c: this.storeValue(this.addrAbsolute(), this.y, index8); break;

      case 0x64: this.storeValue(this.addrDirect(), 0, memory8); break;      // STZ
      case 0x74: this.storeValue(this.addrDirectX(), 0, memory8); break;
      case 0x9c: this.storeValue(this.addrAbsolute(), 0, memory8); break;
      case 0x9e: this.storeValue(this.addrAbsoluteX(true), 0, memory8); break;

      // ---- Arithmetic ----
      case 0x69: this.adc(this.immediate(memory8)); break;
      case 0x65: this.adc(this.readAt(this.addrDirect(), memory8)); break;
      case 0x75: this.adc(this.readAt(this.addrDirectX(), memory8)); break;
      case 0x6d: this.adc(this.readAt(this.addrAbsolute(), memory8)); break;
      case 0x7d: this.adc(this.readAt(this.addrAbsoluteX(false), memory8)); break;
      case 0x79: this.adc(this.readAt(this.addrAbsoluteY(false), memory8)); break;
      case 0x61: this.adc(this.readAt(this.addrIndirectX(), memory8)); break;
      case 0x71: this.adc(this.readAt(this.addrIndirectY(false), memory8)); break;
      case 0x72: this.adc(this.readAt(this.addrIndirect(), memory8)); break;
      case 0x67: this.adc(this.readAt(this.addrIndirectLong(), memory8)); break;
      case 0x77: this.adc(this.readAt(this.addrIndirectLongY(), memory8)); break;
      case 0x6f: this.adc(this.readAt(this.addrLong(), memory8)); break;
      case 0x7f: this.adc(this.readAt(this.addrLongX(), memory8)); break;
      case 0x63: this.adc(this.readAt(this.addrStackRelative(), memory8)); break;
      case 0x73: this.adc(this.readAt(this.addrStackRelativeY(), memory8)); break;

      case 0xe9: this.sbc(this.immediate(memory8)); break;
      case 0xe5: this.sbc(this.readAt(this.addrDirect(), memory8)); break;
      case 0xf5: this.sbc(this.readAt(this.addrDirectX(), memory8)); break;
      case 0xed: this.sbc(this.readAt(this.addrAbsolute(), memory8)); break;
      case 0xfd: this.sbc(this.readAt(this.addrAbsoluteX(false), memory8)); break;
      case 0xf9: this.sbc(this.readAt(this.addrAbsoluteY(false), memory8)); break;
      case 0xe1: this.sbc(this.readAt(this.addrIndirectX(), memory8)); break;
      case 0xf1: this.sbc(this.readAt(this.addrIndirectY(false), memory8)); break;
      case 0xf2: this.sbc(this.readAt(this.addrIndirect(), memory8)); break;
      case 0xe7: this.sbc(this.readAt(this.addrIndirectLong(), memory8)); break;
      case 0xf7: this.sbc(this.readAt(this.addrIndirectLongY(), memory8)); break;
      case 0xef: this.sbc(this.readAt(this.addrLong(), memory8)); break;
      case 0xff: this.sbc(this.readAt(this.addrLongX(), memory8)); break;
      case 0xe3: this.sbc(this.readAt(this.addrStackRelative(), memory8)); break;
      case 0xf3: this.sbc(this.readAt(this.addrStackRelativeY(), memory8)); break;

      // ---- Comparisons ----
      case 0xc9: this.compare(this.a, this.immediate(memory8), memory8); break;
      case 0xc5: this.compare(this.a, this.readAt(this.addrDirect(), memory8), memory8); break;
      case 0xd5: this.compare(this.a, this.readAt(this.addrDirectX(), memory8), memory8); break;
      case 0xcd: this.compare(this.a, this.readAt(this.addrAbsolute(), memory8), memory8); break;
      case 0xdd: this.compare(this.a, this.readAt(this.addrAbsoluteX(false), memory8), memory8); break;
      case 0xd9: this.compare(this.a, this.readAt(this.addrAbsoluteY(false), memory8), memory8); break;
      case 0xc1: this.compare(this.a, this.readAt(this.addrIndirectX(), memory8), memory8); break;
      case 0xd1: this.compare(this.a, this.readAt(this.addrIndirectY(false), memory8), memory8); break;
      case 0xd2: this.compare(this.a, this.readAt(this.addrIndirect(), memory8), memory8); break;
      case 0xc7: this.compare(this.a, this.readAt(this.addrIndirectLong(), memory8), memory8); break;
      case 0xd7: this.compare(this.a, this.readAt(this.addrIndirectLongY(), memory8), memory8); break;
      case 0xcf: this.compare(this.a, this.readAt(this.addrLong(), memory8), memory8); break;
      case 0xdf: this.compare(this.a, this.readAt(this.addrLongX(), memory8), memory8); break;
      case 0xc3: this.compare(this.a, this.readAt(this.addrStackRelative(), memory8), memory8); break;
      case 0xd3: this.compare(this.a, this.readAt(this.addrStackRelativeY(), memory8), memory8); break;

      case 0xe0: this.compare(this.x, this.immediate(index8), index8); break;
      case 0xe4: this.compare(this.x, this.readAt(this.addrDirect(), index8), index8); break;
      case 0xec: this.compare(this.x, this.readAt(this.addrAbsolute(), index8), index8); break;

      case 0xc0: this.compare(this.y, this.immediate(index8), index8); break;
      case 0xc4: this.compare(this.y, this.readAt(this.addrDirect(), index8), index8); break;
      case 0xcc: this.compare(this.y, this.readAt(this.addrAbsolute(), index8), index8); break;

      // ---- Logic ----
      case 0x29: this.andA(this.immediate(memory8), memory8); break;
      case 0x25: this.andA(this.readAt(this.addrDirect(), memory8), memory8); break;
      case 0x35: this.andA(this.readAt(this.addrDirectX(), memory8), memory8); break;
      case 0x2d: this.andA(this.readAt(this.addrAbsolute(), memory8), memory8); break;
      case 0x3d: this.andA(this.readAt(this.addrAbsoluteX(false), memory8), memory8); break;
      case 0x39: this.andA(this.readAt(this.addrAbsoluteY(false), memory8), memory8); break;
      case 0x21: this.andA(this.readAt(this.addrIndirectX(), memory8), memory8); break;
      case 0x31: this.andA(this.readAt(this.addrIndirectY(false), memory8), memory8); break;
      case 0x32: this.andA(this.readAt(this.addrIndirect(), memory8), memory8); break;
      case 0x27: this.andA(this.readAt(this.addrIndirectLong(), memory8), memory8); break;
      case 0x37: this.andA(this.readAt(this.addrIndirectLongY(), memory8), memory8); break;
      case 0x2f: this.andA(this.readAt(this.addrLong(), memory8), memory8); break;
      case 0x3f: this.andA(this.readAt(this.addrLongX(), memory8), memory8); break;
      case 0x23: this.andA(this.readAt(this.addrStackRelative(), memory8), memory8); break;
      case 0x33: this.andA(this.readAt(this.addrStackRelativeY(), memory8), memory8); break;

      case 0x49: this.eorA(this.immediate(memory8), memory8); break;
      case 0x45: this.eorA(this.readAt(this.addrDirect(), memory8), memory8); break;
      case 0x55: this.eorA(this.readAt(this.addrDirectX(), memory8), memory8); break;
      case 0x4d: this.eorA(this.readAt(this.addrAbsolute(), memory8), memory8); break;
      case 0x5d: this.eorA(this.readAt(this.addrAbsoluteX(false), memory8), memory8); break;
      case 0x59: this.eorA(this.readAt(this.addrAbsoluteY(false), memory8), memory8); break;
      case 0x41: this.eorA(this.readAt(this.addrIndirectX(), memory8), memory8); break;
      case 0x51: this.eorA(this.readAt(this.addrIndirectY(false), memory8), memory8); break;
      case 0x52: this.eorA(this.readAt(this.addrIndirect(), memory8), memory8); break;
      case 0x47: this.eorA(this.readAt(this.addrIndirectLong(), memory8), memory8); break;
      case 0x57: this.eorA(this.readAt(this.addrIndirectLongY(), memory8), memory8); break;
      case 0x4f: this.eorA(this.readAt(this.addrLong(), memory8), memory8); break;
      case 0x5f: this.eorA(this.readAt(this.addrLongX(), memory8), memory8); break;
      case 0x43: this.eorA(this.readAt(this.addrStackRelative(), memory8), memory8); break;
      case 0x53: this.eorA(this.readAt(this.addrStackRelativeY(), memory8), memory8); break;

      case 0x09: this.oraA(this.immediate(memory8), memory8); break;
      case 0x05: this.oraA(this.readAt(this.addrDirect(), memory8), memory8); break;
      case 0x15: this.oraA(this.readAt(this.addrDirectX(), memory8), memory8); break;
      case 0x0d: this.oraA(this.readAt(this.addrAbsolute(), memory8), memory8); break;
      case 0x1d: this.oraA(this.readAt(this.addrAbsoluteX(false), memory8), memory8); break;
      case 0x19: this.oraA(this.readAt(this.addrAbsoluteY(false), memory8), memory8); break;
      case 0x01: this.oraA(this.readAt(this.addrIndirectX(), memory8), memory8); break;
      case 0x11: this.oraA(this.readAt(this.addrIndirectY(false), memory8), memory8); break;
      case 0x12: this.oraA(this.readAt(this.addrIndirect(), memory8), memory8); break;
      case 0x07: this.oraA(this.readAt(this.addrIndirectLong(), memory8), memory8); break;
      case 0x17: this.oraA(this.readAt(this.addrIndirectLongY(), memory8), memory8); break;
      case 0x0f: this.oraA(this.readAt(this.addrLong(), memory8), memory8); break;
      case 0x1f: this.oraA(this.readAt(this.addrLongX(), memory8), memory8); break;
      case 0x03: this.oraA(this.readAt(this.addrStackRelative(), memory8), memory8); break;
      case 0x13: this.oraA(this.readAt(this.addrStackRelativeY(), memory8), memory8); break;

      case 0x89: this.bit(this.immediate(memory8), true); break;
      case 0x24: this.bit(this.readAt(this.addrDirect(), memory8), false); break;
      case 0x34: this.bit(this.readAt(this.addrDirectX(), memory8), false); break;
      case 0x2c: this.bit(this.readAt(this.addrAbsolute(), memory8), false); break;
      case 0x3c: this.bit(this.readAt(this.addrAbsoluteX(false), memory8), false); break;

      case 0x04: this.testBits(this.addrDirect(), true); break;     // TSB
      case 0x0c: this.testBits(this.addrAbsolute(), true); break;
      case 0x14: this.testBits(this.addrDirect(), false); break;    // TRB
      case 0x1c: this.testBits(this.addrAbsolute(), false); break;

      // ---- Shifts and increments ----
      case 0x0a: this.a = this.applyToA(this.asl); break;
      case 0x06: this.modify(this.addrDirect(), this.asl.bind(this)); break;
      case 0x16: this.modify(this.addrDirectX(), this.asl.bind(this)); break;
      case 0x0e: this.modify(this.addrAbsolute(), this.asl.bind(this)); break;
      case 0x1e: this.modify(this.addrAbsoluteX(true), this.asl.bind(this)); break;

      case 0x4a: this.a = this.applyToA(this.lsr); break;
      case 0x46: this.modify(this.addrDirect(), this.lsr.bind(this)); break;
      case 0x56: this.modify(this.addrDirectX(), this.lsr.bind(this)); break;
      case 0x4e: this.modify(this.addrAbsolute(), this.lsr.bind(this)); break;
      case 0x5e: this.modify(this.addrAbsoluteX(true), this.lsr.bind(this)); break;

      case 0x2a: this.a = this.applyToA(this.rol); break;
      case 0x26: this.modify(this.addrDirect(), this.rol.bind(this)); break;
      case 0x36: this.modify(this.addrDirectX(), this.rol.bind(this)); break;
      case 0x2e: this.modify(this.addrAbsolute(), this.rol.bind(this)); break;
      case 0x3e: this.modify(this.addrAbsoluteX(true), this.rol.bind(this)); break;

      case 0x6a: this.a = this.applyToA(this.ror); break;
      case 0x66: this.modify(this.addrDirect(), this.ror.bind(this)); break;
      case 0x76: this.modify(this.addrDirectX(), this.ror.bind(this)); break;
      case 0x6e: this.modify(this.addrAbsolute(), this.ror.bind(this)); break;
      case 0x7e: this.modify(this.addrAbsoluteX(true), this.ror.bind(this)); break;

      case 0x1a: this.a = this.applyToA(this.inc); break;
      case 0xe6: this.modify(this.addrDirect(), this.inc.bind(this)); break;
      case 0xf6: this.modify(this.addrDirectX(), this.inc.bind(this)); break;
      case 0xee: this.modify(this.addrAbsolute(), this.inc.bind(this)); break;
      case 0xfe: this.modify(this.addrAbsoluteX(true), this.inc.bind(this)); break;

      case 0x3a: this.a = this.applyToA(this.dec); break;
      case 0xc6: this.modify(this.addrDirect(), this.dec.bind(this)); break;
      case 0xd6: this.modify(this.addrDirectX(), this.dec.bind(this)); break;
      case 0xce: this.modify(this.addrAbsolute(), this.dec.bind(this)); break;
      case 0xde: this.modify(this.addrAbsoluteX(true), this.dec.bind(this)); break;

      case 0xe8: this.x = this.inc(this.x, index8); break;
      case 0xca: this.x = this.dec(this.x, index8); break;
      case 0xc8: this.y = this.inc(this.y, index8); break;
      case 0x88: this.y = this.dec(this.y, index8); break;

      // ---- Branches and jumps ----
      case 0x10: this.branch((this.p & FLAG_N) === 0); break;
      case 0x30: this.branch((this.p & FLAG_N) !== 0); break;
      case 0x50: this.branch((this.p & FLAG_V) === 0); break;
      case 0x70: this.branch((this.p & FLAG_V) !== 0); break;
      case 0x90: this.branch((this.p & FLAG_C) === 0); break;
      case 0xb0: this.branch((this.p & FLAG_C) !== 0); break;
      case 0xd0: this.branch((this.p & FLAG_Z) === 0); break;
      case 0xf0: this.branch((this.p & FLAG_Z) !== 0); break;
      case 0x80: this.branch(true); break;                          // BRA
      case 0x82: {                                                  // BRL
        const offset = (this.fetch16() << 16) >> 16;
        this.pc = (this.pc + offset) & 0xffff;
        break;
      }

      case 0x4c: this.pc = this.fetch16(); break;                   // JMP a
      case 0x6c: {                                                  // JMP (a)
        const pointer = this.fetch16();
        this.pc = this.read16(0, pointer);
        break;
      }
      case 0x7c: {                                                  // JMP (a,X)
        const pointer = (this.fetch16() + this.x) & 0xffff;
        this.pc = this.read16(this.pbr, pointer);
        break;
      }
      case 0xdc: {                                                  // JML [a]
        const pointer = this.fetch16();
        this.pc = this.read16(0, pointer);
        this.pbr = this.read8(0, pointer + 2);
        break;
      }
      case 0x5c: {                                                  // JML al
        const target = this.fetch24();
        this.pc = target & 0xffff;
        this.pbr = (target >> 16) & 0xff;
        break;
      }

      case 0x20: {                                                  // JSR a
        const target = this.fetch16();
        this.push16((this.pc - 1) & 0xffff);
        this.pc = target;
        break;
      }
      case 0xfc: {                                                  // JSR (a,X)
        const pointer = this.fetch16();
        this.push16((this.pc - 1) & 0xffff);
        this.pc = this.read16(this.pbr, (pointer + this.x) & 0xffff);
        break;
      }
      case 0x22: {                                                  // JSL al
        const target = this.fetch24();
        this.push8(this.pbr);
        this.push16((this.pc - 1) & 0xffff);
        this.pc = target & 0xffff;
        this.pbr = (target >> 16) & 0xff;
        break;
      }
      case 0x60: this.pc = (this.pull16() + 1) & 0xffff; break;     // RTS
      case 0x6b:                                                    // RTL
        this.pc = (this.pull16() + 1) & 0xffff;
        this.pbr = this.pull8();
        break;
      case 0x40:                                                    // RTI
        this.p = this.pull8();
        this.pc = this.pull16();
        if (!this.emulation) this.pbr = this.pull8();
        this.applyWidths();
        break;

      case 0x00:                                                    // BRK
        this.fetch8();
        this.interrupt(VECTOR_BRK_N, VECTOR_IRQ_E, true);
        break;
      case 0x02:                                                    // COP
        this.fetch8();
        this.interrupt(VECTOR_COP_N, VECTOR_COP_E, false);
        break;

      // ---- Stack ----
      case 0x48: this.pushWidth(this.a, memory8); break;             // PHA
      case 0xda: this.pushWidth(this.x, index8); break;              // PHX
      case 0x5a: this.pushWidth(this.y, index8); break;              // PHY
      case 0x08: this.push8(this.p); break;                          // PHP
      case 0x8b: this.push8(this.dbr); break;                        // PHB
      case 0x0b: this.push16(this.dp); break;                        // PHD
      case 0x4b: this.push8(this.pbr); break;                        // PHK
      case 0xf4: this.push16(this.fetch16()); break;                 // PEA
      case 0xd4: this.push16(this.read16(0, this.addrDirect())); break;   // PEI
      case 0x62: {                                                   // PER
        const offset = (this.fetch16() << 16) >> 16;
        this.push16((this.pc + offset) & 0xffff);
        break;
      }

      case 0x68:                                                     // PLA
        this.a = this.pullWidth(memory8, this.a);
        this.setZN(memory8 ? (this.a & 0xff) : this.a, memory8);
        break;
      case 0xfa:                                                     // PLX
        this.x = this.pullWidth(index8, this.x);
        this.setZN(this.x, index8);
        break;
      case 0x7a:                                                     // PLY
        this.y = this.pullWidth(index8, this.y);
        this.setZN(this.y, index8);
        break;
      case 0x28:                                                     // PLP
        this.p = this.pull8();
        this.applyWidths();
        break;
      case 0xab:                                                     // PLB
        this.dbr = this.pull8();
        this.setZN8(this.dbr);
        break;
      case 0x2b:                                                     // PLD
        this.dp = this.pull16();
        this.setZN16(this.dp);
        break;

      // ---- Transfers ----
      case 0xaa:                                                     // TAX
        this.x = index8 ? (this.a & 0xff) : this.a;
        this.setZN(this.x, index8);
        break;
      case 0xa8:                                                     // TAY
        this.y = index8 ? (this.a & 0xff) : this.a;
        this.setZN(this.y, index8);
        break;
      case 0x8a:                                                     // TXA
        if (memory8) this.a = (this.a & 0xff00) | (this.x & 0xff);
        else this.a = this.x;
        this.setZN(memory8 ? (this.a & 0xff) : this.a, memory8);
        break;
      case 0x98:                                                     // TYA
        if (memory8) this.a = (this.a & 0xff00) | (this.y & 0xff);
        else this.a = this.y;
        this.setZN(memory8 ? (this.a & 0xff) : this.a, memory8);
        break;
      case 0x9b: this.y = index8 ? (this.x & 0xff) : this.x; this.setZN(this.y, index8); break;  // TXY
      case 0xbb: this.x = index8 ? (this.y & 0xff) : this.y; this.setZN(this.x, index8); break;  // TYX
      case 0xba:                                                     // TSX
        this.x = index8 ? (this.sp & 0xff) : this.sp;
        this.setZN(this.x, index8);
        break;
      case 0x9a:                                                     // TXS
        this.sp = this.emulation ? (0x0100 | (this.x & 0xff)) : this.x;
        break;
      case 0x5b: this.dp = this.a; this.setZN16(this.dp); break;     // TCD
      case 0x7b: this.a = this.dp; this.setZN16(this.a); break;      // TDC
      case 0x1b:                                                     // TCS
        this.sp = this.emulation ? (0x0100 | (this.a & 0xff)) : this.a;
        break;
      case 0x3b: this.a = this.sp; this.setZN16(this.a); break;      // TSC

      case 0xeb: {                                                   // XBA
        const low = this.a & 0xff;
        this.a = ((this.a >> 8) & 0xff) | (low << 8);
        this.setZN8(this.a & 0xff);
        break;
      }

      // ---- Flags and modes ----
      case 0x18: this.p &= ~FLAG_C; break;
      case 0x38: this.p |= FLAG_C; break;
      case 0x58: this.p &= ~FLAG_I; break;
      case 0x78: this.p |= FLAG_I; break;
      case 0xb8: this.p &= ~FLAG_V; break;
      case 0xd8: this.p &= ~FLAG_D; break;
      case 0xf8: this.p |= FLAG_D; break;

      case 0xc2: this.p &= ~this.fetch8(); this.applyWidths(); break;   // REP
      case 0xe2: this.p |= this.fetch8(); this.applyWidths(); break;    // SEP

      case 0xfb: {                                                   // XCE
        const carry = (this.p & FLAG_C) !== 0;
        this.setFlag(FLAG_C, this.emulation);
        this.emulation = carry;
        this.applyWidths();
        break;
      }

      // ---- Block moves ----
      case 0x54: this.blockMove(1); break;                           // MVN
      case 0x44: this.blockMove(-1); break;                          // MVP

      case 0xea: break;                                              // NOP
      case 0x42: this.fetch8(); break;                               // WDM
      case 0xcb: this.waiting = true; break;                         // WAI
      case 0xdb: this.stopped = true; break;                         // STP

      default:
        // Every opcode is defined on this chip, so this is unreachable.
        break;
    }
  }

  // ---- Small helpers used by the dispatch table ----

  immediate(is8) {
    return is8 ? this.fetch8() : this.fetch16();
  }

  readAt(address, is8) {
    return this.readWidth((address >>> 16) & 0xff, address, is8);
  }

  loadA(value, is8) {
    if (is8) this.a = (this.a & 0xff00) | (value & 0xff);
    else this.a = value & 0xffff;
    this.setZN(is8 ? (value & 0xff) : value, is8);
  }

  storeA(address, is8) {
    this.writeWidth((address >>> 16) & 0xff, address, this.a, is8);
  }

  storeValue(address, value, is8) {
    this.writeWidth((address >>> 16) & 0xff, address, value, is8);
  }

  andA(value, is8) {
    if (is8) this.a = (this.a & 0xff00) | ((this.a & value) & 0xff);
    else this.a &= value;
    this.setZN(is8 ? (this.a & 0xff) : this.a, is8);
  }

  eorA(value, is8) {
    if (is8) this.a = (this.a & 0xff00) | ((this.a ^ value) & 0xff);
    else this.a ^= value;
    this.setZN(is8 ? (this.a & 0xff) : this.a, is8);
  }

  oraA(value, is8) {
    if (is8) this.a = (this.a & 0xff00) | ((this.a | value) & 0xff);
    else this.a |= value;
    this.setZN(is8 ? (this.a & 0xff) : this.a, is8);
  }

  /** Run an accumulator-mode shift, preserving the high byte in 8-bit mode. */
  applyToA(operation) {
    const is8 = this.memory8;
    if (is8) {
      const result = operation.call(this, this.a & 0xff, true);
      return (this.a & 0xff00) | (result & 0xff);
    }
    return operation.call(this, this.a, false) & 0xffff;
  }

  pushWidth(value, is8) {
    if (is8) this.push8(value);
    else this.push16(value);
  }

  pullWidth(is8, previous) {
    if (is8) return (previous & 0xff00) | this.pull8();
    return this.pull16();
  }

  /**
   * MVN/MVP copy C+1 bytes between banks. The whole block runs here rather
   * than one byte per instruction; the cycle count is charged accordingly.
   */
  blockMove(direction) {
    const destBank = this.fetch8();
    const sourceBank = this.fetch8();
    this.dbr = destBank;

    let count = this.a & 0xffff;
    let moved = 0;
    do {
      const value = this.read8(sourceBank, this.x);
      this.write8(destBank, this.y, value);
      this.x = (this.x + direction) & (this.index8 ? 0xff : 0xffff);
      this.y = (this.y + direction) & (this.index8 ? 0xff : 0xffff);
      count = (count - 1) & 0xffff;
      moved++;
    } while (count !== 0xffff);

    this.a = 0xffff;
    // Seven cycles per byte, minus the base already charged for the opcode.
    this.extra += moved * 7 - 7;
  }

  saveState() {
    return {
      a: this.a, x: this.x, y: this.y, sp: this.sp, dp: this.dp,
      pc: this.pc, pbr: this.pbr, dbr: this.dbr, p: this.p,
      emulation: this.emulation, cycles: this.cycles,
      stopped: this.stopped, waiting: this.waiting,
      nmiPending: this.nmiPending, irqLine: this.irqLine,
    };
  }

  loadState(s) { Object.assign(this, s); }
}

// Base cycle counts. WIDTH_M/WIDTH_X mark the opcodes that cost one more
// cycle when the corresponding register is 16 bits wide.
const CYCLES = new Uint8Array([
  7, 6, 7, 4, 5, 3, 5, 6, 3, 2, 2, 4, 6, 4, 6, 5,   // 00
  2, 5, 5, 7, 5, 4, 6, 6, 2, 4, 2, 2, 6, 4, 7, 5,   // 10
  6, 6, 8, 4, 3, 3, 5, 6, 4, 2, 2, 5, 4, 4, 6, 5,   // 20
  2, 5, 5, 7, 4, 4, 6, 6, 2, 4, 2, 2, 4, 4, 7, 5,   // 30
  6, 6, 2, 4, 7, 3, 5, 6, 3, 2, 2, 3, 3, 4, 6, 5,   // 40
  2, 5, 5, 7, 7, 4, 6, 6, 2, 4, 3, 2, 4, 4, 7, 5,   // 50
  6, 6, 6, 4, 3, 3, 5, 6, 4, 2, 2, 6, 5, 4, 6, 5,   // 60
  2, 5, 5, 7, 4, 4, 6, 6, 2, 4, 4, 2, 6, 4, 7, 5,   // 70
  2, 6, 3, 4, 3, 3, 3, 6, 2, 2, 2, 3, 4, 4, 4, 5,   // 80
  2, 6, 5, 7, 4, 4, 4, 6, 2, 5, 2, 2, 4, 5, 5, 5,   // 90
  2, 6, 2, 4, 3, 3, 3, 6, 2, 2, 2, 4, 4, 4, 4, 5,   // a0
  2, 5, 5, 7, 4, 4, 4, 6, 2, 4, 2, 2, 4, 4, 4, 5,   // b0
  2, 6, 3, 4, 3, 3, 5, 6, 2, 2, 2, 3, 4, 4, 6, 5,   // c0
  2, 5, 5, 7, 6, 4, 6, 6, 2, 4, 3, 3, 6, 4, 7, 5,   // d0
  2, 6, 3, 4, 3, 3, 5, 6, 2, 2, 2, 3, 4, 4, 6, 5,   // e0
  2, 5, 5, 7, 5, 4, 6, 6, 2, 4, 4, 2, 6, 4, 7, 5,   // f0
]);

const WIDTH_M = new Uint8Array(256);
const WIDTH_X = new Uint8Array(256);

// Opcodes whose operand is accumulator-width.
for (const opcode of [
  0x09, 0x05, 0x15, 0x0d, 0x1d, 0x19, 0x01, 0x11, 0x12, 0x07, 0x17, 0x0f, 0x1f, 0x03, 0x13,
  0x29, 0x25, 0x35, 0x2d, 0x3d, 0x39, 0x21, 0x31, 0x32, 0x27, 0x37, 0x2f, 0x3f, 0x23, 0x33,
  0x49, 0x45, 0x55, 0x4d, 0x5d, 0x59, 0x41, 0x51, 0x52, 0x47, 0x57, 0x4f, 0x5f, 0x43, 0x53,
  0x69, 0x65, 0x75, 0x6d, 0x7d, 0x79, 0x61, 0x71, 0x72, 0x67, 0x77, 0x6f, 0x7f, 0x63, 0x73,
  0xe9, 0xe5, 0xf5, 0xed, 0xfd, 0xf9, 0xe1, 0xf1, 0xf2, 0xe7, 0xf7, 0xef, 0xff, 0xe3, 0xf3,
  0xc9, 0xc5, 0xd5, 0xcd, 0xdd, 0xd9, 0xc1, 0xd1, 0xd2, 0xc7, 0xd7, 0xcf, 0xdf, 0xc3, 0xd3,
  0xa9, 0xa5, 0xb5, 0xad, 0xbd, 0xb9, 0xa1, 0xb1, 0xb2, 0xa7, 0xb7, 0xaf, 0xbf, 0xa3, 0xb3,
  0x85, 0x95, 0x8d, 0x9d, 0x99, 0x81, 0x91, 0x92, 0x87, 0x97, 0x8f, 0x9f, 0x83, 0x93,
  0x64, 0x74, 0x9c, 0x9e,
  0x89, 0x24, 0x34, 0x2c, 0x3c,
  0x48, 0x68,
]) WIDTH_M[opcode] = 1;

// Read-modify-write opcodes cost two extra cycles at 16 bits, not one, so the
// base table already includes one and this adds the other.
for (const opcode of [
  0x06, 0x16, 0x0e, 0x1e, 0x46, 0x56, 0x4e, 0x5e,
  0x26, 0x36, 0x2e, 0x3e, 0x66, 0x76, 0x6e, 0x7e,
  0xe6, 0xf6, 0xee, 0xfe, 0xc6, 0xd6, 0xce, 0xde,
  0x04, 0x0c, 0x14, 0x1c,
]) WIDTH_M[opcode] = 1;

// Opcodes whose operand is index-width.
for (const opcode of [
  0xa2, 0xa6, 0xb6, 0xae, 0xbe,
  0xa0, 0xa4, 0xb4, 0xac, 0xbc,
  0x86, 0x96, 0x8e, 0x84, 0x94, 0x8c,
  0xe0, 0xe4, 0xec, 0xc0, 0xc4, 0xcc,
  0xda, 0xfa, 0x5a, 0x7a,
]) WIDTH_X[opcode] = 1;

export { CYCLES };
