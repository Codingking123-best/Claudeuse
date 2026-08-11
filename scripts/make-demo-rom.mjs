// Builds demo/test-pattern.gba — an original homebrew ROM used as the
// emulator's built-in demo and as the fixture for the tests.
//
// It exercises the parts that are easiest to get subtly wrong: DMA into VRAM,
// a mode 3 bitmap, hardware sprites with their own palette, the VBlank
// interrupt, and BIOS calls (VBlankIntrWait and Div).
//
//   node scripts/make-demo-rom.mjs

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  R, COND, dpImm, dpReg, mov, ldr, str, halfword, branch, bx, swi, encodeImmediate,
} from '../tests/arm-helpers.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ROM_BASE = 0x08000000;
const ENTRY = 0xc0;

const SCREEN_W = 240;
const SCREEN_H = 160;

// ---------------------------------------------------------------- assembler

/** A two-pass assembler with labels and 32-bit constant synthesis. */
class Asm {
  constructor(origin) {
    this.origin = origin;
    this.words = [];
    this.labels = new Map();
    this.fixups = [];
  }

  get address() { return this.origin + this.words.length * 4; }

  emit(word) { this.words.push(word >>> 0); return this; }

  label(name) { this.labels.set(name, this.address); return this; }

  /** Branch to a label, resolved on the second pass. */
  branchTo(name, options = {}) {
    this.fixups.push({ index: this.words.length, name, options });
    this.words.push(0);
    return this;
  }

  /**
   * Load an arbitrary 32-bit constant. Any value is the OR of at most four
   * rotated bytes, so MOV plus three ORRs always suffices — no literal pool
   * needed. The width is fixed at four instructions even when some bytes are
   * zero, so that code size cannot change between assembly passes as label
   * values are filled in.
   */
  loadConstant(register, value) {
    value >>>= 0;
    this.emit(mov(register, (value & 0x000000ff) >>> 0));
    this.emit(dpImm('orr', register, register, (value & 0x0000ff00) >>> 0));
    this.emit(dpImm('orr', register, register, (value & 0x00ff0000) >>> 0));
    this.emit(dpImm('orr', register, register, (value & 0xff000000) >>> 0));
    return this;
  }

  assemble(labels) {
    for (const fixup of this.fixups) {
      const target = labels.get(fixup.name);
      if (target === undefined) throw new Error(`undefined label: ${fixup.name}`);
      const here = this.origin + fixup.index * 4;
      this.words[fixup.index] = branch(target - here, fixup.options);
    }
    return this.words;
  }
}

// ------------------------------------------------------------------ artwork

const FONT = {
  ' ': ['........', '........', '........', '........', '........', '........', '........', '........'],
  'A': ['..####..', '.##..##.', '##....##', '##....##', '########', '##....##', '##....##', '........'],
  'B': ['######..', '##...##.', '##...##.', '######..', '##....##', '##....##', '#######.', '........'],
  'D': ['#####...', '##..##..', '##...##.', '##...##.', '##...##.', '##..##..', '#####...', '........'],
  'E': ['#######.', '##......', '##......', '#####...', '##......', '##......', '#######.', '........'],
  'G': ['..#####.', '.##...##', '##......', '##..####', '##....##', '.##..##.', '..####..', '........'],
  'H': ['##....##', '##....##', '##....##', '########', '##....##', '##....##', '##....##', '........'],
  'I': ['.######.', '...##...', '...##...', '...##...', '...##...', '...##...', '.######.', '........'],
  'L': ['##......', '##......', '##......', '##......', '##......', '##......', '#######.', '........'],
  'M': ['##....##', '###..###', '########', '##.##.##', '##....##', '##....##', '##....##', '........'],
  'N': ['##....##', '###...##', '####..##', '##.##.##', '##..####', '##...###', '##....##', '........'],
  'O': ['..####..', '.##..##.', '##....##', '##....##', '##....##', '.##..##.', '..####..', '........'],
  'P': ['######..', '##...##.', '##...##.', '######..', '##......', '##......', '##......', '........'],
  'R': ['######..', '##...##.', '##...##.', '######..', '##.##...', '##..##..', '##...##.', '........'],
  'S': ['..#####.', '.##...##', '.##.....', '..####..', '.....##.', '##...##.', '.#####..', '........'],
  'T': ['########', '...##...', '...##...', '...##...', '...##...', '...##...', '...##...', '........'],
  'U': ['##....##', '##....##', '##....##', '##....##', '##....##', '##....##', '.######.', '........'],
  'V': ['##....##', '##....##', '##....##', '##....##', '.##..##.', '..####..', '...##...', '........'],
  'W': ['##....##', '##....##', '##....##', '##.##.##', '########', '###..###', '##....##', '........'],
  'X': ['##....##', '.##..##.', '..####..', '...##...', '..####..', '.##..##.', '##....##', '........'],
  '-': ['........', '........', '........', '.######.', '........', '........', '........', '........'],
  '.': ['........', '........', '........', '........', '........', '........', '...##...', '........'],
};

const rgb = (r, g, b) => ((b & 31) << 10) | ((g & 31) << 5) | (r & 31);

/** Draw the mode 3 bitmap: 240x160 15-bit colours. */
function buildBitmap() {
  const pixels = new Uint16Array(SCREEN_W * SCREEN_H);
  const put = (x, y, colour) => {
    if (x < 0 || x >= SCREEN_W || y < 0 || y >= SCREEN_H) return;
    pixels[y * SCREEN_W + x] = colour;
  };

  // A vertical gradient background.
  for (let y = 0; y < SCREEN_H; y++) {
    const shade = Math.round((y / SCREEN_H) * 10);
    for (let x = 0; x < SCREEN_W; x++) put(x, y, rgb(shade >> 1, shade >> 1, shade));
  }

  const text = (x, y, string, colour, scale = 1) => {
    for (let i = 0; i < string.length; i++) {
      const glyph = FONT[string[i]] || FONT[' '];
      for (let row = 0; row < 8; row++) {
        for (let column = 0; column < 8; column++) {
          if (glyph[row][column] !== '#') continue;
          for (let sy = 0; sy < scale; sy++) {
            for (let sx = 0; sx < scale; sx++) {
              put(x + i * 8 * scale + column * scale + sx, y + row * scale + sy, colour);
            }
          }
        }
      }
    }
  };

  text(48, 12, 'GBA', rgb(31, 31, 31), 3);
  text(24, 44, 'TEST PATTERN', rgb(20, 26, 31), 1);

  // Colour bars.
  const bars = [
    rgb(31, 31, 31), rgb(31, 31, 0), rgb(0, 31, 31), rgb(0, 31, 0),
    rgb(31, 0, 31), rgb(31, 0, 0), rgb(0, 0, 31), rgb(8, 8, 8),
  ];
  for (let i = 0; i < bars.length; i++) {
    for (let y = 60; y < 88; y++) {
      for (let x = i * 30; x < (i + 1) * 30; x++) put(x, y, bars[i]);
    }
  }

  // A red-to-green ramp, to show the full 15-bit colour range.
  for (let y = 92; y < 108; y++) {
    for (let x = 0; x < SCREEN_W; x++) {
      const t = x / (SCREEN_W - 1);
      put(x, y, rgb(Math.round(31 * (1 - t)), Math.round(31 * t), 4));
    }
  }

  // Concentric circles, for a shape with hard curves.
  const cx = 120;
  const cy = 132;
  for (let y = 112; y < SCREEN_H; y++) {
    for (let x = 0; x < SCREEN_W; x++) {
      const distance = Math.hypot(x - cx, y - cy);
      const ring = Math.floor(distance / 6) % 3;
      put(x, y, [rgb(6, 6, 10), rgb(12, 12, 20), rgb(3, 3, 6)][ring]);
    }
  }

  text(12, 148, 'HOMEBREW DEMO', rgb(28, 28, 31), 1);

  return pixels;
}

/** Four 16x16 sprite shapes, 4bpp, as GBA tile data. */
function buildSpriteTiles() {
  // A 16x16 sprite is four 8x8 tiles in 1D mapping order.
  const shapes = [
    (x, y) => (Math.hypot(x - 7.5, y - 7.5) < 7 ? (Math.hypot(x - 7.5, y - 7.5) < 4 ? 2 : 1) : 0),
    (x, y) => {
      const d = Math.hypot(x - 7.5, y - 7.5);
      return d < 7.5 && d > 4.5 ? 3 : 0;
    },
    (x, y) => (Math.abs(x - 7.5) + Math.abs(y - 7.5) < 7 ? 2 : 0),
    (x, y) => {
      const dx = Math.abs(x - 7.5);
      const dy = Math.abs(y - 7.5);
      return (dx < 1.5 || dy < 1.5 || Math.abs(dx - dy) < 1.5) && dx + dy < 10 ? 1 : 0;
    },
  ];

  const data = new Uint8Array(shapes.length * 4 * 32);
  let offset = 0;

  for (const shape of shapes) {
    for (let tile = 0; tile < 4; tile++) {
      const tileX = (tile & 1) * 8;
      const tileY = (tile >> 1) * 8;
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x += 2) {
          const low = shape(tileX + x, tileY + y) & 0x0f;
          const high = shape(tileX + x + 1, tileY + y) & 0x0f;
          data[offset++] = low | (high << 4);
        }
      }
    }
  }

  return data;
}

const SPRITE_PALETTE = new Uint16Array(16);
SPRITE_PALETTE[0] = 0;
SPRITE_PALETTE[1] = rgb(31, 24, 4);
SPRITE_PALETTE[2] = rgb(31, 8, 8);
SPRITE_PALETTE[3] = rgb(8, 31, 12);

// A sine table for the sprite bounce, 64 entries with amplitude 40.
const SINE = new Uint8Array(64);
for (let i = 0; i < 64; i++) {
  SINE[i] = Math.round(52 + 40 * Math.sin((i / 64) * Math.PI * 2));
}

// ------------------------------------------------------------------ program

const SPRITE_COUNT = 8;

function buildProgram(labels) {
  const a = new Asm(ROM_BASE + ENTRY);
  const at = (name) => labels.get(name) || 0;

  // ---- Set up the interrupt handler pointer the BIOS jumps through ----
  a.loadConstant(R.r0, at('irqHandler'));
  a.loadConstant(R.r1, 0x03007ffc);
  a.emit(str(R.r0, R.r1, 0));

  // ---- Copy the bitmap into VRAM with DMA3 ----
  a.loadConstant(R.r0, at('bitmap'));
  a.loadConstant(R.r1, 0x06000000);
  a.loadConstant(R.r2, 0x04000000);
  a.emit(str(R.r0, R.r2, 0xd4));                     // DMA3SAD
  a.emit(str(R.r1, R.r2, 0xd8));                     // DMA3DAD
  // The count and the control share one word, so they must be written
  // together: storing the control alone would zero the count, and a count of
  // zero means the maximum transfer rather than nothing.
  a.loadConstant(R.r3, 0x84000000 | ((SCREEN_W * SCREEN_H) / 2));
  a.emit(str(R.r3, R.r2, 0xdc));                     // DMA3CNT_L and CNT_H

  // ---- Sprite tiles into object VRAM, and the sprite palette ----
  a.loadConstant(R.r0, at('spriteTiles'));
  a.loadConstant(R.r1, 0x06014000);                  // tile 512 in bitmap modes
  a.emit(str(R.r0, R.r2, 0xd4));
  a.emit(str(R.r1, R.r2, 0xd8));
  a.loadConstant(R.r3, 0x84000000 | ((SPRITE_COUNT * 4 * 32) / 4));
  a.emit(str(R.r3, R.r2, 0xdc));

  a.loadConstant(R.r0, at('spritePalette'));
  a.loadConstant(R.r1, 0x05000200);                  // object palette
  a.emit(str(R.r0, R.r2, 0xd4));
  a.emit(str(R.r1, R.r2, 0xd8));
  a.loadConstant(R.r3, 0x84000000 | 8);
  a.emit(str(R.r3, R.r2, 0xdc));

  // ---- Build the OAM entries ----
  // r4 walks OAM, r5 counts sprites.
  a.loadConstant(R.r4, 0x07000000);
  a.emit(mov(R.r5, 0));
  a.label('oamLoop');
  //   attr0: y = 100, 16x16 square, 4bpp
  a.loadConstant(R.r0, 100 | (0 << 14));
  a.emit(halfword(false, 'h', R.r0, R.r4, 0));
  //   attr1: x = 16 + index * 26, size 1 (16x16)
  a.emit(dpReg('add', R.r1, R.r5, R.r5, { shift: 'lsl', amount: 1 }));   // index*3
  a.emit(dpReg('add', R.r1, R.r1, R.r1, { shift: 'lsl', amount: 3 }));   // *9 ~= 27
  a.emit(dpImm('add', R.r1, R.r1, 16));
  a.loadConstant(R.r2, 0x4000);                                          // size 1
  a.emit(dpReg('orr', R.r1, R.r1, R.r2));
  a.emit(halfword(false, 'h', R.r1, R.r4, 2));
  //   attr2: tile 512 + (index % 4) * 4, priority 0, palette 0
  a.emit(dpImm('and', R.r2, R.r5, 3));
  a.emit(dpReg('mov', R.r2, 0, R.r2, { shift: 'lsl', amount: 2 }));
  a.emit(dpImm('add', R.r2, R.r2, 512));
  a.emit(halfword(false, 'h', R.r2, R.r4, 4));

  a.emit(dpImm('add', R.r4, R.r4, 8));
  a.emit(dpImm('add', R.r5, R.r5, 1));
  a.emit(dpImm('cmp', 0, R.r5, SPRITE_COUNT, { s: true }));
  a.branchTo('oamLoop', { cond: COND.ne });

  // Park every unused sprite off the bottom of the screen.
  a.emit(mov(R.r0, 160));
  a.label('hideLoop');
  a.emit(halfword(false, 'h', R.r0, R.r4, 0));
  a.emit(dpImm('add', R.r4, R.r4, 8));
  a.loadConstant(R.r1, 0x07000400);
  a.emit(dpReg('cmp', 0, R.r4, R.r1, { s: true }));
  a.branchTo('hideLoop', { cond: COND.cc });

  // ---- Enable the display and the VBlank interrupt ----
  a.loadConstant(R.r2, 0x04000000);

  // Modes 3-5 are affine layers, so BG2 needs an identity transform before
  // the bitmap appears at all. Leaving the matrix at zero makes every pixel
  // sample the top-left corner, which is a black screen.
  a.loadConstant(R.r0, 0x0100);
  a.emit(halfword(false, 'h', R.r0, R.r2, 0x20));    // BG2PA = 1.0
  a.emit(halfword(false, 'h', R.r0, R.r2, 0x26));    // BG2PD = 1.0
  a.emit(mov(R.r0, 0));
  a.emit(halfword(false, 'h', R.r0, R.r2, 0x22));    // BG2PB = 0
  a.emit(halfword(false, 'h', R.r0, R.r2, 0x24));    // BG2PC = 0
  a.emit(str(R.r0, R.r2, 0x28));                     // BG2X = 0
  a.emit(str(R.r0, R.r2, 0x2c));                     // BG2Y = 0
  a.loadConstant(R.r0, 0x0008);                      // DISPSTAT: VBlank IRQ
  a.emit(halfword(false, 'h', R.r0, R.r2, 4));
  a.loadConstant(R.r0, 0x0001);
  a.loadConstant(R.r1, 0x04000200);
  a.emit(halfword(false, 'h', R.r0, R.r1, 0));       // IE = VBlank
  a.emit(halfword(false, 'h', R.r0, R.r1, 8));       // IME = 1

  // DISPCNT: mode 3, BG2 on, objects on, 1D object mapping.
  a.loadConstant(R.r0, 0x0003 | 0x0040 | 0x0400 | 0x1000);
  a.emit(halfword(false, 'h', R.r0, R.r2, 0));

  // ---- Main loop: wait for VBlank, then move the sprites ----
  a.label('mainLoop');
  a.emit(swi(0x05));                                 // VBlankIntrWait

  // frame = [frameCounter] + 1
  a.loadConstant(R.r6, 0x03000000);
  a.emit(ldr(R.r0, R.r6, 0));
  a.emit(dpImm('add', R.r0, R.r0, 1));
  a.emit(str(R.r0, R.r6, 0));

  a.loadConstant(R.r4, 0x07000000);
  a.emit(mov(R.r5, 0));
  a.label('moveLoop');
  //   phase = (frame + index * 8) & 63
  a.emit(ldr(R.r0, R.r6, 0));
  a.emit(dpReg('add', R.r0, R.r0, R.r5, { shift: 'lsl', amount: 3 }));
  a.emit(dpImm('and', R.r0, R.r0, 63));
  a.loadConstant(R.r1, at('sineTable'));
  a.emit(ldr(R.r2, R.r1, 0, { byte: true }));        // placeholder, patched below
  // Load sine[phase] with a register offset.
  a.words[a.words.length - 1] =
    ((COND.al << 28) | (1 << 26) | (1 << 25) | (1 << 24) | (1 << 23) |
      (1 << 22) | (1 << 20) | (R.r1 << 16) | (R.r2 << 12) | R.r0) >>> 0;

  a.emit(halfword(false, 'h', R.r2, R.r4, 0));       // attr0 y

  a.emit(dpImm('add', R.r4, R.r4, 8));
  a.emit(dpImm('add', R.r5, R.r5, 1));
  a.emit(dpImm('cmp', 0, R.r5, SPRITE_COUNT, { s: true }));
  a.branchTo('moveLoop', { cond: COND.ne });

  a.branchTo('mainLoop');

  // ---- VBlank interrupt handler ----
  // The BIOS entry sequence has already saved r0-r3 and r12, and passes the
  // I/O base in r0.
  a.label('irqHandler');
  a.loadConstant(R.r1, 0x04000200);
  a.emit(halfword(true, 'h', R.r2, R.r1, 2));        // read IF
  a.emit(halfword(false, 'h', R.r2, R.r1, 2));       // acknowledge it
  a.emit(bx(R.lr));

  return a;
}

// -------------------------------------------------------------------- build

function assemble() {
  // Two passes: the first discovers label addresses, the second emits them.
  const first = buildProgram(new Map());
  const codeWords = first.words.length;

  // Data follows the code, word aligned.
  const dataStart = ROM_BASE + ENTRY + codeWords * 4;
  const bitmap = buildBitmap();
  const spriteTiles = buildSpriteTiles();

  const labels = new Map(first.labels);
  let offset = dataStart;
  const place = (name, byteLength) => {
    labels.set(name, offset);
    offset += (byteLength + 3) & ~3;
  };
  place('bitmap', bitmap.byteLength);
  place('spriteTiles', spriteTiles.byteLength);
  place('spritePalette', SPRITE_PALETTE.byteLength);
  place('sineTable', SINE.byteLength);

  const second = buildProgram(labels);
  if (second.words.length !== codeWords) {
    throw new Error('code size changed between passes');
  }
  // Merge in the label addresses discovered on the second pass.
  for (const [name, address] of second.labels) {
    if (!labels.has(name)) labels.set(name, address);
  }

  const words = second.assemble(labels);
  return { words, labels, bitmap, spriteTiles, dataStart };
}

const { words, labels, bitmap, spriteTiles, dataStart } = assemble();

const romSize = ((dataStart - ROM_BASE) +
  bitmap.byteLength + spriteTiles.byteLength +
  SPRITE_PALETTE.byteLength + SINE.byteLength + 0x200) & ~0x1ff;

const rom = new Uint8Array(romSize);
const view = new DataView(rom.buffer);

// Header. The first word branches over it to the entry point; real hardware
// also checks a logo we have no right to reproduce, and our direct boot does
// not look at it.
view.setUint32(0x00, branch(ENTRY, {}), true);

const ascii = (text, offset, length) => {
  for (let i = 0; i < length; i++) {
    rom[offset + i] = i < text.length ? text.charCodeAt(i) : 0;
  }
};
ascii('GBA DEMO', 0xa0, 12);
ascii('CDEM', 0xac, 4);
ascii('00', 0xb0, 2);
rom[0xb2] = 0x96;

// Program and data.
words.forEach((word, i) => view.setUint32(ENTRY + i * 4, word, true));

let offset = dataStart - ROM_BASE;
const writeBytes = (bytes) => {
  rom.set(bytes, offset);
  offset += (bytes.byteLength + 3) & ~3;
};
writeBytes(new Uint8Array(bitmap.buffer, bitmap.byteOffset, bitmap.byteLength));
writeBytes(spriteTiles);
writeBytes(new Uint8Array(SPRITE_PALETTE.buffer));
writeBytes(SINE);

// A save-type signature, so the save-detection path has something to find.
ascii('SRAM_V113', offset, 10);

mkdirSync(join(ROOT, 'demo'), { recursive: true });
writeFileSync(join(ROOT, 'demo', 'test-pattern.gba'), rom);
console.log(`wrote demo/test-pattern.gba (${rom.length} bytes, ${words.length} instructions)`);
console.log(`  bitmap at 0x${labels.get('bitmap').toString(16)}`);
console.log(`  sprites at 0x${labels.get('spriteTiles').toString(16)}`);
