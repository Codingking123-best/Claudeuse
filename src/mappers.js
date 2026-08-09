// Cartridge mappers.
//
// Every mapper works through the same bank-offset tables: four 8KB PRG windows
// covering $8000-$FFFF and eight 1KB CHR windows covering $0000-$1FFF. A
// mapper only has to recompute those offsets when its registers change, which
// keeps the per-access hot path a single array lookup.

import {
  MIRROR_HORIZONTAL, MIRROR_VERTICAL, MIRROR_SINGLE_LOW, MIRROR_SINGLE_HIGH,
} from './ppu.js';

export class Mapper {
  constructor(cart) {
    this.cart = cart;
    this.prgOffset = new Int32Array(4);
    this.chrOffset = new Int32Array(8);
    this.irqPending = false;
  }

  get prgBankCount() { return Math.max(1, this.cart.prgRom.length >> 13); }
  get chrBankCount() { return Math.max(1, this.cart.chr.length >> 10); }

  /** Map an 8KB PRG bank into one of the four CPU windows. */
  setPrgBank8(slot, bank) {
    const count = this.prgBankCount;
    let b = bank % count;
    if (b < 0) b += count;
    this.prgOffset[slot] = b << 13;
  }

  /** Map a 16KB PRG bank across two consecutive CPU windows. */
  setPrgBank16(slot, bank) {
    this.setPrgBank8(slot, bank * 2);
    this.setPrgBank8(slot + 1, bank * 2 + 1);
  }

  setPrgBank32(bank) {
    for (let i = 0; i < 4; i++) this.setPrgBank8(i, bank * 4 + i);
  }

  /** Map a 1KB CHR bank into one of the eight PPU windows. */
  setChrBank1(slot, bank) {
    const count = this.chrBankCount;
    let b = bank % count;
    if (b < 0) b += count;
    this.chrOffset[slot] = b << 10;
  }

  setChrBank2(slot, bank) {
    this.setChrBank1(slot, bank * 2);
    this.setChrBank1(slot + 1, bank * 2 + 1);
  }

  setChrBank4(slot, bank) {
    for (let i = 0; i < 4; i++) this.setChrBank1(slot + i, bank * 4 + i);
  }

  setChrBank8(bank) {
    for (let i = 0; i < 8; i++) this.setChrBank1(i, bank * 8 + i);
  }

  reset() {
    for (let i = 0; i < 4; i++) this.setPrgBank8(i, i);
    for (let i = 0; i < 8; i++) this.setChrBank1(i, i);
  }

  cpuRead(addr) {
    if (addr >= 0x8000) {
      const slot = (addr >> 13) & 3;
      return this.cart.prgRom[this.prgOffset[slot] + (addr & 0x1fff)];
    }
    if (addr >= 0x6000) {
      return this.cart.prgRam[addr - 0x6000];
    }
    return 0;
  }

  cpuWrite(addr, value) {
    if (addr >= 0x6000 && addr < 0x8000) {
      this.cart.prgRam[addr - 0x6000] = value;
      this.cart.prgRamDirty = true;
    }
  }

  ppuRead(addr) {
    const slot = (addr >> 10) & 7;
    return this.cart.chr[this.chrOffset[slot] + (addr & 0x3ff)];
  }

  ppuWrite(addr, value) {
    if (!this.cart.usesChrRam) return;
    const slot = (addr >> 10) & 7;
    this.cart.chr[this.chrOffset[slot] + (addr & 0x3ff)] = value;
  }

  /** Called once per rendered scanline; MMC3-family mappers count these. */
  onScanline() {}

  saveState() {
    return {
      prgOffset: this.prgOffset.slice(),
      chrOffset: this.chrOffset.slice(),
      irqPending: this.irqPending,
    };
  }

  loadState(s) {
    this.prgOffset.set(s.prgOffset);
    this.chrOffset.set(s.chrOffset);
    this.irqPending = s.irqPending;
  }
}

// ---------------------------------------------------------------------------
// 0 — NROM
// ---------------------------------------------------------------------------

class NROM extends Mapper {
  reset() {
    const banks16 = this.cart.prgRom.length >> 14;
    this.setPrgBank16(0, 0);
    this.setPrgBank16(2, banks16 > 1 ? 1 : 0);
    this.setChrBank8(0);
  }
}

// ---------------------------------------------------------------------------
// 1 — MMC1 (SxROM)
// ---------------------------------------------------------------------------

class MMC1 extends Mapper {
  reset() {
    this.shift = 0x10;
    this.control = 0x0c;   // PRG mode 3: last bank fixed at $C000
    this.chrBank0 = 0;
    this.chrBank1 = 0;
    this.prgBank = 0;
    this.lastWriteCycle = -10;
    this.updateBanks();
  }

  cpuWrite(addr, value) {
    if (addr < 0x8000) {
      super.cpuWrite(addr, value);
      return;
    }

    // MMC1 ignores the second of two writes on consecutive CPU cycles, which
    // is how read-modify-write instructions avoid corrupting the register.
    const cycle = this.cart.nes.cpu.cycles;
    if (cycle - this.lastWriteCycle < 2) {
      this.lastWriteCycle = cycle;
      return;
    }
    this.lastWriteCycle = cycle;

    if (value & 0x80) {
      this.shift = 0x10;
      this.control |= 0x0c;
      this.updateBanks();
      return;
    }

    const complete = (this.shift & 1) !== 0;
    this.shift = ((this.shift >> 1) | ((value & 1) << 4)) & 0x1f;

    if (complete) {
      const data = this.shift;
      this.shift = 0x10;
      switch ((addr >> 13) & 3) {
        case 0: this.control = data; break;
        case 1: this.chrBank0 = data; break;
        case 2: this.chrBank1 = data; break;
        case 3: this.prgBank = data; break;
      }
      this.updateBanks();
    }
  }

  updateBanks() {
    switch (this.control & 3) {
      case 0: this.cart.mirroring = MIRROR_SINGLE_LOW; break;
      case 1: this.cart.mirroring = MIRROR_SINGLE_HIGH; break;
      case 2: this.cart.mirroring = MIRROR_VERTICAL; break;
      case 3: this.cart.mirroring = MIRROR_HORIZONTAL; break;
    }

    // 512KB carts (SUROM/SOROM) select the active 256KB half with bit 4 of the
    // CHR register.
    const large = this.cart.prgRom.length > 0x40000;
    const prgOuter = large ? ((this.chrBank0 & 0x10) ? 16 : 0) : 0;
    const prg = (this.prgBank & 0x0f) + prgOuter;

    switch ((this.control >> 2) & 3) {
      case 0:
      case 1:
        this.setPrgBank32((prg & ~1) >> 1);
        break;
      case 2:
        this.setPrgBank16(0, prgOuter);
        this.setPrgBank16(2, prg);
        break;
      case 3:
        this.setPrgBank16(0, prg);
        this.setPrgBank16(2, prgOuter + 15);
        break;
    }

    if (this.control & 0x10) {
      this.setChrBank4(0, this.chrBank0);
      this.setChrBank4(4, this.chrBank1);
    } else {
      this.setChrBank8((this.chrBank0 & ~1) >> 1);
    }

    this.cart.prgRamEnabled = (this.prgBank & 0x10) === 0;
  }

  saveState() {
    return Object.assign(super.saveState(), {
      shift: this.shift, control: this.control,
      chrBank0: this.chrBank0, chrBank1: this.chrBank1,
      prgBank: this.prgBank, lastWriteCycle: this.lastWriteCycle,
      mirroring: this.cart.mirroring,
    });
  }

  loadState(s) {
    super.loadState(s);
    this.shift = s.shift; this.control = s.control;
    this.chrBank0 = s.chrBank0; this.chrBank1 = s.chrBank1;
    this.prgBank = s.prgBank; this.lastWriteCycle = s.lastWriteCycle;
    this.cart.mirroring = s.mirroring;
  }
}

// ---------------------------------------------------------------------------
// 2 — UxROM
// ---------------------------------------------------------------------------

class UxROM extends Mapper {
  reset() {
    this.bank = 0;
    this.setPrgBank16(0, 0);
    this.setPrgBank16(2, (this.cart.prgRom.length >> 14) - 1);
    this.setChrBank8(0);
  }

  cpuWrite(addr, value) {
    if (addr < 0x8000) { super.cpuWrite(addr, value); return; }
    this.bank = value & 0x0f;
    this.setPrgBank16(0, this.bank);
  }

  saveState() { return Object.assign(super.saveState(), { bank: this.bank }); }
  loadState(s) { super.loadState(s); this.bank = s.bank; }
}

// ---------------------------------------------------------------------------
// 3 — CNROM
// ---------------------------------------------------------------------------

class CNROM extends Mapper {
  reset() {
    const banks16 = this.cart.prgRom.length >> 14;
    this.setPrgBank16(0, 0);
    this.setPrgBank16(2, banks16 > 1 ? 1 : 0);
    this.bank = 0;
    this.setChrBank8(0);
  }

  cpuWrite(addr, value) {
    if (addr < 0x8000) { super.cpuWrite(addr, value); return; }
    this.bank = value & 0x03;
    this.setChrBank8(this.bank);
  }

  saveState() { return Object.assign(super.saveState(), { bank: this.bank }); }
  loadState(s) { super.loadState(s); this.bank = s.bank; }
}

// ---------------------------------------------------------------------------
// 4 — MMC3 (TxROM)
// ---------------------------------------------------------------------------

class MMC3 extends Mapper {
  reset() {
    this.bankSelect = 0;
    this.registers = new Uint8Array(8);
    this.registers.set([0, 2, 4, 5, 6, 7, 0, 1]);
    this.prgMode = 0;
    this.chrMode = 0;
    this.irqLatch = 0;
    this.irqCounter = 0;
    this.irqReload = false;
    this.irqEnabled = false;
    this.irqPending = false;
    this.updateBanks();
  }

  cpuWrite(addr, value) {
    if (addr < 0x8000) { super.cpuWrite(addr, value); return; }

    const even = (addr & 1) === 0;
    switch (addr & 0xe000) {
      case 0x8000:
        if (even) {
          this.bankSelect = value & 0x07;
          this.prgMode = (value >> 6) & 1;
          this.chrMode = (value >> 7) & 1;
        } else {
          this.registers[this.bankSelect] = value;
        }
        this.updateBanks();
        break;

      case 0xa000:
        if (even) {
          if (this.cart.mirroring !== 4) {
            this.cart.mirroring = (value & 1) ? MIRROR_HORIZONTAL : MIRROR_VERTICAL;
          }
        } else {
          this.cart.prgRamEnabled = (value & 0x80) !== 0;
          this.cart.prgRamWritable = (value & 0x40) === 0;
        }
        break;

      case 0xc000:
        if (even) this.irqLatch = value;
        else { this.irqCounter = 0; this.irqReload = true; }
        break;

      case 0xe000:
        if (even) {
          this.irqEnabled = false;
          this.irqPending = false;
          this.cart.nes.cpu.setIRQ(IRQ_MAPPER, false);
        } else {
          this.irqEnabled = true;
        }
        break;
    }
  }

  updateBanks() {
    const r = this.registers;
    const lastBank = this.prgBankCount - 1;

    if (this.prgMode === 0) {
      this.setPrgBank8(0, r[6]);
      this.setPrgBank8(1, r[7]);
      this.setPrgBank8(2, lastBank - 1);
    } else {
      this.setPrgBank8(0, lastBank - 1);
      this.setPrgBank8(1, r[7]);
      this.setPrgBank8(2, r[6]);
    }
    this.setPrgBank8(3, lastBank);

    if (this.chrMode === 0) {
      this.setChrBank2(0, r[0] >> 1);
      this.setChrBank2(2, r[1] >> 1);
      this.setChrBank1(4, r[2]);
      this.setChrBank1(5, r[3]);
      this.setChrBank1(6, r[4]);
      this.setChrBank1(7, r[5]);
    } else {
      this.setChrBank1(0, r[2]);
      this.setChrBank1(1, r[3]);
      this.setChrBank1(2, r[4]);
      this.setChrBank1(3, r[5]);
      this.setChrBank2(4, r[0] >> 1);
      this.setChrBank2(6, r[1] >> 1);
    }
  }

  onScanline() {
    if (this.irqCounter === 0 || this.irqReload) {
      this.irqCounter = this.irqLatch;
      this.irqReload = false;
    } else {
      this.irqCounter--;
    }

    if (this.irqCounter === 0 && this.irqEnabled) {
      this.irqPending = true;
      this.cart.nes.cpu.setIRQ(IRQ_MAPPER, true);
    }
  }

  saveState() {
    return Object.assign(super.saveState(), {
      bankSelect: this.bankSelect,
      registers: this.registers.slice(),
      prgMode: this.prgMode, chrMode: this.chrMode,
      irqLatch: this.irqLatch, irqCounter: this.irqCounter,
      irqReload: this.irqReload, irqEnabled: this.irqEnabled,
      mirroring: this.cart.mirroring,
    });
  }

  loadState(s) {
    super.loadState(s);
    this.bankSelect = s.bankSelect;
    this.registers.set(s.registers);
    this.prgMode = s.prgMode; this.chrMode = s.chrMode;
    this.irqLatch = s.irqLatch; this.irqCounter = s.irqCounter;
    this.irqReload = s.irqReload; this.irqEnabled = s.irqEnabled;
    this.cart.mirroring = s.mirroring;
  }
}

// ---------------------------------------------------------------------------
// 7 — AxROM
// ---------------------------------------------------------------------------

class AxROM extends Mapper {
  reset() {
    this.setPrgBank32(0);
    this.setChrBank8(0);
    this.cart.mirroring = MIRROR_SINGLE_LOW;
  }

  cpuWrite(addr, value) {
    if (addr < 0x8000) { super.cpuWrite(addr, value); return; }
    this.setPrgBank32(value & 0x07);
    this.cart.mirroring = (value & 0x10) ? MIRROR_SINGLE_HIGH : MIRROR_SINGLE_LOW;
  }

  saveState() {
    return Object.assign(super.saveState(), { mirroring: this.cart.mirroring });
  }

  loadState(s) { super.loadState(s); this.cart.mirroring = s.mirroring; }
}

// ---------------------------------------------------------------------------
// 9 / 10 — MMC2 / MMC4 (PxROM / FxROM)
//
// The CHR banks are switched by the PPU itself: fetching tile $FD or $FE from
// either pattern table flips the corresponding latch.
// ---------------------------------------------------------------------------

class MMC2 extends Mapper {
  constructor(cart, mmc4) {
    super(cart);
    this.mmc4 = mmc4;
  }

  reset() {
    this.latch0 = 0xfe;
    this.latch1 = 0xfe;
    this.chrFD0 = 0; this.chrFE0 = 0;
    this.chrFD1 = 0; this.chrFE1 = 0;
    this.prgBank = 0;

    const banks8 = this.prgBankCount;
    if (this.mmc4) {
      this.setPrgBank16(0, 0);
      this.setPrgBank16(2, (banks8 >> 1) - 1);
    } else {
      this.setPrgBank8(0, 0);
      this.setPrgBank8(1, banks8 - 3);
      this.setPrgBank8(2, banks8 - 2);
      this.setPrgBank8(3, banks8 - 1);
    }
    this.updateChr();
  }

  cpuWrite(addr, value) {
    if (addr < 0x8000) { super.cpuWrite(addr, value); return; }

    switch (addr & 0xf000) {
      case 0xa000:
        this.prgBank = value & 0x0f;
        if (this.mmc4) this.setPrgBank16(0, this.prgBank);
        else this.setPrgBank8(0, this.prgBank);
        break;
      case 0xb000: this.chrFD0 = value & 0x1f; this.updateChr(); break;
      case 0xc000: this.chrFE0 = value & 0x1f; this.updateChr(); break;
      case 0xd000: this.chrFD1 = value & 0x1f; this.updateChr(); break;
      case 0xe000: this.chrFE1 = value & 0x1f; this.updateChr(); break;
      case 0xf000:
        this.cart.mirroring = (value & 1) ? MIRROR_HORIZONTAL : MIRROR_VERTICAL;
        break;
    }
  }

  updateChr() {
    this.setChrBank4(0, this.latch0 === 0xfd ? this.chrFD0 : this.chrFE0);
    this.setChrBank4(4, this.latch1 === 0xfd ? this.chrFD1 : this.chrFE1);
  }

  ppuRead(addr) {
    const value = super.ppuRead(addr);

    // The latch flips *after* the fetch completes.
    const tile = addr & 0x0ff8;
    if (addr < 0x1000) {
      if (tile === 0x0fd8) { this.latch0 = 0xfd; this.updateChr(); }
      else if (tile === 0x0fe8) { this.latch0 = 0xfe; this.updateChr(); }
    } else {
      if (tile === 0x0fd8) { this.latch1 = 0xfd; this.updateChr(); }
      else if (tile === 0x0fe8) { this.latch1 = 0xfe; this.updateChr(); }
    }

    return value;
  }

  saveState() {
    return Object.assign(super.saveState(), {
      latch0: this.latch0, latch1: this.latch1,
      chrFD0: this.chrFD0, chrFE0: this.chrFE0,
      chrFD1: this.chrFD1, chrFE1: this.chrFE1,
      prgBank: this.prgBank, mirroring: this.cart.mirroring,
    });
  }

  loadState(s) {
    super.loadState(s);
    this.latch0 = s.latch0; this.latch1 = s.latch1;
    this.chrFD0 = s.chrFD0; this.chrFE0 = s.chrFE0;
    this.chrFD1 = s.chrFD1; this.chrFE1 = s.chrFE1;
    this.prgBank = s.prgBank; this.cart.mirroring = s.mirroring;
  }
}

// ---------------------------------------------------------------------------
// 11 / 66 — Colour Dreams and GxROM: one register holding both bank numbers
// ---------------------------------------------------------------------------

class BankSwitchBoth extends Mapper {
  constructor(cart, prgShift, prgMask, chrShift, chrMask) {
    super(cart);
    this.prgShift = prgShift;
    this.prgMask = prgMask;
    this.chrShift = chrShift;
    this.chrMask = chrMask;
  }

  reset() {
    this.setPrgBank32(0);
    this.setChrBank8(0);
    this.reg = 0;
  }

  cpuWrite(addr, value) {
    if (addr < 0x8000) { super.cpuWrite(addr, value); return; }
    this.reg = value;
    this.setPrgBank32((value >> this.prgShift) & this.prgMask);
    this.setChrBank8((value >> this.chrShift) & this.chrMask);
  }

  saveState() { return Object.assign(super.saveState(), { reg: this.reg }); }
  loadState(s) { super.loadState(s); this.reg = s.reg; }
}

// ---------------------------------------------------------------------------
// 71 — Camerica/Codemasters (UxROM-like with optional single-screen control)
// ---------------------------------------------------------------------------

class Camerica extends Mapper {
  reset() {
    this.setPrgBank16(0, 0);
    this.setPrgBank16(2, (this.cart.prgRom.length >> 14) - 1);
    this.setChrBank8(0);
    this.bank = 0;
  }

  cpuWrite(addr, value) {
    if (addr < 0x8000) { super.cpuWrite(addr, value); return; }
    if (addr >= 0x9000 && addr <= 0x9fff) {
      this.cart.mirroring = (value & 0x10) ? MIRROR_SINGLE_HIGH : MIRROR_SINGLE_LOW;
    } else if (addr >= 0xc000) {
      this.bank = value & 0x0f;
      this.setPrgBank16(0, this.bank);
    }
  }

  saveState() {
    return Object.assign(super.saveState(), {
      bank: this.bank, mirroring: this.cart.mirroring,
    });
  }

  loadState(s) {
    super.loadState(s);
    this.bank = s.bank;
    this.cart.mirroring = s.mirroring;
  }
}

// ---------------------------------------------------------------------------
// 87 / 184 — simple latch-on-$6000 CHR switchers
// ---------------------------------------------------------------------------

class ChrLatch extends Mapper {
  constructor(cart, decode) {
    super(cart);
    this.decode = decode;
  }

  reset() {
    const banks16 = this.cart.prgRom.length >> 14;
    this.setPrgBank16(0, 0);
    this.setPrgBank16(2, banks16 > 1 ? 1 : 0);
    this.setChrBank8(0);
    this.reg = 0;
  }

  cpuWrite(addr, value) {
    if (addr >= 0x6000 && addr < 0x8000) {
      this.reg = value;
      this.setChrBank8(this.decode(value));
      return;
    }
    super.cpuWrite(addr, value);
  }

  saveState() { return Object.assign(super.saveState(), { reg: this.reg }); }
  loadState(s) { super.loadState(s); this.reg = s.reg; }
}

/** IRQ source bit used by mapper-generated interrupts. */
export const IRQ_MAPPER = 0x01;
/** IRQ source bit used by the APU frame counter and DMC. */
export const IRQ_APU = 0x02;

export const SUPPORTED_MAPPERS = [0, 1, 2, 3, 4, 7, 9, 10, 11, 66, 71, 87, 184];

export function createMapper(number, cart) {
  switch (number) {
    case 0: return new NROM(cart);
    case 1: return new MMC1(cart);
    case 2: return new UxROM(cart);
    case 3: return new CNROM(cart);
    case 4: return new MMC3(cart);
    case 7: return new AxROM(cart);
    case 9: return new MMC2(cart, false);
    case 10: return new MMC2(cart, true);
    case 11: return new BankSwitchBoth(cart, 0, 0x03, 4, 0x0f);
    case 66: return new BankSwitchBoth(cart, 4, 0x03, 0, 0x03);
    case 71: return new Camerica(cart);
    case 87: return new ChrLatch(cart, (v) => ((v & 1) << 1) | ((v >> 1) & 1));
    case 184: return new ChrLatch(cart, (v) => v & 0x07);
    default: return null;
  }
}
