// I/O registers at $04000000, plus interrupt control.
//
// Most registers are plain 16-bit storage that another subsystem reads when it
// needs them; the ones with side effects (starting a DMA, arming a timer,
// acknowledging an interrupt) are intercepted here and forwarded.

// Interrupt bit positions in IE/IF.
export const IRQ_VBLANK = 0;
export const IRQ_HBLANK = 1;
export const IRQ_VCOUNT = 2;
export const IRQ_TIMER0 = 3;
export const IRQ_SERIAL = 7;
export const IRQ_DMA0 = 8;
export const IRQ_KEYPAD = 12;
export const IRQ_GAMEPAK = 13;

// Register offsets worth naming.
const DISPSTAT = 0x004;
const VCOUNT = 0x006;
const KEYINPUT = 0x130;
const KEYCNT = 0x132;
const IE = 0x200;
const IF = 0x202;
const WAITCNT = 0x204;
const IME = 0x208;

export class IO {
  constructor(gba) {
    this.gba = gba;
    // One slot per 16-bit register across the whole $000-$3FE window.
    this.regs = new Uint16Array(0x200);
    this.reset();
  }

  reset() {
    this.regs.fill(0);
    this.ie = 0;
    this.if_ = 0;
    this.ime = 0;
    this.waitcnt = 0;
    this.keyInput = 0x03ff;    // all ten buttons released
    this.keyControl = 0;
    this.postFlag = 0;
  }

  // ---- Interrupts ----

  raiseInterrupt(bit) {
    this.if_ |= (1 << bit) & 0xffff;
    this.updateInterrupt();
  }

  /**
   * Feed the pending state to the CPU. A pending-and-enabled interrupt wakes
   * a halted CPU even when IME is clear — only the actual jump is gated by it.
   */
  updateInterrupt() {
    const pending = this.ie & this.if_;
    if (pending === 0) return;

    // A BIOS interrupt-wait sleeps until one specific interrupt arrives;
    // plain Halt wakes on any of them.
    const waiting = this.gba.intrWaitMask;
    if (waiting !== 0 && (this.if_ & waiting) === 0) return;

    this.gba.intrWaitMask = 0;
    this.gba.cpu.halted = false;
  }

  get interruptPending() {
    return this.ime !== 0 && (this.ie & this.if_) !== 0;
  }

  /** Called when the button state changes, to handle the keypad interrupt. */
  updateKeypadInterrupt() {
    if ((this.keyControl & 0x4000) === 0) return;
    const mask = this.keyControl & 0x03ff;
    // KEYINPUT is active-low, so invert to get "currently pressed".
    const pressed = (~this.keyInput) & 0x03ff;
    const matched = (this.keyControl & 0x8000) !== 0
      ? (pressed & mask) === mask     // AND: every selected button
      : (pressed & mask) !== 0;       // OR: any selected button
    if (matched) this.raiseInterrupt(IRQ_KEYPAD);
  }

  // ---- Reads ----

  read8(address) {
    const value = this.read16(address & ~1);
    return (address & 1) ? (value >> 8) & 0xff : value & 0xff;
  }

  read16(address) {
    const offset = address & 0xffff;
    if (offset >= 0x400) return 0;

    switch (offset) {
      case DISPSTAT: return this.gba.ppu.readDispStat();
      case VCOUNT: return this.gba.ppu.vcount;
      case KEYINPUT: return this.keyInput;
      case KEYCNT: return this.keyControl;
      case IE: return this.ie;
      case IF: return this.if_;
      case WAITCNT: return this.waitcnt;
      case IME: return this.ime;
      default:
        if (offset >= 0x060 && offset < 0x0b0) {
          return this.gba.apu.readRegister(offset);
        }
        if (offset >= 0x0b0 && offset < 0x0e0) {
          return this.readDMA(offset);
        }
        if (offset >= 0x100 && offset < 0x110) {
          return this.readTimer(offset);
        }
        return this.regs[offset >> 1];
    }
  }

  read32(address) {
    return ((this.read16(address) | (this.read16(address + 2) << 16)) | 0);
  }

  readDMA(offset) {
    const channel = ((offset - 0x0b0) / 12) | 0;
    const field = (offset - 0x0b0) % 12;
    // Only the control halfword reads back; the addresses and counts do not.
    if (field === 10) return this.gba.dma.channels[channel].control;
    return 0;
  }

  readTimer(offset) {
    const index = (offset - 0x100) >> 2;
    const timer = this.gba.timers.timers[index];
    return (offset & 2) ? timer.control : timer.counter;
  }

  // ---- Writes ----

  write8(address, value) {
    const offset = address & 0xffff;
    if (offset >= 0x400) return;

    // HALTCNT is the only byte-addressed register that matters.
    if (offset === 0x301) {
      if ((value & 0x80) === 0) this.gba.cpu.halted = true;
      return;
    }
    if (offset === 0x300) {
      this.postFlag = value & 1;
      return;
    }

    // Everything else widens: merge the byte into its halfword.
    const aligned = offset & ~1;
    const current = this.peek16(aligned);
    const merged = (offset & 1)
      ? (current & 0x00ff) | ((value & 0xff) << 8)
      : (current & 0xff00) | (value & 0xff);
    this.write16(aligned, merged);
  }

  /** Read back a register without side effects, for byte-write merging. */
  peek16(offset) {
    switch (offset) {
      case IE: return this.ie;
      case IF: return this.if_;
      case IME: return this.ime;
      case KEYCNT: return this.keyControl;
      default: return this.regs[offset >> 1];
    }
  }

  write16(address, value) {
    const offset = address & 0xffff;
    if (offset >= 0x400) return;
    value &= 0xffff;

    switch (offset) {
      case 0x000:
        this.regs[offset >> 1] = value;
        this.gba.ppu.writeDispCnt(value);
        return;
      case DISPSTAT:
        this.gba.ppu.writeDispStat(value);
        return;
      case VCOUNT:
        return;   // read-only

      case KEYINPUT:
        return;   // driven by the front end
      case KEYCNT:
        this.keyControl = value;
        this.updateKeypadInterrupt();
        return;

      case IE:
        this.ie = value;
        this.updateInterrupt();
        return;
      case IF:
        // Writing a one acknowledges that interrupt.
        this.if_ &= ~value;
        return;
      case WAITCNT:
        this.waitcnt = value;
        return;
      case IME:
        this.ime = value & 1;
        return;

      default:
        break;
    }

    if (offset >= 0x060 && offset < 0x0b0) {
      this.gba.apu.writeRegister(offset, value);
      return;
    }
    if (offset >= 0x0b0 && offset < 0x0e0) {
      this.writeDMA(offset, value);
      return;
    }
    if (offset >= 0x100 && offset < 0x110) {
      this.writeTimer(offset, value);
      return;
    }

    this.regs[offset >> 1] = value;

    // The PPU keeps its own copies of the scroll and affine registers because
    // some of them latch rather than being read live.
    if (offset >= 0x008 && offset <= 0x05e) this.gba.ppu.writeRegister(offset, value);
  }

  write32(address, value) {
    const offset = address & 0xffff;

    // The sound FIFOs are the only 32-bit registers that must not be split.
    if (offset === 0x0a0 || offset === 0x0a4) {
      this.gba.apu.writeFifo(offset === 0x0a0 ? 0 : 1, value >>> 0);
      return;
    }

    this.write16(address, value & 0xffff);
    this.write16(address + 2, (value >>> 16) & 0xffff);
  }

  writeDMA(offset, value) {
    const index = ((offset - 0x0b0) / 12) | 0;
    const field = (offset - 0x0b0) % 12;
    const channel = this.gba.dma.channels[index];

    switch (field) {
      case 0: channel.source = (channel.source & 0xffff0000) | value; break;
      case 2: channel.source = (channel.source & 0x0000ffff) | (value << 16); break;
      case 4: channel.dest = (channel.dest & 0xffff0000) | value; break;
      case 6: channel.dest = (channel.dest & 0x0000ffff) | (value << 16); break;
      case 8: channel.count = value; break;
      case 10: channel.writeControl(value); break;
      default: break;
    }
    channel.source >>>= 0;
    channel.dest >>>= 0;
  }

  writeTimer(offset, value) {
    const index = (offset - 0x100) >> 2;
    const timer = this.gba.timers.timers[index];
    if (offset & 2) timer.writeControl(value);
    else timer.reload = value & 0xffff;
  }

  /** Set the button state from the front end. Bits are active-low. */
  setKeyInput(mask) {
    this.keyInput = mask & 0x03ff;
    this.updateKeypadInterrupt();
  }

  saveState() {
    return {
      regs: this.regs.slice(),
      ie: this.ie, if_: this.if_, ime: this.ime, waitcnt: this.waitcnt,
      keyInput: this.keyInput, keyControl: this.keyControl,
      postFlag: this.postFlag,
    };
  }

  loadState(s) {
    this.regs.set(s.regs);
    this.ie = s.ie; this.if_ = s.if_; this.ime = s.ime;
    this.waitcnt = s.waitcnt;
    this.keyInput = s.keyInput; this.keyControl = s.keyControl;
    this.postFlag = s.postFlag;
  }
}
