// Ricoh 2A03 CPU core — a 6502 without decimal mode.
//
// Instruction-level accuracy: cycle counts are correct per instruction
// (including page-crossing and branch-taken penalties) but the individual
// bus accesses inside an instruction are not spread across cycles. That is
// enough for every mapper we support, since the PPU is stepped 3x per CPU
// cycle after each instruction retires.

export const FLAG_C = 0x01;
export const FLAG_Z = 0x02;
export const FLAG_I = 0x04;
export const FLAG_D = 0x08;
export const FLAG_B = 0x10;
export const FLAG_U = 0x20;
export const FLAG_V = 0x40;
export const FLAG_N = 0x80;

// Addressing modes
const IMP = 0, ACC = 1, IMM = 2, ZP0 = 3, ZPX = 4, ZPY = 5, REL = 6,
      ABS = 7, ABX = 8, ABY = 9, IND = 10, IZX = 11, IZY = 12;

const MODES = { IMP, ACC, IMM, ZP0, ZPX, ZPY, REL, ABS, ABX, ABY, IND, IZX, IZY };

// Instruction identifiers. Official set first, then the undocumented opcodes
// that a handful of commercial games rely on.
const NAMES = [
  'ADC', 'AND', 'ASL', 'BCC', 'BCS', 'BEQ', 'BIT', 'BMI', 'BNE', 'BPL', 'BRK',
  'BVC', 'BVS', 'CLC', 'CLD', 'CLI', 'CLV', 'CMP', 'CPX', 'CPY', 'DEC', 'DEX',
  'DEY', 'EOR', 'INC', 'INX', 'INY', 'JMP', 'JSR', 'LDA', 'LDX', 'LDY', 'LSR',
  'NOP', 'ORA', 'PHA', 'PHP', 'PLA', 'PLP', 'ROL', 'ROR', 'RTI', 'RTS', 'SBC',
  'SEC', 'SED', 'SEI', 'STA', 'STX', 'STY', 'TAX', 'TAY', 'TSX', 'TXA', 'TXS',
  'TYA',
  // Undocumented
  'AHX', 'ALR', 'ANC', 'ARR', 'AXS', 'DCP', 'ISC', 'KIL', 'LAS', 'LAX', 'RLA',
  'RRA', 'SAX', 'SHX', 'SHY', 'SLO', 'SRE', 'TAS', 'XAA',
];

const I = {};
NAMES.forEach((n, idx) => { I[n] = idx; });

// The full 256-entry opcode matrix: mnemonic, addressing mode, base cycles.
const TABLE = `
BRK IMP 7,ORA IZX 6,KIL IMP 2,SLO IZX 8,NOP ZP0 3,ORA ZP0 3,ASL ZP0 5,SLO ZP0 5,PHP IMP 3,ORA IMM 2,ASL ACC 2,ANC IMM 2,NOP ABS 4,ORA ABS 4,ASL ABS 6,SLO ABS 6,
BPL REL 2,ORA IZY 5,KIL IMP 2,SLO IZY 8,NOP ZPX 4,ORA ZPX 4,ASL ZPX 6,SLO ZPX 6,CLC IMP 2,ORA ABY 4,NOP IMP 2,SLO ABY 7,NOP ABX 4,ORA ABX 4,ASL ABX 7,SLO ABX 7,
JSR ABS 6,AND IZX 6,KIL IMP 2,RLA IZX 8,BIT ZP0 3,AND ZP0 3,ROL ZP0 5,RLA ZP0 5,PLP IMP 4,AND IMM 2,ROL ACC 2,ANC IMM 2,BIT ABS 4,AND ABS 4,ROL ABS 6,RLA ABS 6,
BMI REL 2,AND IZY 5,KIL IMP 2,RLA IZY 8,NOP ZPX 4,AND ZPX 4,ROL ZPX 6,RLA ZPX 6,SEC IMP 2,AND ABY 4,NOP IMP 2,RLA ABY 7,NOP ABX 4,AND ABX 4,ROL ABX 7,RLA ABX 7,
RTI IMP 6,EOR IZX 6,KIL IMP 2,SRE IZX 8,NOP ZP0 3,EOR ZP0 3,LSR ZP0 5,SRE ZP0 5,PHA IMP 3,EOR IMM 2,LSR ACC 2,ALR IMM 2,JMP ABS 3,EOR ABS 4,LSR ABS 6,SRE ABS 6,
BVC REL 2,EOR IZY 5,KIL IMP 2,SRE IZY 8,NOP ZPX 4,EOR ZPX 4,LSR ZPX 6,SRE ZPX 6,CLI IMP 2,EOR ABY 4,NOP IMP 2,SRE ABY 7,NOP ABX 4,EOR ABX 4,LSR ABX 7,SRE ABX 7,
RTS IMP 6,ADC IZX 6,KIL IMP 2,RRA IZX 8,NOP ZP0 3,ADC ZP0 3,ROR ZP0 5,RRA ZP0 5,PLA IMP 4,ADC IMM 2,ROR ACC 2,ARR IMM 2,JMP IND 5,ADC ABS 4,ROR ABS 6,RRA ABS 6,
BVS REL 2,ADC IZY 5,KIL IMP 2,RRA IZY 8,NOP ZPX 4,ADC ZPX 4,ROR ZPX 6,RRA ZPX 6,SEI IMP 2,ADC ABY 4,NOP IMP 2,RRA ABY 7,NOP ABX 4,ADC ABX 4,ROR ABX 7,RRA ABX 7,
NOP IMM 2,STA IZX 6,NOP IMM 2,SAX IZX 6,STY ZP0 3,STA ZP0 3,STX ZP0 3,SAX ZP0 3,DEY IMP 2,NOP IMM 2,TXA IMP 2,XAA IMM 2,STY ABS 4,STA ABS 4,STX ABS 4,SAX ABS 4,
BCC REL 2,STA IZY 6,KIL IMP 2,AHX IZY 6,STY ZPX 4,STA ZPX 4,STX ZPY 4,SAX ZPY 4,TYA IMP 2,STA ABY 5,TXS IMP 2,TAS ABY 5,SHY ABX 5,STA ABX 5,SHX ABY 5,AHX ABY 5,
LDY IMM 2,LDA IZX 6,LDX IMM 2,LAX IZX 6,LDY ZP0 3,LDA ZP0 3,LDX ZP0 3,LAX ZP0 3,TAY IMP 2,LDA IMM 2,TAX IMP 2,LAX IMM 2,LDY ABS 4,LDA ABS 4,LDX ABS 4,LAX ABS 4,
BCS REL 2,LDA IZY 5,KIL IMP 2,LAX IZY 5,LDY ZPX 4,LDA ZPX 4,LDX ZPY 4,LAX ZPY 4,CLV IMP 2,LDA ABY 4,TSX IMP 2,LAS ABY 4,LDY ABX 4,LDA ABX 4,LDX ABY 4,LAX ABY 4,
CPY IMM 2,CMP IZX 6,NOP IMM 2,DCP IZX 8,CPY ZP0 3,CMP ZP0 3,DEC ZP0 5,DCP ZP0 5,INY IMP 2,CMP IMM 2,DEX IMP 2,AXS IMM 2,CPY ABS 4,CMP ABS 4,DEC ABS 6,DCP ABS 6,
BNE REL 2,CMP IZY 5,KIL IMP 2,DCP IZY 8,NOP ZPX 4,CMP ZPX 4,DEC ZPX 6,DCP ZPX 6,CLD IMP 2,CMP ABY 4,NOP IMP 2,DCP ABY 7,NOP ABX 4,CMP ABX 4,DEC ABX 7,DCP ABX 7,
CPX IMM 2,SBC IZX 6,NOP IMM 2,ISC IZX 8,CPX ZP0 3,SBC ZP0 3,INC ZP0 5,ISC ZP0 5,INX IMP 2,SBC IMM 2,NOP IMP 2,SBC IMM 2,CPX ABS 4,SBC ABS 4,INC ABS 6,ISC ABS 6,
BEQ REL 2,SBC IZY 5,KIL IMP 2,ISC IZY 8,NOP ZPX 4,SBC ZPX 4,INC ZPX 6,ISC ZPX 6,SED IMP 2,SBC ABY 4,NOP IMP 2,ISC ABY 7,NOP ABX 4,SBC ABX 4,INC ABX 7,ISC ABX 7`;

// Instructions that only read their operand pay an extra cycle when the
// effective address crosses a page boundary. Read-modify-write and store
// instructions always pay the fixed cost instead.
const PAGE_PENALTY = new Set(['ADC', 'AND', 'CMP', 'EOR', 'LDA', 'LDX', 'LDY', 'NOP', 'ORA', 'SBC', 'LAX', 'LAS']);

const OP_ID = new Uint8Array(256);
const OP_MODE = new Uint8Array(256);
const OP_CYCLES = new Uint8Array(256);
const OP_PAGE = new Uint8Array(256);
export const OP_NAMES = new Array(256);

{
  const entries = TABLE.replace(/\s*\n\s*/g, '').split(',');
  if (entries.length !== 256) throw new Error(`opcode table has ${entries.length} entries`);
  entries.forEach((entry, opcode) => {
    const [name, mode, cycles] = entry.trim().split(' ');
    OP_ID[opcode] = I[name];
    OP_MODE[opcode] = MODES[mode];
    OP_CYCLES[opcode] = Number(cycles);
    OP_PAGE[opcode] = PAGE_PENALTY.has(name) ? 1 : 0;
    OP_NAMES[opcode] = name;
  });
}

/** Number of operand bytes each addressing mode consumes. */
export const MODE_OPERAND_SIZE = {
  IMP: 0, ACC: 0, IMM: 1, ZP0: 1, ZPX: 1, ZPY: 1, REL: 1,
  ABS: 2, ABX: 2, ABY: 2, IND: 2, IZX: 1, IZY: 1,
};

/**
 * Look up the opcode byte for a mnemonic and addressing mode.
 * Returns -1 if the combination does not exist. Used by the test assembler.
 */
export function findOpcode(name, mode) {
  const modeId = MODES[mode];
  if (modeId === undefined) return -1;
  for (let opcode = 0; opcode < 256; opcode++) {
    if (OP_NAMES[opcode] === name && OP_MODE[opcode] === modeId) return opcode;
  }
  return -1;
}

export class CPU {
  constructor(bus) {
    this.bus = bus;

    this.a = 0;
    this.x = 0;
    this.y = 0;
    this.sp = 0xfd;
    this.pc = 0;
    this.p = FLAG_U | FLAG_I;

    this.cycles = 0;        // total cycles executed since power-on
    this.stallCycles = 0;   // e.g. OAM DMA holding the bus

    this.nmiPending = false;
    this.irqLine = 0;       // bitmask of devices asserting IRQ

    this.addr = 0;
    this.pageCrossed = false;
    this.opcode = 0;
  }

  reset() {
    this.a = 0;
    this.x = 0;
    this.y = 0;
    this.sp = 0xfd;
    this.p = FLAG_U | FLAG_I;
    this.pc = this.read16(0xfffc);
    this.cycles = 0;
    this.stallCycles = 0;
    this.nmiPending = false;
    this.irqLine = 0;
  }

  read(addr) { return this.bus.cpuRead(addr & 0xffff); }
  write(addr, value) { this.bus.cpuWrite(addr & 0xffff, value & 0xff); }

  read16(addr) {
    return this.read(addr) | (this.read(addr + 1) << 8);
  }

  // The 6502's indirect fetch does not carry into the high byte: reading a
  // pointer at $xxFF wraps back to $xx00 for the second byte.
  read16Bug(addr) {
    const lo = this.read(addr);
    const hi = this.read((addr & 0xff00) | ((addr + 1) & 0x00ff));
    return lo | (hi << 8);
  }

  read16ZeroPage(addr) {
    const lo = this.read(addr & 0xff);
    const hi = this.read((addr + 1) & 0xff);
    return lo | (hi << 8);
  }

  push(value) {
    this.write(0x0100 | this.sp, value);
    this.sp = (this.sp - 1) & 0xff;
  }

  pull() {
    this.sp = (this.sp + 1) & 0xff;
    return this.read(0x0100 | this.sp);
  }

  push16(value) {
    this.push((value >> 8) & 0xff);
    this.push(value & 0xff);
  }

  pull16() {
    const lo = this.pull();
    const hi = this.pull();
    return lo | (hi << 8);
  }

  setZN(value) {
    this.p = (this.p & ~(FLAG_Z | FLAG_N)) |
      (value === 0 ? FLAG_Z : 0) |
      (value & 0x80 ? FLAG_N : 0);
  }

  setFlag(flag, on) {
    if (on) this.p |= flag; else this.p &= ~flag;
  }

  /** Assert or release an IRQ source. `source` is a unique bit per device. */
  setIRQ(source, asserted) {
    if (asserted) this.irqLine |= source; else this.irqLine &= ~source;
  }

  triggerNMI() { this.nmiPending = true; }

  /** Halt the CPU for `n` cycles (OAM DMA / DMC fetch). */
  stall(n) { this.stallCycles += n; }

  nmi() {
    this.push16(this.pc);
    this.push((this.p & ~FLAG_B) | FLAG_U);
    this.p |= FLAG_I;
    this.pc = this.read16(0xfffa);
    this.cycles += 7;
    return 7;
  }

  irq() {
    this.push16(this.pc);
    this.push((this.p & ~FLAG_B) | FLAG_U);
    this.p |= FLAG_I;
    this.pc = this.read16(0xfffe);
    this.cycles += 7;
    return 7;
  }

  /** Execute one instruction (or one stall cycle). Returns cycles consumed. */
  step() {
    if (this.stallCycles > 0) {
      this.stallCycles--;
      this.cycles++;
      return 1;
    }

    if (this.nmiPending) {
      this.nmiPending = false;
      return this.nmi();
    }
    if (this.irqLine !== 0 && (this.p & FLAG_I) === 0) {
      return this.irq();
    }

    const opcode = this.read(this.pc);
    this.pc = (this.pc + 1) & 0xffff;
    this.opcode = opcode;

    const mode = OP_MODE[opcode];
    let cycles = OP_CYCLES[opcode];
    this.pageCrossed = false;

    this.resolveAddress(mode);
    if (this.pageCrossed && OP_PAGE[opcode]) cycles++;

    cycles += this.execute(OP_ID[opcode], mode);

    this.cycles += cycles;
    return cycles;
  }

  resolveAddress(mode) {
    switch (mode) {
      case IMP:
      case ACC:
        this.addr = 0;
        break;
      case IMM:
        this.addr = this.pc;
        this.pc = (this.pc + 1) & 0xffff;
        break;
      case ZP0:
        this.addr = this.read(this.pc);
        this.pc = (this.pc + 1) & 0xffff;
        break;
      case ZPX:
        this.addr = (this.read(this.pc) + this.x) & 0xff;
        this.pc = (this.pc + 1) & 0xffff;
        break;
      case ZPY:
        this.addr = (this.read(this.pc) + this.y) & 0xff;
        this.pc = (this.pc + 1) & 0xffff;
        break;
      case REL: {
        let offset = this.read(this.pc);
        this.pc = (this.pc + 1) & 0xffff;
        if (offset & 0x80) offset -= 0x100;
        this.addr = (this.pc + offset) & 0xffff;
        break;
      }
      case ABS:
        this.addr = this.read16(this.pc);
        this.pc = (this.pc + 2) & 0xffff;
        break;
      case ABX: {
        const base = this.read16(this.pc);
        this.pc = (this.pc + 2) & 0xffff;
        this.addr = (base + this.x) & 0xffff;
        this.pageCrossed = (base & 0xff00) !== (this.addr & 0xff00);
        break;
      }
      case ABY: {
        const base = this.read16(this.pc);
        this.pc = (this.pc + 2) & 0xffff;
        this.addr = (base + this.y) & 0xffff;
        this.pageCrossed = (base & 0xff00) !== (this.addr & 0xff00);
        break;
      }
      case IND: {
        const ptr = this.read16(this.pc);
        this.pc = (this.pc + 2) & 0xffff;
        this.addr = this.read16Bug(ptr);
        break;
      }
      case IZX: {
        const zp = (this.read(this.pc) + this.x) & 0xff;
        this.pc = (this.pc + 1) & 0xffff;
        this.addr = this.read16ZeroPage(zp);
        break;
      }
      case IZY: {
        const zp = this.read(this.pc);
        this.pc = (this.pc + 1) & 0xffff;
        const base = this.read16ZeroPage(zp);
        this.addr = (base + this.y) & 0xffff;
        this.pageCrossed = (base & 0xff00) !== (this.addr & 0xff00);
        break;
      }
    }
  }

  branch(condition) {
    if (!condition) return 0;
    let extra = 1;
    if ((this.pc & 0xff00) !== (this.addr & 0xff00)) extra++;
    this.pc = this.addr;
    return extra;
  }

  compare(register, value) {
    const result = (register - value) & 0xff;
    this.setFlag(FLAG_C, register >= value);
    this.setZN(result);
  }

  adc(value) {
    const sum = this.a + value + (this.p & FLAG_C ? 1 : 0);
    const result = sum & 0xff;
    this.setFlag(FLAG_C, sum > 0xff);
    this.setFlag(FLAG_V, (~(this.a ^ value) & (this.a ^ result) & 0x80) !== 0);
    this.a = result;
    this.setZN(result);
  }

  sbc(value) {
    this.adc(value ^ 0xff);
  }

  execute(id, mode) {
    let extra = 0;

    switch (id) {
      case I.ADC: this.adc(this.read(this.addr)); break;

      case I.AND:
        this.a &= this.read(this.addr);
        this.setZN(this.a);
        break;

      case I.ASL: {
        if (mode === ACC) {
          this.setFlag(FLAG_C, (this.a & 0x80) !== 0);
          this.a = (this.a << 1) & 0xff;
          this.setZN(this.a);
        } else {
          const value = this.read(this.addr);
          this.setFlag(FLAG_C, (value & 0x80) !== 0);
          const result = (value << 1) & 0xff;
          this.write(this.addr, result);
          this.setZN(result);
        }
        break;
      }

      case I.BCC: extra = this.branch((this.p & FLAG_C) === 0); break;
      case I.BCS: extra = this.branch((this.p & FLAG_C) !== 0); break;
      case I.BEQ: extra = this.branch((this.p & FLAG_Z) !== 0); break;
      case I.BMI: extra = this.branch((this.p & FLAG_N) !== 0); break;
      case I.BNE: extra = this.branch((this.p & FLAG_Z) === 0); break;
      case I.BPL: extra = this.branch((this.p & FLAG_N) === 0); break;
      case I.BVC: extra = this.branch((this.p & FLAG_V) === 0); break;
      case I.BVS: extra = this.branch((this.p & FLAG_V) !== 0); break;

      case I.BIT: {
        const value = this.read(this.addr);
        this.setFlag(FLAG_Z, (this.a & value) === 0);
        this.setFlag(FLAG_V, (value & 0x40) !== 0);
        this.setFlag(FLAG_N, (value & 0x80) !== 0);
        break;
      }

      case I.BRK:
        this.pc = (this.pc + 1) & 0xffff;
        this.push16(this.pc);
        this.push(this.p | FLAG_B | FLAG_U);
        this.p |= FLAG_I;
        this.pc = this.read16(0xfffe);
        break;

      case I.CLC: this.p &= ~FLAG_C; break;
      case I.CLD: this.p &= ~FLAG_D; break;
      case I.CLI: this.p &= ~FLAG_I; break;
      case I.CLV: this.p &= ~FLAG_V; break;

      case I.CMP: this.compare(this.a, this.read(this.addr)); break;
      case I.CPX: this.compare(this.x, this.read(this.addr)); break;
      case I.CPY: this.compare(this.y, this.read(this.addr)); break;

      case I.DEC: {
        const result = (this.read(this.addr) - 1) & 0xff;
        this.write(this.addr, result);
        this.setZN(result);
        break;
      }
      case I.DEX: this.x = (this.x - 1) & 0xff; this.setZN(this.x); break;
      case I.DEY: this.y = (this.y - 1) & 0xff; this.setZN(this.y); break;

      case I.EOR:
        this.a ^= this.read(this.addr);
        this.setZN(this.a);
        break;

      case I.INC: {
        const result = (this.read(this.addr) + 1) & 0xff;
        this.write(this.addr, result);
        this.setZN(result);
        break;
      }
      case I.INX: this.x = (this.x + 1) & 0xff; this.setZN(this.x); break;
      case I.INY: this.y = (this.y + 1) & 0xff; this.setZN(this.y); break;

      case I.JMP: this.pc = this.addr; break;

      case I.JSR:
        this.push16((this.pc - 1) & 0xffff);
        this.pc = this.addr;
        break;

      case I.LDA: this.a = this.read(this.addr); this.setZN(this.a); break;
      case I.LDX: this.x = this.read(this.addr); this.setZN(this.x); break;
      case I.LDY: this.y = this.read(this.addr); this.setZN(this.y); break;

      case I.LSR: {
        if (mode === ACC) {
          this.setFlag(FLAG_C, (this.a & 1) !== 0);
          this.a >>= 1;
          this.setZN(this.a);
        } else {
          const value = this.read(this.addr);
          this.setFlag(FLAG_C, (value & 1) !== 0);
          const result = value >> 1;
          this.write(this.addr, result);
          this.setZN(result);
        }
        break;
      }

      case I.NOP: break;

      case I.ORA:
        this.a |= this.read(this.addr);
        this.setZN(this.a);
        break;

      case I.PHA: this.push(this.a); break;
      case I.PHP: this.push(this.p | FLAG_B | FLAG_U); break;
      case I.PLA: this.a = this.pull(); this.setZN(this.a); break;
      case I.PLP: this.p = (this.pull() & ~FLAG_B) | FLAG_U; break;

      case I.ROL: {
        const carryIn = this.p & FLAG_C ? 1 : 0;
        if (mode === ACC) {
          this.setFlag(FLAG_C, (this.a & 0x80) !== 0);
          this.a = ((this.a << 1) | carryIn) & 0xff;
          this.setZN(this.a);
        } else {
          const value = this.read(this.addr);
          this.setFlag(FLAG_C, (value & 0x80) !== 0);
          const result = ((value << 1) | carryIn) & 0xff;
          this.write(this.addr, result);
          this.setZN(result);
        }
        break;
      }

      case I.ROR: {
        const carryIn = this.p & FLAG_C ? 0x80 : 0;
        if (mode === ACC) {
          this.setFlag(FLAG_C, (this.a & 1) !== 0);
          this.a = (this.a >> 1) | carryIn;
          this.setZN(this.a);
        } else {
          const value = this.read(this.addr);
          this.setFlag(FLAG_C, (value & 1) !== 0);
          const result = (value >> 1) | carryIn;
          this.write(this.addr, result);
          this.setZN(result);
        }
        break;
      }

      case I.RTI:
        this.p = (this.pull() & ~FLAG_B) | FLAG_U;
        this.pc = this.pull16();
        break;

      case I.RTS:
        this.pc = (this.pull16() + 1) & 0xffff;
        break;

      case I.SBC: this.sbc(this.read(this.addr)); break;

      case I.SEC: this.p |= FLAG_C; break;
      case I.SED: this.p |= FLAG_D; break;
      case I.SEI: this.p |= FLAG_I; break;

      case I.STA: this.write(this.addr, this.a); break;
      case I.STX: this.write(this.addr, this.x); break;
      case I.STY: this.write(this.addr, this.y); break;

      case I.TAX: this.x = this.a; this.setZN(this.x); break;
      case I.TAY: this.y = this.a; this.setZN(this.y); break;
      case I.TSX: this.x = this.sp; this.setZN(this.x); break;
      case I.TXA: this.a = this.x; this.setZN(this.a); break;
      case I.TXS: this.sp = this.x; break;
      case I.TYA: this.a = this.y; this.setZN(this.a); break;

      // ---- Undocumented opcodes ----

      case I.LAX:
        this.a = this.read(this.addr);
        this.x = this.a;
        this.setZN(this.a);
        break;

      case I.SAX:
        this.write(this.addr, this.a & this.x);
        break;

      case I.DCP: {
        const result = (this.read(this.addr) - 1) & 0xff;
        this.write(this.addr, result);
        this.compare(this.a, result);
        break;
      }

      case I.ISC: {
        const result = (this.read(this.addr) + 1) & 0xff;
        this.write(this.addr, result);
        this.sbc(result);
        break;
      }

      case I.SLO: {
        const value = this.read(this.addr);
        this.setFlag(FLAG_C, (value & 0x80) !== 0);
        const result = (value << 1) & 0xff;
        this.write(this.addr, result);
        this.a |= result;
        this.setZN(this.a);
        break;
      }

      case I.RLA: {
        const carryIn = this.p & FLAG_C ? 1 : 0;
        const value = this.read(this.addr);
        this.setFlag(FLAG_C, (value & 0x80) !== 0);
        const result = ((value << 1) | carryIn) & 0xff;
        this.write(this.addr, result);
        this.a &= result;
        this.setZN(this.a);
        break;
      }

      case I.SRE: {
        const value = this.read(this.addr);
        this.setFlag(FLAG_C, (value & 1) !== 0);
        const result = value >> 1;
        this.write(this.addr, result);
        this.a ^= result;
        this.setZN(this.a);
        break;
      }

      case I.RRA: {
        const carryIn = this.p & FLAG_C ? 0x80 : 0;
        const value = this.read(this.addr);
        this.setFlag(FLAG_C, (value & 1) !== 0);
        const result = (value >> 1) | carryIn;
        this.write(this.addr, result);
        this.adc(result);
        break;
      }

      case I.ANC:
        this.a &= this.read(this.addr);
        this.setZN(this.a);
        this.setFlag(FLAG_C, (this.a & 0x80) !== 0);
        break;

      case I.ALR:
        this.a &= this.read(this.addr);
        this.setFlag(FLAG_C, (this.a & 1) !== 0);
        this.a >>= 1;
        this.setZN(this.a);
        break;

      case I.ARR: {
        this.a &= this.read(this.addr);
        const carryIn = this.p & FLAG_C ? 0x80 : 0;
        this.a = (this.a >> 1) | carryIn;
        this.setZN(this.a);
        this.setFlag(FLAG_C, (this.a & 0x40) !== 0);
        this.setFlag(FLAG_V, (((this.a >> 6) ^ (this.a >> 5)) & 1) !== 0);
        break;
      }

      case I.AXS: {
        const value = this.read(this.addr);
        const temp = (this.a & this.x) - value;
        this.setFlag(FLAG_C, (temp & 0xff00) === 0);
        this.x = temp & 0xff;
        this.setZN(this.x);
        break;
      }

      case I.LAS: {
        const value = this.read(this.addr) & this.sp;
        this.a = value;
        this.x = value;
        this.sp = value;
        this.setZN(value);
        break;
      }

      // The "unstable" stores AND the value with the high byte of the target
      // address + 1. Real hardware behaviour depends on bus capacitance; this
      // is the commonly emulated approximation.
      case I.AHX:
        this.write(this.addr, this.a & this.x & (((this.addr >> 8) + 1) & 0xff));
        break;
      case I.SHX:
        this.write(this.addr, this.x & (((this.addr >> 8) + 1) & 0xff));
        break;
      case I.SHY:
        this.write(this.addr, this.y & (((this.addr >> 8) + 1) & 0xff));
        break;
      case I.TAS:
        this.sp = this.a & this.x;
        this.write(this.addr, this.sp & (((this.addr >> 8) + 1) & 0xff));
        break;

      case I.XAA:
        this.a = this.x & this.read(this.addr);
        this.setZN(this.a);
        break;

      case I.KIL:
        // Jams the real CPU. Back up so we sit on the same opcode forever
        // rather than running off into garbage.
        this.pc = (this.pc - 1) & 0xffff;
        break;
    }

    return extra;
  }

  saveState() {
    return {
      a: this.a, x: this.x, y: this.y, sp: this.sp, pc: this.pc, p: this.p,
      cycles: this.cycles, stallCycles: this.stallCycles,
      nmiPending: this.nmiPending, irqLine: this.irqLine,
    };
  }

  loadState(s) {
    this.a = s.a; this.x = s.x; this.y = s.y; this.sp = s.sp;
    this.pc = s.pc; this.p = s.p;
    this.cycles = s.cycles; this.stallCycles = s.stallCycles;
    this.nmiPending = s.nmiPending; this.irqLine = s.irqLine;
  }
}
