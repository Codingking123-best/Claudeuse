// ARM CPU core, covering both of the DS's processors.
//
// The ARM7TDMI (ARMv4T) and the ARM946E-S (ARMv5TE) share the bulk of their
// instruction set, so one core implements both and gates the v5 additions —
// BLX, CLZ, LDRD/STRD, the saturating and packed-halfword multiplies — on a
// flag. Both ARM and Thumb states are implemented.
//
// Timing is instruction-level: each instruction reports an approximate cycle
// count (base cost, plus memory accesses and pipeline refills). The DS's real
// timing depends on bus arbitration between the two CPUs, cache and TCM hits
// and per-region waitstates, none of which is modelled exactly.

// Processor modes (CPSR[4:0]).
export const MODE_USR = 0x10;
export const MODE_FIQ = 0x11;
export const MODE_IRQ = 0x12;
export const MODE_SVC = 0x13;
export const MODE_ABT = 0x17;
export const MODE_UND = 0x1b;
export const MODE_SYS = 0x1f;

// Exception vector offsets.
const VECTOR_RESET = 0x00;
const VECTOR_UNDEFINED = 0x04;
const VECTOR_SWI = 0x08;
const VECTOR_PREFETCH_ABORT = 0x0c;
const VECTOR_DATA_ABORT = 0x10;
const VECTOR_IRQ = 0x18;
const VECTOR_FIQ = 0x1c;

// Indices into the banked-register store.
const BANK_USR = 0;
const BANK_FIQ = 1;
const BANK_IRQ = 2;
const BANK_SVC = 3;
const BANK_ABT = 4;
const BANK_UND = 5;

function bankForMode(mode) {
  switch (mode) {
    case MODE_FIQ: return BANK_FIQ;
    case MODE_IRQ: return BANK_IRQ;
    case MODE_SVC: return BANK_SVC;
    case MODE_ABT: return BANK_ABT;
    case MODE_UND: return BANK_UND;
    default: return BANK_USR;   // USR and SYS share one bank
  }
}

export class ARMCore {
  /**
   * @param {object} bus  read8/read16/read32 and write8/write16/write32
   * @param {object} options
   * @param {boolean} options.v5    enable the ARMv5TE additions (ARM9)
   * @param {string}  options.name  label used in traces
   */
  constructor(bus, options = {}) {
    this.bus = bus;
    this.v5 = Boolean(options.v5);
    this.name = options.name || (this.v5 ? 'ARM9' : 'ARM7');

    this.regs = new Int32Array(16);

    // r8-r14 for USR/SYS and FIQ; r13-r14 only for the other modes. Stored as
    // seven slots per bank so the same save/restore loop serves every mode.
    this.banked = [
      new Int32Array(7), new Int32Array(7), new Int32Array(7),
      new Int32Array(7), new Int32Array(7), new Int32Array(7),
    ];
    this.spsr = new Int32Array(6);

    this.n = false;
    this.z = false;
    this.c = false;
    this.v = false;
    this.q = false;      // sticky saturation, ARMv5TE only

    this.irqDisable = true;
    this.fiqDisable = true;
    this.thumb = false;
    this.mode = MODE_SVC;
    this.bank = BANK_SVC;

    this.pc = 0;             // address of the instruction being executed
    this.branched = false;   // set when an instruction writes r15
    this.halted = false;     // waiting for an interrupt
    this.cycles = 0;

    // Set by the owning system; the core calls it for SWI when HLE is active.
    this.swiHandler = null;
    // Coprocessor 15 (ARM9 only); see cp15.js.
    this.cp15 = null;

    this.exceptionBase = 0;  // 0x00000000 or 0xFFFF0000 depending on CP15
  }

  reset(entry = 0, mode = MODE_SVC) {
    this.regs.fill(0);
    for (const bank of this.banked) bank.fill(0);
    this.spsr.fill(0);

    this.n = this.z = this.c = this.v = this.q = false;
    this.irqDisable = true;
    this.fiqDisable = true;
    this.thumb = false;
    this.mode = mode;
    this.bank = bankForMode(mode);
    this.halted = false;
    this.cycles = 0;
    this.pc = entry >>> 0;
    this.regs[15] = entry | 0;
  }

  // ---- Program status registers ----

  get cpsr() {
    return ((this.n ? 0x80000000 : 0) |
      (this.z ? 0x40000000 : 0) |
      (this.c ? 0x20000000 : 0) |
      (this.v ? 0x10000000 : 0) |
      (this.q ? 0x08000000 : 0) |
      (this.irqDisable ? 0x80 : 0) |
      (this.fiqDisable ? 0x40 : 0) |
      (this.thumb ? 0x20 : 0) |
      this.mode) | 0;
  }

  set cpsr(value) {
    this.n = (value & 0x80000000) !== 0;
    this.z = (value & 0x40000000) !== 0;
    this.c = (value & 0x20000000) !== 0;
    this.v = (value & 0x10000000) !== 0;
    this.q = (value & 0x08000000) !== 0;
    this.irqDisable = (value & 0x80) !== 0;
    this.fiqDisable = (value & 0x40) !== 0;
    this.thumb = (value & 0x20) !== 0;
    this.switchMode(value & 0x1f);
  }

  /** Swap the banked registers over to `mode`. */
  switchMode(mode) {
    const bank = bankForMode(mode);
    this.mode = mode;
    if (bank === this.bank) return;

    const from = this.banked[this.bank];
    const to = this.banked[bank];

    // Only FIQ banks r8-r12; every other mode keeps the USR copies.
    if (this.bank === BANK_FIQ || bank === BANK_FIQ) {
      for (let i = 0; i < 5; i++) from[i] = this.regs[8 + i];
      for (let i = 0; i < 5; i++) this.regs[8 + i] = to[i];
    }
    from[5] = this.regs[13];
    from[6] = this.regs[14];
    this.regs[13] = to[5];
    this.regs[14] = to[6];

    this.bank = bank;
  }

  get currentSpsr() { return this.spsr[this.bank]; }
  set currentSpsr(value) { this.spsr[this.bank] = value | 0; }
  /** USR and SYS have no SPSR; reads of it return the CPSR. */
  get hasSpsr() { return this.bank !== BANK_USR; }

  // ---- Register access ----

  /** Reading r15 sees the value two instructions ahead, as on real hardware. */
  readReg(index) {
    if (index === 15) return (this.pc + (this.thumb ? 4 : 8)) | 0;
    return this.regs[index];
  }

  writeReg(index, value) {
    if (index === 15) {
      this.regs[15] = value | 0;
      this.branched = true;
    } else {
      this.regs[index] = value | 0;
    }
  }

  setNZ(value) {
    this.n = (value & 0x80000000) !== 0;
    this.z = (value | 0) === 0;
  }

  // ---- Exceptions ----

  raiseException(vector, newMode, savedPC) {
    const oldCpsr = this.cpsr;
    this.switchMode(newMode);
    this.currentSpsr = oldCpsr;

    this.regs[14] = savedPC | 0;
    this.irqDisable = true;
    if (newMode === MODE_FIQ) this.fiqDisable = true;
    this.thumb = false;

    this.pc = (this.exceptionBase + vector) >>> 0;
    this.regs[15] = this.pc | 0;
    this.branched = true;
    this.halted = false;
  }

  /**
   * Take an IRQ if one is pending and not masked. Returns true if taken.
   *
   * These are checked between instructions, so `pc` already points at the
   * instruction that would have run next; the handler returns with
   * `SUBS pc, lr, #4`, hence the single word of bias.
   */
  interrupt() {
    if (this.irqDisable) return false;
    this.raiseException(VECTOR_IRQ, MODE_IRQ, this.pc + 4);
    return true;
  }

  fiq() {
    if (this.fiqDisable) return false;
    this.raiseException(VECTOR_FIQ, MODE_FIQ, this.pc + 4);
    return true;
  }

  undefinedInstruction() {
    this.raiseException(VECTOR_UNDEFINED, MODE_UND, this.pc + (this.thumb ? 2 : 4));
  }

  // ---- Condition codes ----

  checkCondition(cond) {
    switch (cond) {
      case 0x0: return this.z;                            // EQ
      case 0x1: return !this.z;                           // NE
      case 0x2: return this.c;                            // CS
      case 0x3: return !this.c;                           // CC
      case 0x4: return this.n;                            // MI
      case 0x5: return !this.n;                           // PL
      case 0x6: return this.v;                            // VS
      case 0x7: return !this.v;                           // VC
      case 0x8: return this.c && !this.z;                 // HI
      case 0x9: return !this.c || this.z;                 // LS
      case 0xa: return this.n === this.v;                 // GE
      case 0xb: return this.n !== this.v;                 // LT
      case 0xc: return !this.z && this.n === this.v;      // GT
      case 0xd: return this.z || this.n !== this.v;       // LE
      default: return true;                               // AL, and NV on v5
    }
  }

  // ---- Execution ----

  /** Execute one instruction. Returns the approximate cycle count. */
  step() {
    if (this.halted) return 1;

    this.branched = false;
    const cost = this.thumb ? this.stepThumb() : this.stepARM();

    if (!this.branched) {
      this.pc = (this.pc + (this.thumb ? 2 : 4)) >>> 0;
    } else {
      // A write to r15 retargets execution; Thumb keeps halfword alignment.
      this.pc = (this.regs[15] >>> 0) & (this.thumb ? ~1 : ~3);
    }
    this.regs[15] = this.pc | 0;

    this.cycles += cost;
    return cost;
  }

  stepARM() {
    const instruction = this.bus.read32(this.pc) | 0;
    const cond = (instruction >>> 28) & 0xf;

    if (cond !== 0xe) {
      if (cond === 0xf) {
        // On ARMv5 the "never" condition encodes the unconditional space,
        // which is where BLX(1) lives. On v4 it is genuinely never executed.
        if (this.v5 && (instruction & 0x0e000000) === 0x0a000000) {
          return this.armBLXImmediate(instruction);
        }
        return 1;
      }
      if (!this.checkCondition(cond)) return 1;
    }

    return this.executeARM(instruction);
  }

  executeARM(instruction) {
    // Decode on bits 27-20 with bits 7-4 disambiguating the crowded spaces.
    const top = (instruction >>> 25) & 0x7;

    switch (top) {
      case 0x0:
      case 0x1: {
        // Data processing, plus the multiply / halfword-transfer / PSR holes.
        if ((instruction & 0x0fffffd0) === 0x012fff10) {
          return this.armBX(instruction);
        }
        if (this.v5 && (instruction & 0x0ff000f0) === 0x01600010) {
          return this.armCLZ(instruction);
        }
        if ((instruction & 0x0fb00ff0) === 0x01000090) {
          return this.armSWP(instruction);
        }
        if ((instruction & 0x0fc000f0) === 0x00000090) {
          return this.armMultiply(instruction);
        }
        if ((instruction & 0x0f8000f0) === 0x00800090) {
          return this.armMultiplyLong(instruction);
        }
        if (this.v5 && (instruction & 0x0f9000f0) === 0x01000050) {
          return this.armSaturatingAddSub(instruction);
        }
        if (this.v5 && (instruction & 0x0f900090) === 0x01000080) {
          return this.armSignedHalfwordMultiply(instruction);
        }
        if ((instruction & 0x0e000090) === 0x00000090) {
          return this.armHalfwordTransfer(instruction);
        }
        if ((instruction & 0x0fbf0fff) === 0x010f0000) {
          return this.armMRS(instruction);
        }
        if ((instruction & 0x0db0f000) === 0x0120f000) {
          return this.armMSR(instruction);
        }
        return this.armDataProcessing(instruction);
      }

      case 0x2:
      case 0x3:
        if (top === 0x3 && (instruction & 0x10) !== 0) {
          // Undefined instruction space.
          this.undefinedInstruction();
          return 3;
        }
        return this.armSingleDataTransfer(instruction);

      case 0x4:
        return this.armBlockDataTransfer(instruction);

      case 0x5:
        return this.armBranch(instruction);

      case 0x6:
        // Coprocessor data transfer; the DS has none that games use.
        return 1;

      case 0x7:
        if ((instruction & 0x0f000000) === 0x0f000000) {
          return this.armSWI(instruction);
        }
        if ((instruction & 0x10) !== 0) {
          return this.armCoprocessorRegisterTransfer(instruction);
        }
        return 1;   // CDP

      default:
        this.undefinedInstruction();
        return 3;
    }
  }

  // ---- ARM: branches ----

  armBranch(instruction) {
    let offset = (instruction & 0x00ffffff) << 8 >> 6;   // sign-extend, times 4
    const link = (instruction & 0x01000000) !== 0;

    if (link) this.regs[14] = (this.pc + 4) | 0;
    this.regs[15] = (this.pc + 8 + offset) | 0;
    this.branched = true;
    return 3;
  }

  armBLXImmediate(instruction) {
    // BLX <label>: bit 24 supplies the extra halfword of the target.
    const offset = ((instruction & 0x00ffffff) << 8 >> 6) |
      ((instruction >>> 24) & 1) << 1;
    this.regs[14] = (this.pc + 4) | 0;
    this.thumb = true;
    this.regs[15] = (this.pc + 8 + offset) | 0;
    this.branched = true;
    return 3;
  }

  armBX(instruction) {
    const target = this.readReg(instruction & 0xf);
    const link = (instruction & 0x000000f0) === 0x30;   // BLX(2)

    if (link) this.regs[14] = (this.pc + 4) | 0;

    this.thumb = (target & 1) !== 0;
    this.regs[15] = target & ~1;
    this.branched = true;
    return 3;
  }

  // ---- ARM: data processing ----

  /**
   * Evaluate the shifter operand. Returns the value; the carry-out is left in
   * `this.shifterCarry` because only the flag-setting forms consume it.
   */
  shifterOperand(instruction, registerShiftAddsFour) {
    this.shifterCarry = this.c;

    if ((instruction & 0x02000000) !== 0) {
      // Immediate: an 8-bit value rotated right by twice a 4-bit field.
      const imm = instruction & 0xff;
      const rotate = ((instruction >>> 8) & 0xf) * 2;
      if (rotate === 0) return imm;
      const value = (imm >>> rotate) | (imm << (32 - rotate));
      this.shifterCarry = (value & 0x80000000) !== 0;
      return value | 0;
    }

    const rm = instruction & 0xf;
    const shiftType = (instruction >>> 5) & 0x3;
    let amount;

    if ((instruction & 0x10) !== 0) {
      // Shift amount from a register: r15 reads four bytes further ahead.
      amount = this.readReg((instruction >>> 8) & 0xf) & 0xff;
      let value = rm === 15 && registerShiftAddsFour
        ? (this.pc + 12) | 0
        : this.readReg(rm);

      if (amount === 0) return value;

      switch (shiftType) {
        case 0:   // LSL
          if (amount < 32) {
            this.shifterCarry = ((value >>> (32 - amount)) & 1) !== 0;
            return value << amount;
          }
          this.shifterCarry = amount === 32 ? (value & 1) !== 0 : false;
          return 0;
        case 1:   // LSR
          if (amount < 32) {
            this.shifterCarry = ((value >>> (amount - 1)) & 1) !== 0;
            return value >>> amount;
          }
          this.shifterCarry = amount === 32 ? (value & 0x80000000) !== 0 : false;
          return 0;
        case 2:   // ASR
          if (amount < 32) {
            this.shifterCarry = ((value >> (amount - 1)) & 1) !== 0;
            return value >> amount;
          }
          this.shifterCarry = (value & 0x80000000) !== 0;
          return value >> 31;
        default: {  // ROR
          const rotate = amount & 31;
          if (rotate === 0) {
            this.shifterCarry = (value & 0x80000000) !== 0;
            return value;
          }
          this.shifterCarry = ((value >>> (rotate - 1)) & 1) !== 0;
          return (value >>> rotate) | (value << (32 - rotate));
        }
      }
    }

    amount = (instruction >>> 7) & 0x1f;
    const value = this.readReg(rm);

    switch (shiftType) {
      case 0:   // LSL
        if (amount === 0) return value;
        this.shifterCarry = ((value >>> (32 - amount)) & 1) !== 0;
        return value << amount;
      case 1:   // LSR #0 means LSR #32
        if (amount === 0) {
          this.shifterCarry = (value & 0x80000000) !== 0;
          return 0;
        }
        this.shifterCarry = ((value >>> (amount - 1)) & 1) !== 0;
        return value >>> amount;
      case 2:   // ASR #0 means ASR #32
        if (amount === 0) {
          this.shifterCarry = (value & 0x80000000) !== 0;
          return value >> 31;
        }
        this.shifterCarry = ((value >> (amount - 1)) & 1) !== 0;
        return value >> amount;
      default:  // ROR #0 means RRX, a 33-bit rotate through carry
        if (amount === 0) {
          const carryIn = this.c ? 0x80000000 : 0;
          this.shifterCarry = (value & 1) !== 0;
          return (value >>> 1) | carryIn;
        }
        this.shifterCarry = ((value >>> (amount - 1)) & 1) !== 0;
        return (value >>> amount) | (value << (32 - amount));
    }
  }

  armDataProcessing(instruction) {
    const opcode = (instruction >>> 21) & 0xf;
    const setFlags = (instruction & 0x00100000) !== 0;
    const rn = (instruction >>> 16) & 0xf;
    const rd = (instruction >>> 12) & 0xf;

    const usesRegisterShift = (instruction & 0x02000010) === 0x00000010;
    const operand2 = this.shifterOperand(instruction, true);
    const a = rn === 15 && usesRegisterShift ? (this.pc + 12) | 0 : this.readReg(rn);

    let result = 0;
    let writeResult = true;
    let logical = true;

    switch (opcode) {
      case 0x0: result = a & operand2; break;                       // AND
      case 0x1: result = a ^ operand2; break;                       // EOR
      case 0x2: result = this.subtract(a, operand2, setFlags); logical = false; break;
      case 0x3: result = this.subtract(operand2, a, setFlags); logical = false; break;
      case 0x4: result = this.add(a, operand2, setFlags); logical = false; break;
      case 0x5: result = this.addWithCarry(a, operand2, setFlags); logical = false; break;
      case 0x6: result = this.subtractWithCarry(a, operand2, setFlags); logical = false; break;
      case 0x7: result = this.subtractWithCarry(operand2, a, setFlags); logical = false; break;
      case 0x8: result = a & operand2; writeResult = false; break;  // TST
      case 0x9: result = a ^ operand2; writeResult = false; break;  // TEQ
      case 0xa: result = this.subtract(a, operand2, true); writeResult = false; logical = false; break;
      case 0xb: result = this.add(a, operand2, true); writeResult = false; logical = false; break;
      case 0xc: result = a | operand2; break;                       // ORR
      case 0xd: result = operand2; break;                           // MOV
      case 0xe: result = a & ~operand2; break;                      // BIC
      default: result = ~operand2; break;                           // MVN
    }

    if (setFlags) {
      if (rd === 15 && writeResult) {
        // Returning from an exception: restore the CPSR from the SPSR.
        if (this.hasSpsr) this.cpsr = this.currentSpsr;
      } else {
        this.setNZ(result);
        if (logical) this.c = this.shifterCarry;
      }
    }

    if (writeResult) this.writeReg(rd, result);

    let cost = 1;
    if (usesRegisterShift) cost++;
    if (rd === 15 && writeResult) cost += 2;
    return cost;
  }

  add(a, b, setFlags) {
    const result = (a + b) | 0;
    if (setFlags) {
      this.c = ((a >>> 0) + (b >>> 0)) > 0xffffffff;
      this.v = ((~(a ^ b) & (a ^ result)) & 0x80000000) !== 0;
    }
    return result;
  }

  addWithCarry(a, b, setFlags) {
    const carry = this.c ? 1 : 0;
    const result = (a + b + carry) | 0;
    if (setFlags) {
      this.c = ((a >>> 0) + (b >>> 0) + carry) > 0xffffffff;
      this.v = ((~(a ^ b) & (a ^ result)) & 0x80000000) !== 0;
    }
    return result;
  }

  subtract(a, b, setFlags) {
    const result = (a - b) | 0;
    if (setFlags) {
      this.c = (a >>> 0) >= (b >>> 0);
      this.v = (((a ^ b) & (a ^ result)) & 0x80000000) !== 0;
    }
    return result;
  }

  subtractWithCarry(a, b, setFlags) {
    const borrow = this.c ? 0 : 1;
    const result = (a - b - borrow) | 0;
    if (setFlags) {
      this.c = (a >>> 0) >= ((b >>> 0) + borrow);
      this.v = (((a ^ b) & (a ^ result)) & 0x80000000) !== 0;
    }
    return result;
  }

  // ---- ARM: status register transfers ----

  armMRS(instruction) {
    const rd = (instruction >>> 12) & 0xf;
    const useSpsr = (instruction & 0x00400000) !== 0;
    this.writeReg(rd, useSpsr && this.hasSpsr ? this.currentSpsr : this.cpsr);
    return 1;
  }

  armMSR(instruction) {
    const useSpsr = (instruction & 0x00400000) !== 0;
    const fieldMask = (instruction >>> 16) & 0xf;

    let value;
    if ((instruction & 0x02000000) !== 0) {
      const imm = instruction & 0xff;
      const rotate = ((instruction >>> 8) & 0xf) * 2;
      value = rotate === 0 ? imm : ((imm >>> rotate) | (imm << (32 - rotate)));
    } else {
      value = this.readReg(instruction & 0xf);
    }

    let mask = 0;
    if (fieldMask & 1) mask |= 0x000000ff;
    if (fieldMask & 2) mask |= 0x0000ff00;
    if (fieldMask & 4) mask |= 0x00ff0000;
    if (fieldMask & 8) mask |= 0xff000000;

    // User mode may only change the condition flags.
    if (!useSpsr && this.mode === MODE_USR) mask &= 0xff000000;

    if (useSpsr) {
      if (this.hasSpsr) {
        this.currentSpsr = (this.currentSpsr & ~mask) | (value & mask);
      }
    } else {
      this.cpsr = (this.cpsr & ~mask) | (value & mask);
    }
    return 1;
  }

  // ---- ARM: multiplies ----

  armMultiply(instruction) {
    const rd = (instruction >>> 16) & 0xf;
    const rn = (instruction >>> 12) & 0xf;
    const rs = (instruction >>> 8) & 0xf;
    const rm = instruction & 0xf;
    const accumulate = (instruction & 0x00200000) !== 0;
    const setFlags = (instruction & 0x00100000) !== 0;

    let result = Math.imul(this.readReg(rm), this.readReg(rs)) | 0;
    if (accumulate) result = (result + this.readReg(rn)) | 0;

    this.writeReg(rd, result);
    if (setFlags) this.setNZ(result);
    return accumulate ? 4 : 3;
  }

  armMultiplyLong(instruction) {
    const rdHi = (instruction >>> 16) & 0xf;
    const rdLo = (instruction >>> 12) & 0xf;
    const rs = (instruction >>> 8) & 0xf;
    const rm = instruction & 0xf;
    const signed = (instruction & 0x00400000) !== 0;
    const accumulate = (instruction & 0x00200000) !== 0;
    const setFlags = (instruction & 0x00100000) !== 0;

    const a = this.readReg(rm);
    const b = this.readReg(rs);

    // 64-bit products via BigInt: exact, and these instructions are rare
    // enough that the cost does not matter.
    let product = signed
      ? BigInt(a) * BigInt(b)
      : BigInt(a >>> 0) * BigInt(b >>> 0);

    if (accumulate) {
      const existing = (BigInt(this.readReg(rdHi) >>> 0) << 32n) |
        BigInt(this.readReg(rdLo) >>> 0);
      product += existing;
    }

    product &= 0xffffffffffffffffn;
    const lo = Number(product & 0xffffffffn) | 0;
    const hi = Number((product >> 32n) & 0xffffffffn) | 0;

    this.writeReg(rdLo, lo);
    this.writeReg(rdHi, hi);

    if (setFlags) {
      this.n = (hi & 0x80000000) !== 0;
      this.z = lo === 0 && hi === 0;
    }
    return accumulate ? 5 : 4;
  }

  /** ARMv5TE QADD/QSUB/QDADD/QDSUB. */
  armSaturatingAddSub(instruction) {
    const opcode = (instruction >>> 21) & 0x3;
    const rn = (instruction >>> 16) & 0xf;
    const rd = (instruction >>> 12) & 0xf;
    const rm = instruction & 0xf;

    const a = this.readReg(rm);
    let b = this.readReg(rn);

    // The doubling forms saturate the doubled operand first.
    if (opcode === 2 || opcode === 3) b = this.saturate(BigInt(b) * 2n);

    const sum = opcode === 1 || opcode === 3
      ? BigInt(a) - BigInt(b)
      : BigInt(a) + BigInt(b);

    this.writeReg(rd, this.saturate(sum));
    return 1;
  }

  saturate(value) {
    if (value > 0x7fffffffn) { this.q = true; return 0x7fffffff; }
    if (value < -0x80000000n) { this.q = true; return -0x80000000 | 0; }
    return Number(value) | 0;
  }

  /** ARMv5TE SMLAxy / SMLAWy / SMULWy / SMLALxy / SMULxy. */
  armSignedHalfwordMultiply(instruction) {
    const opcode = (instruction >>> 21) & 0x3;
    const rd = (instruction >>> 16) & 0xf;
    const rn = (instruction >>> 12) & 0xf;
    const rs = (instruction >>> 8) & 0xf;
    const rm = instruction & 0xf;
    const x = (instruction & 0x20) !== 0;   // which half of Rm
    const y = (instruction & 0x40) !== 0;   // which half of Rs

    const half = (value, high) => (high ? value >> 16 : (value << 16) >> 16);
    const a = this.readReg(rm);
    const b = this.readReg(rs);

    switch (opcode) {
      case 0: {   // SMLAxy
        const product = Math.imul(half(a, x), half(b, y)) | 0;
        const accumulator = this.readReg(rn);
        const result = (product + accumulator) | 0;
        // Overflow of the accumulate step is sticky, not saturating.
        if (((~(product ^ accumulator) & (product ^ result)) & 0x80000000) !== 0) {
          this.q = true;
        }
        this.writeReg(rd, result);
        break;
      }
      case 1: {   // SMLAWy / SMULWy: 32x16 keeping the top 32 bits of 48
        const product = Number((BigInt(a) * BigInt(half(b, y))) >> 16n) | 0;
        if (x) {
          this.writeReg(rd, product);            // SMULWy
        } else {
          const accumulator = this.readReg(rn);
          const result = (product + accumulator) | 0;
          if (((~(product ^ accumulator) & (product ^ result)) & 0x80000000) !== 0) {
            this.q = true;
          }
          this.writeReg(rd, result);             // SMLAWy
        }
        break;
      }
      case 2: {   // SMLALxy
        const product = BigInt(Math.imul(half(a, x), half(b, y)));
        const existing = (BigInt(this.readReg(rd) >>> 0) << 32n) |
          BigInt(this.readReg(rn) >>> 0);
        const total = BigInt.asUintN(64, existing + product);
        this.writeReg(rn, Number(total & 0xffffffffn) | 0);
        this.writeReg(rd, Number(total >> 32n) | 0);
        break;
      }
      default:    // SMULxy
        this.writeReg(rd, Math.imul(half(a, x), half(b, y)) | 0);
        break;
    }
    return 2;
  }

  armCLZ(instruction) {
    const rd = (instruction >>> 12) & 0xf;
    const value = this.readReg(instruction & 0xf);
    this.writeReg(rd, value === 0 ? 32 : Math.clz32(value));
    return 1;
  }

  // ---- ARM: memory ----

  armSWP(instruction) {
    const rn = (instruction >>> 16) & 0xf;
    const rd = (instruction >>> 12) & 0xf;
    const rm = instruction & 0xf;
    const byte = (instruction & 0x00400000) !== 0;

    const address = this.readReg(rn) >>> 0;
    const source = this.readReg(rm);

    if (byte) {
      const old = this.bus.read8(address);
      this.bus.write8(address, source & 0xff);
      this.writeReg(rd, old);
    } else {
      const old = this.rotatedRead32(address);
      this.bus.write32(address & ~3, source);
      this.writeReg(rd, old);
    }
    return 4;
  }

  /** Unaligned word reads rotate rather than fault. */
  rotatedRead32(address) {
    const value = this.bus.read32(address & ~3) | 0;
    const rotate = (address & 3) * 8;
    if (rotate === 0) return value;
    return ((value >>> rotate) | (value << (32 - rotate))) | 0;
  }

  armSingleDataTransfer(instruction) {
    const preIndex = (instruction & 0x01000000) !== 0;
    const up = (instruction & 0x00800000) !== 0;
    const byte = (instruction & 0x00400000) !== 0;
    const writeBack = (instruction & 0x00200000) !== 0;
    const load = (instruction & 0x00100000) !== 0;
    const rn = (instruction >>> 16) & 0xf;
    const rd = (instruction >>> 12) & 0xf;

    let offset;
    if ((instruction & 0x02000000) !== 0) {
      // Register offset: the immediate-flag meaning is inverted here.
      const saved = this.c;
      offset = this.shifterOperand(instruction & ~0x02000000, false);
      this.c = saved;
    } else {
      offset = instruction & 0xfff;
    }

    const base = this.readReg(rn);
    const offsetAddress = (up ? base + offset : base - offset) | 0;
    const address = (preIndex ? offsetAddress : base) >>> 0;

    let cost = load ? 3 : 2;

    if (load) {
      const value = byte ? this.bus.read8(address) : this.rotatedRead32(address);
      // Write-back happens before the loaded value lands in Rd.
      if (!preIndex || writeBack) {
        if (rn !== rd) this.writeReg(rn, offsetAddress);
      }
      this.writeReg(rd, value);
      if (rd === 15) cost += 2;
    } else {
      const value = rd === 15 ? (this.pc + 12) | 0 : this.readReg(rd);
      if (byte) this.bus.write8(address, value & 0xff);
      else this.bus.write32(address & ~3, value);
      if (!preIndex || writeBack) this.writeReg(rn, offsetAddress);
    }

    return cost;
  }

  armHalfwordTransfer(instruction) {
    const preIndex = (instruction & 0x01000000) !== 0;
    const up = (instruction & 0x00800000) !== 0;
    const immediate = (instruction & 0x00400000) !== 0;
    const writeBack = (instruction & 0x00200000) !== 0;
    const load = (instruction & 0x00100000) !== 0;
    const rn = (instruction >>> 16) & 0xf;
    const rd = (instruction >>> 12) & 0xf;
    const opcode = (instruction >>> 5) & 0x3;

    const offset = immediate
      ? ((instruction & 0xf00) >>> 4) | (instruction & 0xf)
      : this.readReg(instruction & 0xf);

    const base = this.readReg(rn);
    const offsetAddress = (up ? base + offset : base - offset) | 0;
    const address = (preIndex ? offsetAddress : base) >>> 0;

    const commitWriteBack = () => {
      if (!preIndex || writeBack) this.writeReg(rn, offsetAddress);
    };

    if (load) {
      let value;
      switch (opcode) {
        case 1:   // LDRH, rotated when unaligned
          value = this.bus.read16(address & ~1);
          if (address & 1) value = ((value >>> 8) | (value << 24)) >>> 0;
          break;
        case 2:   // LDRSB
          value = (this.bus.read8(address) << 24) >> 24;
          break;
        default:  // LDRSH; an unaligned address behaves as LDRSB
          if (address & 1) value = (this.bus.read8(address) << 24) >> 24;
          else value = (this.bus.read16(address) << 16) >> 16;
          break;
      }
      commitWriteBack();
      this.writeReg(rd, value);
      return 3;
    }

    if (opcode === 1) {   // STRH
      this.bus.write16(address & ~1, this.readReg(rd) & 0xffff);
      commitWriteBack();
      return 2;
    }

    // ARMv5TE LDRD (opcode 2) and STRD (opcode 3) in the store encoding.
    if (this.v5) {
      const even = rd & ~1;
      if (opcode === 2) {
        this.writeReg(even, this.bus.read32(address & ~3));
        this.writeReg(even + 1, this.bus.read32((address + 4) & ~3));
        commitWriteBack();
        return 4;
      }
      this.bus.write32(address & ~3, this.readReg(even));
      this.bus.write32((address + 4) & ~3, this.readReg(even + 1));
      commitWriteBack();
      return 4;
    }

    this.undefinedInstruction();
    return 3;
  }

  armBlockDataTransfer(instruction) {
    const preIndex = (instruction & 0x01000000) !== 0;
    const up = (instruction & 0x00800000) !== 0;
    const useUserBank = (instruction & 0x00400000) !== 0;
    const writeBack = (instruction & 0x00200000) !== 0;
    const load = (instruction & 0x00100000) !== 0;
    const rn = (instruction >>> 16) & 0xf;
    let list = instruction & 0xffff;

    const base = this.readReg(rn);
    let count = 0;
    for (let bits = list; bits !== 0; bits &= bits - 1) count++;

    // An empty list transfers r15 alone and moves the base by a full 16 words.
    const emptyList = count === 0;
    if (emptyList) {
      list = 0x8000;
      count = 16;
    }

    // Registers always go to ascending addresses regardless of direction.
    const size = count * 4;
    let address = up ? base : base - size;
    if (up === preIndex) address += 4;
    address >>>= 0;

    const finalBase = (up ? base + size : base - size) | 0;
    const transfersPC = (list & 0x8000) !== 0;
    // The S bit means "user bank" unless PC is being loaded, where it instead
    // means "restore the CPSR from the SPSR".
    const userBank = useUserBank && !(load && transfersPC);

    const savedMode = this.mode;
    if (userBank && this.bank !== BANK_USR) this.switchMode(MODE_USR);

    if (load) {
      // Write-back is overridden if the base register is itself loaded.
      if (writeBack && (list & (1 << rn)) === 0) this.writeReg(rn, finalBase);

      for (let i = 0; i < 16; i++) {
        if ((list & (1 << i)) === 0) continue;
        const value = this.bus.read32(address) | 0;
        address = (address + 4) >>> 0;
        if (i === 15) {
          this.regs[15] = value & ~1;
          this.branched = true;
          if (this.v5) this.thumb = (value & 1) !== 0;
        } else {
          this.regs[i] = value;
        }
      }
    } else {
      let first = true;
      for (let i = 0; i < 16; i++) {
        if ((list & (1 << i)) === 0) continue;
        const value = i === 15 ? (this.pc + 12) | 0 : this.regs[i];
        this.bus.write32(address, value);
        address = (address + 4) >>> 0;
        // Storing the base register writes its old value only if it is first.
        if (first && writeBack) {
          this.writeReg(rn, finalBase);
          first = false;
        }
        first = false;
      }
      if (writeBack) this.writeReg(rn, finalBase);
    }

    if (userBank && this.mode !== savedMode) this.switchMode(savedMode);

    if (load && transfersPC && useUserBank && this.hasSpsr) {
      this.cpsr = this.currentSpsr;
    }

    if (emptyList && writeBack) {
      this.writeReg(rn, (up ? base + 0x40 : base - 0x40) | 0);
    }

    return count + (load ? 2 : 1) + (load && transfersPC ? 2 : 0);
  }

  // ---- ARM: system ----

  armSWI(instruction) {
    const comment = (instruction >>> 16) & 0xff;
    if (this.swiHandler && this.swiHandler(this, comment)) return 3;
    this.raiseException(VECTOR_SWI, MODE_SVC, this.pc + 4);
    return 3;
  }

  armCoprocessorRegisterTransfer(instruction) {
    const cpNumber = (instruction >>> 8) & 0xf;
    if (cpNumber !== 15 || !this.cp15) return 1;

    const load = (instruction & 0x00100000) !== 0;
    const rd = (instruction >>> 12) & 0xf;
    const opcode1 = (instruction >>> 21) & 0x7;
    const crn = (instruction >>> 16) & 0xf;
    const crm = instruction & 0xf;
    const opcode2 = (instruction >>> 5) & 0x7;

    if (load) {
      this.writeReg(rd, this.cp15.read(opcode1, crn, crm, opcode2));
    } else {
      this.cp15.write(opcode1, crn, crm, opcode2, this.readReg(rd));
    }
    return 2;
  }

  // =========================================================================
  // Thumb
  // =========================================================================

  stepThumb() {
    const instruction = this.bus.read16(this.pc);
    const top = instruction >>> 12;

    switch (top) {
      case 0x0:
      case 0x1:
        return (instruction & 0x1800) === 0x1800
          ? this.thumbAddSubtract(instruction)
          : this.thumbShiftImmediate(instruction);
      case 0x2:
      case 0x3: return this.thumbImmediateOperations(instruction);
      case 0x4:
        if ((instruction & 0x0800) !== 0) return this.thumbLoadPCRelative(instruction);
        if ((instruction & 0x0400) !== 0) return this.thumbHighRegister(instruction);
        return this.thumbALU(instruction);
      case 0x5:
        return (instruction & 0x0200) !== 0
          ? this.thumbLoadStoreSignExtended(instruction)
          : this.thumbLoadStoreRegisterOffset(instruction);
      case 0x6:
      case 0x7: return this.thumbLoadStoreImmediate(instruction);
      case 0x8: return this.thumbLoadStoreHalfword(instruction);
      case 0x9: return this.thumbLoadStoreSPRelative(instruction);
      case 0xa: return this.thumbLoadAddress(instruction);
      case 0xb:
        return (instruction & 0x0400) !== 0
          ? this.thumbPushPop(instruction)
          : this.thumbAdjustStackPointer(instruction);
      case 0xc: return this.thumbBlockTransfer(instruction);
      case 0xd:
        if ((instruction & 0x0f00) === 0x0f00) return this.thumbSWI(instruction);
        if ((instruction & 0x0f00) === 0x0e00) { this.undefinedInstruction(); return 3; }
        return this.thumbConditionalBranch(instruction);
      case 0xe:
        // $E800-$EFFF is the BLX suffix, which switches to ARM state.
        return (instruction & 0x0800) !== 0
          ? this.thumbLongBranchSuffix(instruction, false)
          : this.thumbUnconditionalBranch(instruction);
      default:
        // $F000-$F7FF is the BL prefix, $F800-$FFFF the BL suffix.
        return (instruction & 0x0800) !== 0
          ? this.thumbLongBranchSuffix(instruction, true)
          : this.thumbLongBranchPrefix(instruction);
    }
  }

  thumbShiftImmediate(instruction) {
    const op = (instruction >>> 11) & 0x3;
    const amount = (instruction >>> 6) & 0x1f;
    const rs = (instruction >>> 3) & 0x7;
    const rd = instruction & 0x7;
    const value = this.regs[rs];
    let result;

    switch (op) {
      case 0:   // LSL
        if (amount === 0) {
          result = value;
        } else {
          this.c = ((value >>> (32 - amount)) & 1) !== 0;
          result = value << amount;
        }
        break;
      case 1:   // LSR, with #0 meaning #32
        if (amount === 0) {
          this.c = (value & 0x80000000) !== 0;
          result = 0;
        } else {
          this.c = ((value >>> (amount - 1)) & 1) !== 0;
          result = value >>> amount;
        }
        break;
      default:  // ASR, with #0 meaning #32
        if (amount === 0) {
          this.c = (value & 0x80000000) !== 0;
          result = value >> 31;
        } else {
          this.c = ((value >> (amount - 1)) & 1) !== 0;
          result = value >> amount;
        }
        break;
    }

    this.regs[rd] = result;
    this.setNZ(result);
    return 1;
  }

  thumbAddSubtract(instruction) {
    const immediate = (instruction & 0x0400) !== 0;
    const subtract = (instruction & 0x0200) !== 0;
    const operand = (instruction >>> 6) & 0x7;
    const rs = (instruction >>> 3) & 0x7;
    const rd = instruction & 0x7;

    const a = this.regs[rs];
    const b = immediate ? operand : this.regs[operand];
    const result = subtract ? this.subtract(a, b, true) : this.add(a, b, true);

    this.regs[rd] = result;
    this.setNZ(result);
    return 1;
  }

  thumbImmediateOperations(instruction) {
    const op = (instruction >>> 11) & 0x3;
    const rd = (instruction >>> 8) & 0x7;
    const imm = instruction & 0xff;
    let result;

    switch (op) {
      case 0: result = imm; break;                                  // MOV
      case 1: result = this.subtract(this.regs[rd], imm, true); break;  // CMP
      case 2: result = this.add(this.regs[rd], imm, true); break;       // ADD
      default: result = this.subtract(this.regs[rd], imm, true); break;  // SUB
    }

    this.setNZ(result);
    if (op !== 1) this.regs[rd] = result;
    return 1;
  }

  thumbALU(instruction) {
    const op = (instruction >>> 6) & 0xf;
    const rs = (instruction >>> 3) & 0x7;
    const rd = instruction & 0x7;
    const a = this.regs[rd];
    const b = this.regs[rs];
    let result;
    let write = true;
    let cost = 1;

    switch (op) {
      case 0x0: result = a & b; break;                       // AND
      case 0x1: result = a ^ b; break;                       // EOR
      case 0x2: {                                            // LSL
        const amount = b & 0xff;
        if (amount === 0) result = a;
        else if (amount < 32) { this.c = ((a >>> (32 - amount)) & 1) !== 0; result = a << amount; }
        else if (amount === 32) { this.c = (a & 1) !== 0; result = 0; }
        else { this.c = false; result = 0; }
        cost = 2;
        break;
      }
      case 0x3: {                                            // LSR
        const amount = b & 0xff;
        if (amount === 0) result = a;
        else if (amount < 32) { this.c = ((a >>> (amount - 1)) & 1) !== 0; result = a >>> amount; }
        else if (amount === 32) { this.c = (a & 0x80000000) !== 0; result = 0; }
        else { this.c = false; result = 0; }
        cost = 2;
        break;
      }
      case 0x4: {                                            // ASR
        const amount = b & 0xff;
        if (amount === 0) result = a;
        else if (amount < 32) { this.c = ((a >> (amount - 1)) & 1) !== 0; result = a >> amount; }
        else { this.c = (a & 0x80000000) !== 0; result = a >> 31; }
        cost = 2;
        break;
      }
      case 0x5: result = this.addWithCarry(a, b, true); break;      // ADC
      case 0x6: result = this.subtractWithCarry(a, b, true); break; // SBC
      case 0x7: {                                            // ROR
        const amount = b & 0xff;
        const rotate = amount & 31;
        if (amount === 0) {
          result = a;
        } else if (rotate === 0) {
          this.c = (a & 0x80000000) !== 0;
          result = a;
        } else {
          this.c = ((a >>> (rotate - 1)) & 1) !== 0;
          result = (a >>> rotate) | (a << (32 - rotate));
        }
        cost = 2;
        break;
      }
      case 0x8: result = a & b; write = false; break;        // TST
      case 0x9: result = this.subtract(0, b, true); break;   // NEG
      case 0xa: result = this.subtract(a, b, true); write = false; break;  // CMP
      case 0xb: result = this.add(a, b, true); write = false; break;       // CMN
      case 0xc: result = a | b; break;                       // ORR
      case 0xd: result = Math.imul(a, b) | 0; cost = 3; break;   // MUL
      case 0xe: result = a & ~b; break;                      // BIC
      default: result = ~b; break;                           // MVN
    }

    this.setNZ(result);
    if (write) this.regs[rd] = result;
    return cost;
  }

  thumbHighRegister(instruction) {
    const op = (instruction >>> 8) & 0x3;
    const rd = (instruction & 0x7) | ((instruction & 0x80) >>> 4);
    const rs = ((instruction >>> 3) & 0xf);

    if (op === 3) {
      // BX, or BLX(2) on ARMv5.
      const target = this.readReg(rs);
      const link = (instruction & 0x80) !== 0;
      if (link && this.v5) this.regs[14] = (this.pc + 2) | 1;
      this.thumb = (target & 1) !== 0;
      this.regs[15] = target & ~1;
      this.branched = true;
      return 3;
    }

    const a = this.readReg(rd);
    const b = this.readReg(rs);

    switch (op) {
      case 0:   // ADD, does not set flags
        this.writeReg(rd, (a + b) | 0);
        break;
      case 1:   // CMP, sets flags
        this.setNZ(this.subtract(a, b, true));
        break;
      default:  // MOV, does not set flags
        this.writeReg(rd, b);
        break;
    }

    return rd === 15 && op !== 1 ? 3 : 1;
  }

  thumbLoadPCRelative(instruction) {
    const rd = (instruction >>> 8) & 0x7;
    const offset = (instruction & 0xff) * 4;
    // The PC is word-aligned for this addressing mode.
    const address = (((this.pc + 4) & ~3) + offset) >>> 0;
    this.regs[rd] = this.bus.read32(address) | 0;
    return 3;
  }

  thumbLoadStoreRegisterOffset(instruction) {
    const load = (instruction & 0x0800) !== 0;
    const byte = (instruction & 0x0400) !== 0;
    const ro = (instruction >>> 6) & 0x7;
    const rb = (instruction >>> 3) & 0x7;
    const rd = instruction & 0x7;
    const address = (this.regs[rb] + this.regs[ro]) >>> 0;

    if (load) {
      this.regs[rd] = byte ? this.bus.read8(address) : this.rotatedRead32(address);
      return 3;
    }
    if (byte) this.bus.write8(address, this.regs[rd] & 0xff);
    else this.bus.write32(address & ~3, this.regs[rd]);
    return 2;
  }

  thumbLoadStoreSignExtended(instruction) {
    const op = (instruction >>> 10) & 0x3;
    const ro = (instruction >>> 6) & 0x7;
    const rb = (instruction >>> 3) & 0x7;
    const rd = instruction & 0x7;
    const address = (this.regs[rb] + this.regs[ro]) >>> 0;

    switch (op) {
      case 0:   // STRH
        this.bus.write16(address & ~1, this.regs[rd] & 0xffff);
        return 2;
      case 1:   // LDRSB
        this.regs[rd] = (this.bus.read8(address) << 24) >> 24;
        return 3;
      case 2: {  // LDRH
        let value = this.bus.read16(address & ~1);
        if (address & 1) value = ((value >>> 8) | (value << 24)) >>> 0;
        this.regs[rd] = value | 0;
        return 3;
      }
      default:  // LDRSH
        if (address & 1) this.regs[rd] = (this.bus.read8(address) << 24) >> 24;
        else this.regs[rd] = (this.bus.read16(address) << 16) >> 16;
        return 3;
    }
  }

  thumbLoadStoreImmediate(instruction) {
    const byte = (instruction & 0x1000) !== 0;
    const load = (instruction & 0x0800) !== 0;
    const offset = (instruction >>> 6) & 0x1f;
    const rb = (instruction >>> 3) & 0x7;
    const rd = instruction & 0x7;
    const address = (this.regs[rb] + (byte ? offset : offset * 4)) >>> 0;

    if (load) {
      this.regs[rd] = byte ? this.bus.read8(address) : this.rotatedRead32(address);
      return 3;
    }
    if (byte) this.bus.write8(address, this.regs[rd] & 0xff);
    else this.bus.write32(address & ~3, this.regs[rd]);
    return 2;
  }

  thumbLoadStoreHalfword(instruction) {
    const load = (instruction & 0x0800) !== 0;
    const offset = ((instruction >>> 6) & 0x1f) * 2;
    const rb = (instruction >>> 3) & 0x7;
    const rd = instruction & 0x7;
    const address = (this.regs[rb] + offset) >>> 0;

    if (load) {
      this.regs[rd] = this.bus.read16(address & ~1) | 0;
      return 3;
    }
    this.bus.write16(address & ~1, this.regs[rd] & 0xffff);
    return 2;
  }

  thumbLoadStoreSPRelative(instruction) {
    const load = (instruction & 0x0800) !== 0;
    const rd = (instruction >>> 8) & 0x7;
    const offset = (instruction & 0xff) * 4;
    const address = (this.regs[13] + offset) >>> 0;

    if (load) {
      this.regs[rd] = this.rotatedRead32(address);
      return 3;
    }
    this.bus.write32(address & ~3, this.regs[rd]);
    return 2;
  }

  thumbLoadAddress(instruction) {
    const useSP = (instruction & 0x0800) !== 0;
    const rd = (instruction >>> 8) & 0x7;
    const offset = (instruction & 0xff) * 4;
    const base = useSP ? this.regs[13] : ((this.pc + 4) & ~3);
    this.regs[rd] = (base + offset) | 0;
    return 1;
  }

  thumbAdjustStackPointer(instruction) {
    const offset = (instruction & 0x7f) * 4;
    this.regs[13] = ((instruction & 0x80) !== 0
      ? this.regs[13] - offset
      : this.regs[13] + offset) | 0;
    return 1;
  }

  thumbPushPop(instruction) {
    const pop = (instruction & 0x0800) !== 0;
    const extra = (instruction & 0x0100) !== 0;   // LR on push, PC on pop
    const list = instruction & 0xff;

    let count = 0;
    for (let bits = list; bits !== 0; bits &= bits - 1) count++;
    if (extra) count++;

    if (pop) {
      let address = this.regs[13] >>> 0;
      for (let i = 0; i < 8; i++) {
        if ((list & (1 << i)) === 0) continue;
        this.regs[i] = this.bus.read32(address) | 0;
        address = (address + 4) >>> 0;
      }
      if (extra) {
        const value = this.bus.read32(address) | 0;
        address = (address + 4) >>> 0;
        // On ARMv5 a POP of PC also selects the instruction set.
        if (this.v5) this.thumb = (value & 1) !== 0;
        this.regs[15] = value & ~1;
        this.branched = true;
      }
      this.regs[13] = address | 0;
      return count + 2 + (extra ? 2 : 0);
    }

    let address = (this.regs[13] - count * 4) >>> 0;
    this.regs[13] = address | 0;
    for (let i = 0; i < 8; i++) {
      if ((list & (1 << i)) === 0) continue;
      this.bus.write32(address, this.regs[i]);
      address = (address + 4) >>> 0;
    }
    if (extra) this.bus.write32(address, this.regs[14]);
    return count + 1;
  }

  thumbBlockTransfer(instruction) {
    const load = (instruction & 0x0800) !== 0;
    const rb = (instruction >>> 8) & 0x7;
    const list = instruction & 0xff;

    let count = 0;
    for (let bits = list; bits !== 0; bits &= bits - 1) count++;

    let address = this.regs[rb] >>> 0;

    if (list === 0) {
      // An empty list transfers the PC and advances the base by 0x40.
      if (load) {
        this.regs[15] = this.bus.read32(address) & ~1;
        this.branched = true;
      } else {
        this.bus.write32(address, (this.pc + 4) | 0);
      }
      this.regs[rb] = (address + 0x40) | 0;
      return 3;
    }

    const finalBase = (address + count * 4) | 0;
    // Write-back lands before the loads unless the base is itself in the list.
    if (!load || (list & (1 << rb)) === 0) this.regs[rb] = finalBase;

    for (let i = 0; i < 8; i++) {
      if ((list & (1 << i)) === 0) continue;
      if (load) this.regs[i] = this.bus.read32(address) | 0;
      else this.bus.write32(address, this.regs[i]);
      address = (address + 4) >>> 0;
    }

    return count + (load ? 2 : 1);
  }

  thumbConditionalBranch(instruction) {
    const cond = (instruction >>> 8) & 0xf;
    if (!this.checkCondition(cond)) return 1;
    const offset = ((instruction & 0xff) << 24) >> 23;   // sign-extend, times 2
    this.regs[15] = (this.pc + 4 + offset) | 0;
    this.branched = true;
    return 3;
  }

  thumbUnconditionalBranch(instruction) {
    const offset = ((instruction & 0x7ff) << 21) >> 20;
    this.regs[15] = (this.pc + 4 + offset) | 0;
    this.branched = true;
    return 3;
  }

  thumbLongBranchPrefix(instruction) {
    const offset = ((instruction & 0x7ff) << 21) >> 9;   // upper 11 bits, <<12
    this.regs[14] = (this.pc + 4 + offset) | 0;
    return 1;
  }

  thumbLongBranchSuffix(instruction, keepThumb) {
    const target = (this.regs[14] + ((instruction & 0x7ff) << 1)) | 0;
    this.regs[14] = (this.pc + 2) | 1;
    if (!keepThumb) {
      // BLX(1): switch to ARM and force word alignment.
      this.thumb = false;
      this.regs[15] = target & ~3;
    } else {
      this.regs[15] = target & ~1;
    }
    this.branched = true;
    return 3;
  }

  thumbSWI(instruction) {
    const comment = instruction & 0xff;
    if (this.swiHandler && this.swiHandler(this, comment)) return 3;
    this.raiseException(VECTOR_SWI, MODE_SVC, this.pc + 2);
    return 3;
  }

  // ---- State ----

  saveState() {
    return {
      regs: Array.from(this.regs),
      banked: this.banked.map((bank) => Array.from(bank)),
      spsr: Array.from(this.spsr),
      n: this.n, z: this.z, c: this.c, v: this.v, q: this.q,
      irqDisable: this.irqDisable, fiqDisable: this.fiqDisable,
      thumb: this.thumb, mode: this.mode, bank: this.bank,
      pc: this.pc, halted: this.halted, cycles: this.cycles,
      exceptionBase: this.exceptionBase,
    };
  }

  loadState(s) {
    this.regs.set(s.regs);
    s.banked.forEach((bank, i) => this.banked[i].set(bank));
    this.spsr.set(s.spsr);
    this.n = s.n; this.z = s.z; this.c = s.c; this.v = s.v; this.q = s.q;
    this.irqDisable = s.irqDisable; this.fiqDisable = s.fiqDisable;
    this.thumb = s.thumb; this.mode = s.mode; this.bank = s.bank;
    this.pc = s.pc; this.halted = s.halted; this.cycles = s.cycles;
    this.exceptionBase = s.exceptionBase;
  }
}
