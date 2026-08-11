// The Game Boy Advance system: wires the parts together and runs frames.

import { ARMCore, MODE_SYS, MODE_SVC, MODE_IRQ } from './arm.js';
import { Memory } from './memory.js';
import { IO } from './io.js';
import { PPU, SCREEN_WIDTH, SCREEN_HEIGHT } from './ppu.js';
import { APU } from './apu.js';
import { DMAController } from './dma.js';
import { TimerController } from './timers.js';
import { BIOS } from './bios.js';

export const CPU_HZ = 16777216;
export const CYCLES_PER_FRAME = 280896;   // 228 lines * 1232 cycles
export const FRAME_RATE = CPU_HZ / CYCLES_PER_FRAME;   // ~59.7275 Hz

// Button bit positions in KEYINPUT. The register is active-low.
export const KEY_A = 0;
export const KEY_B = 1;
export const KEY_SELECT = 2;
export const KEY_START = 3;
export const KEY_RIGHT = 4;
export const KEY_LEFT = 5;
export const KEY_UP = 6;
export const KEY_DOWN = 7;
export const KEY_R = 8;
export const KEY_L = 9;

export const KEY_NAMES = [
  'a', 'b', 'select', 'start', 'right', 'left', 'up', 'down', 'r', 'l',
];

export class RomError extends Error {}

export class GBA {
  constructor(options = {}) {
    this.memory = new Memory(this);
    this.io = new IO(this);
    this.ppu = new PPU(this);
    this.apu = new APU(this, options.sampleRate || 44100);
    this.dma = new DMAController(this);
    this.timers = new TimerController(this);
    this.bios = new BIOS(this);

    this.cpu = new ARMCore(this.memory, { v5: false, name: 'ARM7TDMI' });
    this.cpu.swiHandler = (cpu, number) => this.bios.handle(cpu, number);

    this.rom = null;
    this.header = null;
    this.frameCount = 0;

    // Set while a BIOS interrupt-wait call is outstanding.
    this.intrWaitMask = 0;
  }

  get loaded() { return this.rom !== null; }
  get framebuffer() { return this.ppu.framebuffer; }

  loadROM(data) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (bytes.length < 0xc0) {
      throw new RomError('File is too small to be a GBA ROM.');
    }
    // Every commercial cartridge starts with a branch over the header.
    if ((bytes[3] & 0xfe) !== 0xea) {
      throw new RomError('Not a GBA ROM: the entry point is not a branch instruction.');
    }

    this.rom = bytes;
    const saveType = this.memory.loadROM(bytes);

    const decoder = new TextDecoder('latin1');
    this.header = {
      title: decoder.decode(bytes.subarray(0xa0, 0xac)).replace(/\0+$/, '').trim(),
      code: decoder.decode(bytes.subarray(0xac, 0xb0)),
      maker: decoder.decode(bytes.subarray(0xb0, 0xb2)),
      version: bytes[0xbc],
      saveType,
      size: bytes.length,
      hash: hashBytes(bytes),
    };

    this.reset();
    return this.header;
  }

  unload() {
    this.rom = null;
    this.header = null;
    this.ppu.framebuffer.fill(0xff000000);
  }

  reset() {
    this.memory.reset();
    this.io.reset();
    this.ppu.reset();
    this.apu.reset();
    this.dma.reset();
    this.timers.reset();
    this.frameCount = 0;
    this.intrWaitMask = 0;

    // Direct boot: skip the BIOS intro and enter the cartridge with the stack
    // pointers the BIOS would have set up.
    this.cpu.reset(0x08000000, MODE_SYS);
    this.cpu.banked[3][5] = 0x03007fe0;   // SVC stack
    this.cpu.banked[2][5] = 0x03007fa0;   // IRQ stack
    this.cpu.regs[13] = 0x03007f00;       // user/system stack
    this.cpu.irqDisable = false;
    this.cpu.fiqDisable = false;
  }

  // ---- Execution ----

  /**
   * Advance the machine by one step: a pending DMA, a halted interval, or a
   * single instruction. Returns the cycles consumed.
   */
  step() {
    let cycles;

    if (this.dma.hasPending) {
      cycles = this.dma.step();
    } else if (this.cpu.halted) {
      // Nothing to execute, so jump forward in chunks rather than crawling a
      // cycle at a time through what can be an entire frame of idling.
      cycles = 16;
    } else {
      cycles = this.cpu.step();
    }

    this.ppu.step(cycles);
    this.timers.tick(cycles);
    this.apu.step(cycles);

    if (this.io.interruptPending) this.cpu.interrupt();

    return cycles;
  }

  /** Run until the display enters vertical blank. */
  runFrame() {
    if (!this.loaded) return 0;

    this.ppu.frameComplete = false;
    let cycles = 0;
    // A generous ceiling so a wedged ROM cannot hang the browser tab.
    const limit = CYCLES_PER_FRAME * 4;

    while (!this.ppu.frameComplete && cycles < limit) {
      cycles += this.step();
    }

    this.frameCount++;
    return cycles;
  }

  // ---- Input ----

  /** `mask` has a bit set per pressed button, using the KEY_* positions. */
  setKeys(mask) {
    // KEYINPUT is active-low.
    this.io.setKeyInput((~mask) & 0x03ff);
  }

  // ---- Save data ----

  get saveData() { return this.memory.save.serialize(); }
  get saveDirty() { return this.memory.save.dirty; }

  loadSaveData(bytes) {
    this.memory.save.load(bytes);
  }

  markSaveClean() { this.memory.save.dirty = false; }

  // ---- Save states ----

  saveState() {
    if (!this.loaded) return null;
    return {
      version: 1,
      romHash: this.header.hash,
      frameCount: this.frameCount,
      intrWaitMask: this.intrWaitMask,
      cpu: this.cpu.saveState(),
      memory: this.memory.saveState(),
      io: this.io.saveState(),
      ppu: this.ppu.saveState(),
      apu: this.apu.saveState(),
      dma: this.dma.saveState(),
      timers: this.timers.saveState(),
    };
  }

  loadState(state) {
    if (!this.loaded || !state) return false;
    if (state.romHash !== this.header.hash) {
      throw new Error('This save state belongs to a different ROM.');
    }

    this.cpu.loadState(state.cpu);
    this.memory.loadState(state.memory);
    this.io.loadState(state.io);
    this.ppu.loadState(state.ppu);
    this.apu.loadState(state.apu);
    this.dma.loadState(state.dma);
    this.timers.loadState(state.timers);
    this.frameCount = state.frameCount;
    this.intrWaitMask = state.intrWaitMask || 0;
    return true;
  }
}

/** FNV-1a over the ROM, used to key saves and save states. */
function hashBytes(data) {
  let h = 0x811c9dc5;
  // Sampling keeps this quick on a 32MB cartridge while still being specific.
  const stride = Math.max(1, Math.floor(data.length / 65536));
  for (let i = 0; i < data.length; i += stride) {
    h ^= data[i];
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0') + '-' + data.length.toString(16);
}

export { SCREEN_WIDTH, SCREEN_HEIGHT, MODE_SYS, MODE_SVC, MODE_IRQ };
