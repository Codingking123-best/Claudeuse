// BIOS calls, handled at the SWI instruction.
//
// Nintendo's BIOS is copyrighted, so instead of running its code we intercept
// the SWI and implement the documented behaviour directly. That covers what
// games actually use: arithmetic helpers, the memory copies, the decompressors
// and the interrupt waits.

export const SWI_SOFT_RESET = 0x00;
export const SWI_HALT = 0x02;
export const SWI_INTR_WAIT = 0x04;
export const SWI_VBLANK_INTR_WAIT = 0x05;
export const SWI_DIV = 0x06;

export class BIOS {
  constructor(gba) {
    this.gba = gba;
  }

  /**
   * Handle a SWI. Returns true if it was serviced here, false to let the CPU
   * take the real exception.
   */
  handle(cpu, number) {
    switch (number) {
      case 0x00: this.softReset(cpu); return true;
      case 0x01: this.registerRamReset(cpu); return true;

      case 0x02:   // Halt
        cpu.halted = true;
        return true;

      case 0x03:   // Stop: the same thing as far as we are concerned
        cpu.halted = true;
        return true;

      case 0x04: this.intrWait(cpu, cpu.regs[0] !== 0, cpu.regs[1] & 0xffff); return true;
      case 0x05: this.intrWait(cpu, true, 1); return true;

      case 0x06: this.div(cpu, cpu.regs[0], cpu.regs[1]); return true;
      case 0x07: this.div(cpu, cpu.regs[1], cpu.regs[0]); return true;

      case 0x08: {   // Sqrt
        const value = cpu.regs[0] >>> 0;
        cpu.regs[0] = Math.floor(Math.sqrt(value)) | 0;
        return true;
      }

      case 0x09: {   // ArcTan
        const x = (cpu.regs[0] << 16) >> 16;
        cpu.regs[0] = Math.round(Math.atan(x / 16384) * 0x8000 / Math.PI) | 0;
        return true;
      }

      case 0x0a: {   // ArcTan2
        const x = (cpu.regs[0] << 16) >> 16;
        const y = (cpu.regs[1] << 16) >> 16;
        let angle = Math.atan2(y, x) / (2 * Math.PI);
        if (angle < 0) angle += 1;
        cpu.regs[0] = Math.round(angle * 0x10000) & 0xffff;
        return true;
      }

      case 0x0b: this.cpuSet(cpu); return true;
      case 0x0c: this.cpuFastSet(cpu); return true;

      case 0x0d:   // GetBiosChecksum: games compare this to detect the model
        cpu.regs[0] = 0xbaae187f | 0;
        return true;

      case 0x0e: this.bgAffineSet(cpu); return true;
      case 0x0f: this.objAffineSet(cpu); return true;

      case 0x10: this.bitUnPack(cpu); return true;
      case 0x11:
      case 0x12: this.lz77UnComp(cpu); return true;
      case 0x13: this.huffUnComp(cpu); return true;
      case 0x14:
      case 0x15: this.rlUnComp(cpu); return true;
      case 0x16:
      case 0x17: this.diffUnFilter(cpu, 8); return true;
      case 0x18: this.diffUnFilter(cpu, 16); return true;

      case 0x19:   // SoundBias
        return true;

      case 0x1f: {  // MidiKey2Freq
        const frequency = this.gba.memory.read32(cpu.regs[0] + 4) >>> 0;
        const exponent = (180 - cpu.regs[1] - cpu.regs[2] / 256);
        cpu.regs[0] = Math.round(frequency / Math.pow(2, exponent / 12)) | 0;
        return true;
      }

      default:
        // Anything unimplemented is a no-op rather than a hang.
        return true;
    }
  }

  get memory() { return this.gba.memory; }

  softReset(cpu) {
    // Clear the stacks and jump to the cartridge entry point.
    this.memory.iwram.fill(0, 0x7e00, 0x8000);
    cpu.reset(0x08000000, 0x1f);
    cpu.regs[13] = 0x03007f00;
  }

  registerRamReset(cpu) {
    const flags = cpu.regs[0] & 0xff;
    const memory = this.memory;

    if (flags & 0x01) memory.ewram.fill(0);
    // IWRAM is cleared except for the last 512 bytes, which hold BIOS state.
    if (flags & 0x02) memory.iwram.fill(0, 0, 0x7e00);
    if (flags & 0x04) memory.palette.fill(0);
    if (flags & 0x08) memory.vram.fill(0);
    if (flags & 0x10) memory.oam.fill(0);
    if (flags & 0x80) {
      for (let offset = 0; offset < 0x56; offset += 2) {
        this.gba.io.write16(0x04000000 + offset, 0);
      }
    }
  }

  /**
   * Halt until one of the interrupts in `mask` is raised. The satisfied flag
   * is latched when the interrupt fires, because the game's own handler
   * acknowledges IF before control returns here.
   */
  intrWait(cpu, clearPending, mask) {
    this.gba.io.ime = 1;
    if (clearPending) this.gba.io.if_ &= ~mask;

    this.gba.intrWaitMask = mask;
    this.gba.intrWaitSatisfied = false;
    cpu.halted = true;
  }

  div(cpu, numerator, denominator) {
    if (denominator === 0) {
      // The hardware returns these rather than faulting.
      cpu.regs[0] = numerator < 0 ? -1 : 1;
      cpu.regs[1] = numerator;
      cpu.regs[3] = 1;
      return;
    }
    const quotient = (numerator / denominator) | 0;
    const remainder = (numerator % denominator) | 0;
    cpu.regs[0] = quotient;
    cpu.regs[1] = remainder;
    cpu.regs[3] = Math.abs(quotient) | 0;
  }

  cpuSet(cpu) {
    const memory = this.memory;
    let source = cpu.regs[0] >>> 0;
    let dest = cpu.regs[1] >>> 0;
    const control = cpu.regs[2] >>> 0;

    const count = control & 0x001fffff;
    const fill = (control & 0x01000000) !== 0;
    const wide = (control & 0x04000000) !== 0;

    if (wide) {
      source &= ~3; dest &= ~3;
      const value = fill ? memory.read32(source) : 0;
      for (let i = 0; i < count; i++) {
        memory.write32(dest, fill ? value : memory.read32(source + i * 4));
        dest += 4;
      }
    } else {
      source &= ~1; dest &= ~1;
      const value = fill ? memory.read16(source) : 0;
      for (let i = 0; i < count; i++) {
        memory.write16(dest, fill ? value : memory.read16(source + i * 2));
        dest += 2;
      }
    }
  }

  cpuFastSet(cpu) {
    const memory = this.memory;
    let source = (cpu.regs[0] >>> 0) & ~3;
    let dest = (cpu.regs[1] >>> 0) & ~3;
    const control = cpu.regs[2] >>> 0;

    // The count is rounded up to a whole eight-word block.
    const count = (((control & 0x001fffff) + 7) & ~7);
    const fill = (control & 0x01000000) !== 0;
    const value = fill ? memory.read32(source) : 0;

    for (let i = 0; i < count; i++) {
      memory.write32(dest, fill ? value : memory.read32(source + i * 4));
      dest += 4;
    }
  }

  // ---- Decompressors ----

  /**
   * LZ77: a header word giving the output size, then flag bytes each
   * describing eight tokens — a literal byte, or a back-reference.
   */
  lz77UnComp(cpu) {
    const memory = this.memory;
    let source = cpu.regs[0] >>> 0;
    let dest = cpu.regs[1] >>> 0;

    const header = memory.read32(source) >>> 0;
    source += 4;
    let remaining = header >>> 8;

    while (remaining > 0) {
      const flags = memory.read8(source++);

      for (let bit = 7; bit >= 0 && remaining > 0; bit--) {
        if ((flags & (1 << bit)) === 0) {
          memory.write8(dest++, memory.read8(source++));
          remaining--;
          continue;
        }

        const high = memory.read8(source++);
        const low = memory.read8(source++);
        const length = (high >> 4) + 3;
        const displacement = (((high & 0x0f) << 8) | low) + 1;

        for (let i = 0; i < length && remaining > 0; i++) {
          memory.write8(dest, memory.read8(dest - displacement));
          dest++;
          remaining--;
        }
      }
    }
  }

  /** Run-length: a flag byte selects a repeat count or a literal run. */
  rlUnComp(cpu) {
    const memory = this.memory;
    let source = cpu.regs[0] >>> 0;
    let dest = cpu.regs[1] >>> 0;

    const header = memory.read32(source) >>> 0;
    source += 4;
    let remaining = header >>> 8;

    while (remaining > 0) {
      const flag = memory.read8(source++);

      if (flag & 0x80) {
        const length = (flag & 0x7f) + 3;
        const value = memory.read8(source++);
        for (let i = 0; i < length && remaining > 0; i++) {
          memory.write8(dest++, value);
          remaining--;
        }
      } else {
        const length = (flag & 0x7f) + 1;
        for (let i = 0; i < length && remaining > 0; i++) {
          memory.write8(dest++, memory.read8(source++));
          remaining--;
        }
      }
    }
  }

  /**
   * Huffman: a tree stored as a table of nodes, then a bitstream read most
   * significant bit first out of 32-bit words.
   */
  huffUnComp(cpu) {
    const memory = this.memory;
    let source = cpu.regs[0] >>> 0;
    let dest = cpu.regs[1] >>> 0;

    const header = memory.read32(source) >>> 0;
    const symbolBits = header & 0x0f;
    let remaining = header >>> 8;

    const treeStart = source + 4;
    const treeSize = (memory.read8(treeStart) + 1) * 2;
    let stream = treeStart + treeSize;

    let node = treeStart + 1;
    let current = 0;
    let filled = 0;
    let word = memory.read32(stream) >>> 0;
    stream += 4;
    let bitsLeft = 32;

    while (remaining > 0) {
      if (bitsLeft === 0) {
        word = memory.read32(stream) >>> 0;
        stream += 4;
        bitsLeft = 32;
      }

      const bit = (word >>> 31) & 1;
      word = (word << 1) >>> 0;
      bitsLeft--;

      const nodeValue = memory.read8(node);
      // The child pair is aligned to twice the offset field, past this node.
      const next = ((node & ~1) + ((nodeValue & 0x3f) + 1) * 2 + bit) >>> 0;
      const isLeaf = (nodeValue & (bit ? 0x40 : 0x80)) !== 0;

      if (isLeaf) {
        const symbol = memory.read8(next);
        current |= (symbol & ((1 << symbolBits) - 1)) << filled;
        filled += symbolBits;

        if (filled >= 8) {
          for (let i = 0; i < filled; i += 8) {
            if (remaining === 0) break;
            memory.write8(dest++, (current >>> i) & 0xff);
            remaining--;
          }
          current = 0;
          filled = 0;
        }
        node = treeStart + 1;
      } else {
        node = next;
      }
    }
  }

  /** Delta filters: each byte or halfword is stored as a difference. */
  diffUnFilter(cpu, width) {
    const memory = this.memory;
    let source = cpu.regs[0] >>> 0;
    let dest = cpu.regs[1] >>> 0;

    const header = memory.read32(source) >>> 0;
    source += 4;
    let remaining = header >>> 8;
    let accumulator = 0;

    if (width === 8) {
      while (remaining > 0) {
        accumulator = (accumulator + memory.read8(source++)) & 0xff;
        memory.write8(dest++, accumulator);
        remaining--;
      }
    } else {
      while (remaining > 0) {
        accumulator = (accumulator + memory.read16(source)) & 0xffff;
        source += 2;
        memory.write16(dest, accumulator);
        dest += 2;
        remaining -= 2;
      }
    }
  }

  /** Widen packed 1/2/4/8-bit values into a larger field, with an offset. */
  bitUnPack(cpu) {
    const memory = this.memory;
    let source = cpu.regs[0] >>> 0;
    let dest = cpu.regs[1] >>> 0;
    const info = cpu.regs[2] >>> 0;

    const length = memory.read16(info);
    const sourceWidth = memory.read8(info + 2);
    const destWidth = memory.read8(info + 3);
    const offsetField = memory.read32(info + 4) >>> 0;
    const offset = offsetField & 0x7fffffff;
    const offsetZero = (offsetField & 0x80000000) !== 0;

    const mask = (1 << sourceWidth) - 1;
    let buffer = 0;
    let filled = 0;

    for (let i = 0; i < length; i++) {
      const byte = memory.read8(source + i);
      for (let bit = 0; bit < 8; bit += sourceWidth) {
        let value = (byte >> bit) & mask;
        if (value !== 0 || offsetZero) value += offset;

        buffer |= (value << filled) >>> 0;
        filled += destWidth;

        if (filled >= 32) {
          memory.write32(dest, buffer | 0);
          dest += 4;
          buffer = 0;
          filled = 0;
        }
      }
    }

    if (filled > 0) memory.write32(dest, buffer | 0);
  }

  // ---- Affine helpers ----

  /** Build BG rotation/scaling parameters from a source descriptor. */
  bgAffineSet(cpu) {
    const memory = this.memory;
    let source = cpu.regs[0] >>> 0;
    let dest = cpu.regs[1] >>> 0;
    const count = cpu.regs[2] >>> 0;

    for (let i = 0; i < count; i++) {
      const centreX = memory.read32(source) | 0;
      const centreY = memory.read32(source + 4) | 0;
      const displayX = (memory.read16(source + 8) << 16) >> 16;
      const displayY = (memory.read16(source + 10) << 16) >> 16;
      const scaleX = (memory.read16(source + 12) << 16) >> 16;
      const scaleY = (memory.read16(source + 14) << 16) >> 16;
      const angle = (memory.read16(source + 16) >> 8) & 0xff;
      source += 20;

      const radians = angle * 2 * Math.PI / 256;
      const cos = Math.cos(radians);
      const sin = Math.sin(radians);

      const pa = Math.round(scaleX * cos) | 0;
      const pb = Math.round(-scaleX * sin) | 0;
      const pc = Math.round(scaleY * sin) | 0;
      const pd = Math.round(scaleY * cos) | 0;

      memory.write16(dest, pa & 0xffff);
      memory.write16(dest + 2, pb & 0xffff);
      memory.write16(dest + 4, pc & 0xffff);
      memory.write16(dest + 6, pd & 0xffff);
      memory.write32(dest + 8, (centreX - (pa * displayX + pb * displayY)) | 0);
      memory.write32(dest + 12, (centreY - (pc * displayX + pd * displayY)) | 0);
      dest += 16;
    }
  }

  /** The same for sprites, where the four values are written 8 bytes apart. */
  objAffineSet(cpu) {
    const memory = this.memory;
    let source = cpu.regs[0] >>> 0;
    let dest = cpu.regs[1] >>> 0;
    const count = cpu.regs[2] >>> 0;
    const stride = cpu.regs[3] >>> 0;

    for (let i = 0; i < count; i++) {
      const scaleX = (memory.read16(source) << 16) >> 16;
      const scaleY = (memory.read16(source + 2) << 16) >> 16;
      const angle = (memory.read16(source + 4) >> 8) & 0xff;
      source += 8;

      const radians = angle * 2 * Math.PI / 256;
      const cos = Math.cos(radians);
      const sin = Math.sin(radians);

      memory.write16(dest, Math.round(scaleX * cos) & 0xffff);
      memory.write16(dest + stride, Math.round(-scaleX * sin) & 0xffff);
      memory.write16(dest + stride * 2, Math.round(scaleY * sin) & 0xffff);
      memory.write16(dest + stride * 3, Math.round(scaleY * cos) & 0xffff);
      dest += stride * 4;
    }
  }
}
