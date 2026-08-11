// GBA memory map.
//
//   $00000000  16KB   BIOS (read-only)
//   $02000000  256KB  EWRAM, on a 16-bit bus
//   $03000000  32KB   IWRAM, on a 32-bit bus
//   $04000000         I/O registers
//   $05000000  1KB    palette RAM
//   $06000000  96KB   VRAM
//   $07000000  1KB    OAM
//   $08000000  32MB   cartridge ROM, mirrored into three waitstate regions
//   $0E000000         cartridge backup memory
//
// Every region mirrors within its slot, which games rely on. Byte writes are
// the fiddly part: palette, VRAM and OAM sit on 16-bit buses, so a byte write
// either widens to a halfword or is dropped, depending on where it lands.

import { SaveMemory, detectSaveType, SAVE_NONE } from './save.js';

export const REGION_BIOS = 0x0;
export const REGION_EWRAM = 0x2;
export const REGION_IWRAM = 0x3;
export const REGION_IO = 0x4;
export const REGION_PALETTE = 0x5;
export const REGION_VRAM = 0x6;
export const REGION_OAM = 0x7;

/**
 * A minimal replacement BIOS.
 *
 * Nintendo's BIOS is copyrighted, so this provides only what a game actually
 * needs to observe: the exception vectors, and the interrupt entry sequence
 * that dispatches to the handler address a game leaves at $03007FFC. The BIOS
 * function calls themselves are handled at the SWI instruction (see bios.js)
 * and never execute any of this code.
 */
function buildBios() {
  const bios = new Uint8Array(0x4000);
  const view = new DataView(bios.buffer);
  const word = (offset, value) => view.setUint32(offset, value >>> 0, true);

  // Exception vectors. B instructions branch to PC+8+offset.
  word(0x00, 0xea00002e);   // reset:            b $000000c0
  word(0x04, 0xeafffffe);   // undefined:        b .
  word(0x08, 0xea00004b);   // SWI:              b $0000013c
  word(0x0c, 0xeafffffe);   // prefetch abort:   b .
  word(0x10, 0xeafffffe);   // data abort:       b .
  word(0x14, 0xeafffffe);   // reserved:         b .
  word(0x18, 0xea000042);   // IRQ:              b $00000128
  word(0x1c, 0xeafffffe);   // FIQ:              b .

  // Reset lands here; direct boot jumps straight to the cartridge instead, so
  // this only needs to not run away.
  word(0xc0, 0xeafffffe);   // b .

  // Interrupt entry. This is the sequence games assume: registers saved, the
  // I/O base in r0, then an indirect jump through $03FFFFFC (which mirrors
  // $03007FFC) to the game's own handler, and a return that restores the CPSR.
  word(0x128, 0xe92d500f);  // stmfd sp!, {r0-r3, r12, lr}
  word(0x12c, 0xe3a00301);  // mov   r0, #0x04000000
  word(0x130, 0xe28fe000);  // add   lr, pc, #0
  word(0x134, 0xe510f004);  // ldr   pc, [r0, #-4]
  word(0x138, 0xe8bd500f);  // ldmfd sp!, {r0-r3, r12, lr}
  word(0x13c, 0xe25ef004);  // subs  pc, lr, #4

  return bios;
}

const BIOS_IMAGE = buildBios();

export class Memory {
  constructor(gba) {
    this.gba = gba;

    this.bios = BIOS_IMAGE;
    this.biosView = new DataView(this.bios.buffer);

    this.ewram = new Uint8Array(0x40000);
    this.ewramView = new DataView(this.ewram.buffer);

    this.iwram = new Uint8Array(0x8000);
    this.iwramView = new DataView(this.iwram.buffer);

    this.palette = new Uint8Array(0x400);
    this.paletteView = new DataView(this.palette.buffer);

    this.vram = new Uint8Array(0x18000);
    this.vramView = new DataView(this.vram.buffer);

    this.oam = new Uint8Array(0x400);
    this.oamView = new DataView(this.oam.buffer);

    this.rom = new Uint8Array(0);
    this.romView = new DataView(this.rom.buffer);
    this.romMask = 0;

    this.save = new SaveMemory(SAVE_NONE);

    // The GBA's data bus keeps the last value driven onto it; reads from
    // unmapped addresses return that rather than zero.
    this.openBus = 0;

    // Set by the PPU: object tiles start higher in bitmap modes, and that
    // boundary decides whether a byte write to VRAM is widened or dropped.
    this.objVramBase = 0x10000;
  }

  reset() {
    this.ewram.fill(0);
    this.iwram.fill(0);
    this.palette.fill(0);
    this.vram.fill(0);
    this.oam.fill(0);
    this.openBus = 0;
    this.save.reset();
  }

  loadROM(data) {
    // Pad to a multiple of four so 32-bit reads near the end stay in bounds.
    const size = (data.length + 3) & ~3;
    this.rom = new Uint8Array(size);
    this.rom.set(data);
    this.romView = new DataView(this.rom.buffer);

    // ROM mirrors up its next power of two.
    let mask = 1;
    while (mask < size) mask <<= 1;
    this.romMask = mask - 1;

    const type = detectSaveType(this.rom);
    this.save.setType(type);
    return type;
  }

  // ---- Reads ----

  read8(address) {
    address >>>= 0;
    switch ((address >>> 24) & 0xf) {
      case 0x0:
      case 0x1:
        return address < 0x4000 ? this.bios[address] : (this.openBus & 0xff);
      case 0x2: return this.ewram[address & 0x3ffff];
      case 0x3: return this.iwram[address & 0x7fff];
      case 0x4: return this.gba.io.read8(address);
      case 0x5: return this.palette[address & 0x3ff];
      case 0x6: return this.vram[vramOffset(address)];
      case 0x7: return this.oam[address & 0x3ff];
      case 0xe:
      case 0xf: return this.save.read(address);
      default: {
        // $08-$0D are the three waitstate views of the same cartridge ROM.
        const offset = address & this.romMask;
        return offset < this.rom.length ? this.rom[offset] : (this.openBus & 0xff);
      }
    }
  }

  read16(address) {
    address >>>= 0;
    const aligned = address & ~1;

    switch ((address >>> 24) & 0xf) {
      case 0x0:
      case 0x1:
        return aligned < 0x4000 ? this.biosView.getUint16(aligned, true) : (this.openBus & 0xffff);
      case 0x2: return this.ewramView.getUint16(aligned & 0x3fffe, true);
      case 0x3: return this.iwramView.getUint16(aligned & 0x7ffe, true);
      case 0x4: return this.gba.io.read16(aligned);
      case 0x5: return this.paletteView.getUint16(aligned & 0x3fe, true);
      case 0x6: return this.vramView.getUint16(vramOffset(aligned) & ~1, true);
      case 0x7: return this.oamView.getUint16(aligned & 0x3fe, true);
      case 0xe:
      case 0xf: {
        // The backup bus is 8 bits wide; a halfword read repeats the byte.
        const byte = this.save.read(address);
        return byte | (byte << 8);
      }
      default: {
        // EEPROM lives in the top of the cartridge space.
        if (this.isEepromAddress(address)) return this.save.readEeprom();
        const offset = aligned & this.romMask;
        if (offset + 1 < this.rom.length) {
          const value = this.romView.getUint16(offset, true);
          this.openBus = value | (value << 16);
          return value;
        }
        // Reads past the end of a cart return a pattern derived from the
        // address, which a few games depend on.
        return ((aligned >>> 1) & 0xffff);
      }
    }
  }

  read32(address) {
    address >>>= 0;
    const aligned = address & ~3;

    switch ((address >>> 24) & 0xf) {
      case 0x0:
      case 0x1:
        return aligned < 0x4000 ? this.biosView.getInt32(aligned, true) : (this.openBus | 0);
      case 0x2: return this.ewramView.getInt32(aligned & 0x3fffc, true);
      case 0x3: return this.iwramView.getInt32(aligned & 0x7ffc, true);
      case 0x4: return this.gba.io.read32(aligned);
      case 0x5: return this.paletteView.getInt32(aligned & 0x3fc, true);
      case 0x6: return this.vramView.getInt32(vramOffset(aligned) & ~3, true);
      case 0x7: return this.oamView.getInt32(aligned & 0x3fc, true);
      case 0xe:
      case 0xf: {
        const byte = this.save.read(address);
        return (byte | (byte << 8) | (byte << 16) | (byte << 24)) | 0;
      }
      default: {
        const offset = aligned & this.romMask;
        if (offset + 3 < this.rom.length) {
          const value = this.romView.getInt32(offset, true);
          this.openBus = value;
          return value;
        }
        const low = (aligned >>> 1) & 0xffff;
        return (low | ((low + 1) << 16)) | 0;
      }
    }
  }

  // ---- Writes ----

  write8(address, value) {
    address >>>= 0;
    value &= 0xff;

    switch ((address >>> 24) & 0xf) {
      case 0x2: this.ewram[address & 0x3ffff] = value; return;
      case 0x3: this.iwram[address & 0x7fff] = value; return;
      case 0x4: this.gba.io.write8(address, value); return;

      case 0x5:
        // Palette RAM has no byte access; the value is written to both halves.
        this.paletteView.setUint16(address & 0x3fe, value | (value << 8), true);
        return;

      case 0x6: {
        const offset = vramOffset(address);
        // Byte writes to the object region are dropped entirely; writes to
        // background data are widened to a halfword.
        if (offset >= this.objVramBase) return;
        this.vramView.setUint16(offset & ~1, value | (value << 8), true);
        return;
      }

      case 0x7:
        return;   // OAM ignores byte writes outright

      case 0xe:
      case 0xf:
        this.save.write(address, value);
        return;

      default:
        return;   // BIOS and ROM are read-only
    }
  }

  write16(address, value) {
    address >>>= 0;
    value &= 0xffff;
    const aligned = address & ~1;

    switch ((address >>> 24) & 0xf) {
      case 0x2: this.ewramView.setUint16(aligned & 0x3fffe, value, true); return;
      case 0x3: this.iwramView.setUint16(aligned & 0x7ffe, value, true); return;
      case 0x4: this.gba.io.write16(aligned, value); return;
      case 0x5: this.paletteView.setUint16(aligned & 0x3fe, value, true); return;
      case 0x6: this.vramView.setUint16(vramOffset(aligned) & ~1, value, true); return;
      case 0x7: this.oamView.setUint16(aligned & 0x3fe, value, true); return;
      case 0xe:
      case 0xf: this.save.write(address, value & 0xff); return;
      default:
        if (this.isEepromAddress(address)) this.save.writeEeprom(value);
        return;
    }
  }

  write32(address, value) {
    address >>>= 0;
    const aligned = address & ~3;

    switch ((address >>> 24) & 0xf) {
      case 0x2: this.ewramView.setInt32(aligned & 0x3fffc, value | 0, true); return;
      case 0x3: this.iwramView.setInt32(aligned & 0x7ffc, value | 0, true); return;
      case 0x4: this.gba.io.write32(aligned, value >>> 0); return;
      case 0x5: this.paletteView.setInt32(aligned & 0x3fc, value | 0, true); return;
      case 0x6: this.vramView.setInt32(vramOffset(aligned) & ~3, value | 0, true); return;
      case 0x7: this.oamView.setInt32(aligned & 0x3fc, value | 0, true); return;
      case 0xe:
      case 0xf: this.save.write(address, value & 0xff); return;
      default: return;
    }
  }

  /**
   * EEPROM is decoded in the top 256 bytes of the cartridge address space for
   * small ROMs, and across the whole $0D region for larger ones.
   */
  isEepromAddress(address) {
    if (!this.save.isEeprom) return false;
    const region = (address >>> 24) & 0xf;
    if (region !== 0xd) return false;
    if (this.rom.length > 0x1000000) return (address & 0x00ffff00) === 0x00ffff00;
    return true;
  }

  saveState() {
    return {
      ewram: this.ewram.slice(),
      iwram: this.iwram.slice(),
      palette: this.palette.slice(),
      vram: this.vram.slice(),
      oam: this.oam.slice(),
      openBus: this.openBus,
      objVramBase: this.objVramBase,
      save: this.save.saveState(),
    };
  }

  loadState(s) {
    this.ewram.set(s.ewram);
    this.iwram.set(s.iwram);
    this.palette.set(s.palette);
    this.vram.set(s.vram);
    this.oam.set(s.oam);
    this.openBus = s.openBus;
    this.objVramBase = s.objVramBase;
    this.save.loadState(s.save);
  }
}

/**
 * VRAM is 96KB in a 128KB slot: the upper 32KB mirrors the block below it,
 * and the whole thing repeats every 128KB.
 */
function vramOffset(address) {
  let offset = address & 0x1ffff;
  if (offset >= 0x18000) offset -= 0x8000;
  return offset;
}
