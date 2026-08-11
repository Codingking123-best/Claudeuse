// The four DMA channels.
//
// Each channel copies between two addresses on a trigger: immediately, at
// VBlank, at HBlank, or — for channels 1 and 2 — whenever a sound FIFO runs
// dry. Priority runs from channel 0 down, and a higher-priority channel wins
// if several are ready at once.

export const TIMING_IMMEDIATE = 0;
export const TIMING_VBLANK = 1;
export const TIMING_HBLANK = 2;
export const TIMING_SPECIAL = 3;

const ADDRESS_INCREMENT = 0;
const ADDRESS_DECREMENT = 1;
const ADDRESS_FIXED = 2;
const ADDRESS_RELOAD = 3;

export class DMAChannel {
  constructor(dma, index) {
    this.dma = dma;
    this.index = index;
    // Channels 0-2 count in 14 bits, channel 3 in 16.
    this.countMask = index === 3 ? 0xffff : 0x3fff;
    this.maxCount = index === 3 ? 0x10000 : 0x4000;
    this.reset();
  }

  reset() {
    this.source = 0;
    this.dest = 0;
    this.count = 0;
    this.control = 0;

    this.internalSource = 0;
    this.internalDest = 0;
    this.internalCount = 0;
    this.enabled = false;
  }

  get destControl() { return (this.control >> 5) & 3; }
  get sourceControl() { return (this.control >> 7) & 3; }
  get repeat() { return (this.control & 0x0200) !== 0; }
  get wide() { return (this.control & 0x0400) !== 0; }
  get timing() { return (this.control >> 12) & 3; }
  get irqEnabled() { return (this.control & 0x4000) !== 0; }

  writeControl(value) {
    const wasEnabled = this.enabled;
    this.control = value & 0xffff;
    this.enabled = (value & 0x8000) !== 0;

    if (this.enabled && !wasEnabled) {
      // Enabling latches the addresses and count into the working copies.
      this.internalSource = this.source;
      this.internalDest = this.dest;
      this.latchCount();
      if (this.timing === TIMING_IMMEDIATE) this.dma.schedule(this.index);
    } else if (!this.enabled) {
      this.dma.cancel(this.index);
    }
  }

  latchCount() {
    const count = this.count & this.countMask;
    this.internalCount = count === 0 ? this.maxCount : count;
  }

  /** A sound FIFO transfer is always four fixed-destination words. */
  get isSoundFifo() {
    return (this.index === 1 || this.index === 2) && this.timing === TIMING_SPECIAL;
  }

  run() {
    const memory = this.dma.gba.memory;
    const fifo = this.isSoundFifo;

    const wide = fifo || this.wide;
    const step = wide ? 4 : 2;
    const units = fifo ? 4 : this.internalCount;

    let source = this.internalSource;
    let dest = this.internalDest;

    const sourceControl = this.sourceControl;
    const destControl = fifo ? ADDRESS_FIXED : this.destControl;

    // EEPROM needs the transfer length to tell a 512-byte part from an 8KB
    // one, since the address width is the only difference on the wire.
    if (this.index === 3 && memory.save.isEeprom) {
      memory.save.noteEepromTransferLength(this.internalCount);
    }

    for (let i = 0; i < units; i++) {
      if (wide) {
        memory.write32(dest, memory.read32(source));
      } else {
        memory.write16(dest, memory.read16(source));
      }

      if (sourceControl === ADDRESS_INCREMENT) source += step;
      else if (sourceControl === ADDRESS_DECREMENT) source -= step;

      if (destControl === ADDRESS_INCREMENT || destControl === ADDRESS_RELOAD) dest += step;
      else if (destControl === ADDRESS_DECREMENT) dest -= step;
    }

    this.internalSource = source >>> 0;
    this.internalDest = dest >>> 0;

    if (this.irqEnabled) this.dma.gba.io.raiseInterrupt(8 + this.index);

    if (this.repeat && this.timing !== TIMING_IMMEDIATE) {
      // A repeating channel stays armed; reload-mode destinations rewind.
      if (!fifo) this.latchCount();
      if (this.destControl === ADDRESS_RELOAD) this.internalDest = this.dest;
    } else {
      this.enabled = false;
      this.control &= ~0x8000;
    }

    // Rough cost: two bus accesses per unit.
    return units * 2 + 2;
  }

  saveState() {
    return {
      source: this.source, dest: this.dest, count: this.count,
      control: this.control, internalSource: this.internalSource,
      internalDest: this.internalDest, internalCount: this.internalCount,
      enabled: this.enabled,
    };
  }

  loadState(s) { Object.assign(this, s); }
}

export class DMAController {
  constructor(gba) {
    this.gba = gba;
    this.channels = [0, 1, 2, 3].map((index) => new DMAChannel(this, index));
    this.pending = 0;   // bitmask of channels waiting to run
  }

  reset() {
    for (const channel of this.channels) channel.reset();
    this.pending = 0;
  }

  schedule(index) { this.pending |= 1 << index; }
  cancel(index) { this.pending &= ~(1 << index); }

  /** Arm every enabled channel waiting on this trigger. */
  trigger(timing) {
    for (const channel of this.channels) {
      if (channel.enabled && channel.timing === timing) this.schedule(channel.index);
    }
  }

  /** Arm the sound FIFO channel feeding `fifoAddress`, if any. */
  triggerSoundFifo(fifoAddress) {
    for (const channel of this.channels) {
      if (!channel.enabled || !channel.isSoundFifo) continue;
      if ((channel.dest >>> 0) === fifoAddress) this.schedule(channel.index);
    }
  }

  get hasPending() { return this.pending !== 0; }

  /** Run the highest-priority armed channel. Returns the cycles consumed. */
  step() {
    if (this.pending === 0) return 0;
    for (let index = 0; index < 4; index++) {
      if ((this.pending & (1 << index)) === 0) continue;
      this.pending &= ~(1 << index);
      const channel = this.channels[index];
      if (!channel.enabled) continue;
      return channel.run();
    }
    return 0;
  }

  saveState() {
    return {
      channels: this.channels.map((channel) => channel.saveState()),
      pending: this.pending,
    };
  }

  loadState(s) {
    s.channels.forEach((state, i) => this.channels[i].loadState(state));
    this.pending = s.pending;
  }
}
