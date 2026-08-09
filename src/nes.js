// System bus: wires the CPU, PPU, APU, controllers and cartridge together and
// runs the machine one frame at a time.

import { CPU } from './cpu.js';
import { PPU, SCREEN_WIDTH, SCREEN_HEIGHT } from './ppu.js';
import { APU } from './apu.js';
import { Cartridge } from './cartridge.js';
import { Controller } from './controller.js';

export const FRAME_RATE = 60.0988;   // NTSC
export const CYCLES_PER_FRAME = 29780.5;

export class NES {
  constructor(options = {}) {
    this.cpu = new CPU(this);
    this.ppu = new PPU(this);
    this.apu = new APU(this, options.sampleRate || 44100);
    this.controllers = [new Controller(), new Controller()];
    this.cartridge = null;

    this.ram = new Uint8Array(0x800);
    this.dmaBuffer = new Uint8Array(256);
    this.openBus = 0;
    this.frameCount = 0;

    // Set while a save state is being restored, so mid-instruction PPU/APU
    // side effects from the load itself are not double-counted.
    this.loading = false;
  }

  get frameBuffer() { return this.ppu.frameBuffer; }
  get frameEmphasis() { return this.ppu.frameEmphasis; }
  get loaded() { return this.cartridge !== null; }

  loadROM(data) {
    const cartridge = new Cartridge(this, data);
    this.cartridge = cartridge;
    this.reset();
    return cartridge;
  }

  unload() {
    this.cartridge = null;
    this.ppu.frameBuffer.fill(0);
  }

  reset() {
    this.ram.fill(0);
    if (this.cartridge) this.cartridge.reset();
    this.ppu.reset();
    this.apu.reset();
    this.cpu.reset();
    this.controllers[0].clear();
    this.controllers[1].clear();
    this.frameCount = 0;
  }

  // ---- CPU address space ----

  cpuRead(addr) {
    addr &= 0xffff;

    if (addr < 0x2000) {
      return this.ram[addr & 0x07ff];
    }
    if (addr < 0x4000) {
      return this.ppu.readRegister(addr & 7);
    }
    if (addr < 0x4020) {
      switch (addr) {
        case 0x4015: return this.apu.readStatus();
        case 0x4016: return (this.openBus & 0xe0) | this.controllers[0].read();
        case 0x4017: return (this.openBus & 0xe0) | this.controllers[1].read();
        default: return this.openBus;   // write-only APU registers read as open bus
      }
    }
    if (this.cartridge) {
      const value = this.cartridge.cpuRead(addr);
      this.openBus = value;
      return value;
    }
    return this.openBus;
  }

  cpuWrite(addr, value) {
    addr &= 0xffff;
    value &= 0xff;
    this.openBus = value;

    if (addr < 0x2000) {
      this.ram[addr & 0x07ff] = value;
      return;
    }
    if (addr < 0x4000) {
      this.ppu.writeRegister(addr & 7, value);
      return;
    }
    if (addr === 0x4014) {
      this.oamDMA(value);
      return;
    }
    if (addr === 0x4016) {
      this.controllers[0].write(value);
      this.controllers[1].write(value);
      return;
    }
    if (addr < 0x4020) {
      this.apu.writeRegister(addr, value);
      return;
    }
    if (this.cartridge) this.cartridge.cpuWrite(addr, value);
  }

  oamDMA(page) {
    const base = page << 8;
    const buffer = this.dmaBuffer;
    for (let i = 0; i < 256; i++) buffer[i] = this.cpuRead(base + i);
    this.ppu.writeOAMDMA(buffer);

    // 513 cycles, plus one more if the DMA starts on an odd CPU cycle.
    this.cpu.stall(513 + (this.cpu.cycles & 1));
  }

  /** Run one CPU instruction and the matching PPU/APU cycles. */
  stepInstruction() {
    const cycles = this.cpu.step();
    // The PPU runs at three dots per CPU cycle. Catching it up in one call
    // after the instruction retires is equivalent here, because nothing can
    // observe the PPU mid-instruction.
    this.ppu.tickMany(cycles * 3);
    for (let i = 0; i < cycles; i++) this.apu.tick();
    return cycles;
  }

  /**
   * Run until the PPU enters vblank. Returns the number of CPU cycles used.
   * The cycle cap is a safety net for ROMs that disable rendering entirely.
   */
  runFrame() {
    if (!this.cartridge) return 0;

    this.ppu.frameComplete = false;
    let cycles = 0;
    const limit = 100000;

    while (!this.ppu.frameComplete && cycles < limit) {
      cycles += this.stepInstruction();
    }

    this.frameCount++;
    return cycles;
  }

  setButton(port, index, pressed) {
    this.controllers[port].setButton(index, pressed);
  }

  saveState() {
    if (!this.cartridge) return null;
    return {
      version: 1,
      romHash: this.cartridge.hash,
      frameCount: this.frameCount,
      openBus: this.openBus,
      ram: this.ram.slice(),
      cpu: this.cpu.saveState(),
      ppu: this.ppu.saveState(),
      apu: this.apu.saveState(),
      cartridge: this.cartridge.saveState(),
      controllers: [this.controllers[0].saveState(), this.controllers[1].saveState()],
    };
  }

  loadState(state) {
    if (!this.cartridge || !state) return false;
    if (state.romHash !== this.cartridge.hash) {
      throw new Error('This save state belongs to a different ROM.');
    }

    this.loading = true;
    try {
      this.ram.set(state.ram);
      this.openBus = state.openBus;
      this.frameCount = state.frameCount;
      this.cpu.loadState(state.cpu);
      this.ppu.loadState(state.ppu);
      this.apu.loadState(state.apu);
      this.cartridge.loadState(state.cartridge);
      this.controllers[0].loadState(state.controllers[0]);
      this.controllers[1].loadState(state.controllers[1]);
    } finally {
      this.loading = false;
    }
    return true;
  }
}

export { SCREEN_WIDTH, SCREEN_HEIGHT };
