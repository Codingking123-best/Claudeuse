import test from 'node:test';
import assert from 'node:assert/strict';

import { NES } from '../src/nes.js';
import { SCREEN_WIDTH, MIRROR_HORIZONTAL, MIRROR_VERTICAL } from '../src/ppu.js';
import { Assembler, buildRom } from './helpers.mjs';

const ORIGIN = 0xc000;

function bootNES(build, options = {}) {
  const a = new Assembler(ORIGIN);
  build(a);
  const nes = new NES();
  nes.loadROM(buildRom({ code: a.assemble(), origin: ORIGIN, ...options }));
  return nes;
}

/** A ROM that does nothing, for exercising the PPU registers directly. */
function idleNES(options = {}) {
  return bootNES((a) => {
    a.label('forever');
    a.op('JMP', 'ABS', 'forever');
  }, options);
}

/** Emit the common "wait for two vblanks" warm-up sequence. */
function waitForWarmup(a) {
  a.op('SEI');
  a.op('CLD');
  a.op('LDA', 'IMM', 0x00);
  a.op('STA', 'ABS', 0x2000);
  a.op('STA', 'ABS', 0x2001);
  a.label('vb1');
  a.op('LDA', 'ABS', 0x2002);
  a.op('BPL', 'REL', 'vb1');
  a.label('vb2');
  a.op('LDA', 'ABS', 0x2002);
  a.op('BPL', 'REL', 'vb2');
}

/** Point PPUADDR at `addr` (high byte first). */
function setPpuAddr(a, addr) {
  a.op('LDA', 'IMM', (addr >> 8) & 0xff);
  a.op('STA', 'ABS', 0x2006);
  a.op('LDA', 'IMM', addr & 0xff);
  a.op('STA', 'ABS', 0x2006);
}

/** Write `count` copies of `value` through PPUDATA. */
function fillPpu(a, count, value, labelPrefix) {
  a.op('LDX', 'IMM', count & 0xff);
  a.op('LDA', 'IMM', value);
  a.label(labelPrefix);
  a.op('STA', 'ABS', 0x2007);
  a.op('DEX');
  a.op('BNE', 'REL', labelPrefix);
}

// ---------------------------------------------------------------- registers

test('PPUADDR/PPUDATA write and read back through the buffer', () => {
  const nes = idleNES();
  const ppu = nes.ppu;

  // $2000 is nametable RAM, so writes stick.
  nes.cpuWrite(0x2006, 0x20);
  nes.cpuWrite(0x2006, 0x10);
  nes.cpuWrite(0x2007, 0x42);
  nes.cpuWrite(0x2007, 0x43);

  nes.cpuWrite(0x2006, 0x20);
  nes.cpuWrite(0x2006, 0x10);

  // The first read returns the stale buffer, the second returns $2010.
  assert.equal(nes.cpuRead(0x2007), 0x00);
  assert.equal(nes.cpuRead(0x2007), 0x42);
  assert.equal(nes.cpuRead(0x2007), 0x43);
  assert.equal(ppu.v & 0x3fff, 0x2013);
});

test('PPUCTRL bit 2 switches the VRAM address increment to 32', () => {
  const nes = idleNES();

  nes.cpuWrite(0x2000, 0x04);
  nes.cpuWrite(0x2006, 0x20);
  nes.cpuWrite(0x2006, 0x00);
  nes.cpuWrite(0x2007, 0xaa);
  nes.cpuWrite(0x2007, 0xbb);

  assert.equal(nes.ppu.vram[0x0000], 0xaa);
  assert.equal(nes.ppu.vram[0x0020], 0xbb);
});

test('palette mirrors fold $3F10/$14/$18/$1C onto the backdrop entries', () => {
  const nes = idleNES();
  const ppu = nes.ppu;

  ppu.ppuWrite(0x3f10, 0x21);
  assert.equal(ppu.paletteRam[0x00], 0x21);
  assert.equal(ppu.ppuRead(0x3f00), 0x21);

  ppu.ppuWrite(0x3f04, 0x11);
  assert.equal(ppu.paletteRam[0x04], 0x11);   // $3F04 is a real entry
  assert.equal(ppu.ppuRead(0x3f14), 0x11);
});

test('nametable mirroring follows the cartridge header', () => {
  {
    const nes = idleNES({ mirroring: 0 });   // horizontal arrangement
    assert.equal(nes.cartridge.mirroring, MIRROR_HORIZONTAL);
    nes.ppu.ppuWrite(0x2000, 0x11);
    assert.equal(nes.ppu.ppuRead(0x2400), 0x11);   // $2000 and $2400 alias
    assert.equal(nes.ppu.ppuRead(0x2800), 0x00);
  }
  {
    const nes = idleNES({ mirroring: 1 });   // vertical arrangement
    assert.equal(nes.cartridge.mirroring, MIRROR_VERTICAL);
    nes.ppu.ppuWrite(0x2000, 0x22);
    assert.equal(nes.ppu.ppuRead(0x2800), 0x22);   // $2000 and $2800 alias
    assert.equal(nes.ppu.ppuRead(0x2400), 0x00);
  }
});

test('reading PPUSTATUS clears vblank and resets the address latch', () => {
  const nes = idleNES();
  const ppu = nes.ppu;

  ppu.status |= 0x80;
  ppu.writeToggle = 1;

  const value = nes.cpuRead(0x2002);
  assert.ok(value & 0x80);
  assert.equal(ppu.status & 0x80, 0);
  assert.equal(ppu.writeToggle, 0);
});

test('PPUSCROLL and PPUADDR share the loopy temporary register', () => {
  const nes = idleNES();
  const ppu = nes.ppu;

  nes.cpuRead(0x2002);           // reset the latch
  nes.cpuWrite(0x2005, 0x7d);    // X = 0111 1101 -> coarse 15, fine 5
  nes.cpuWrite(0x2005, 0x5e);    // Y = 0101 1110 -> coarse 11, fine 6

  assert.equal(ppu.fineX, 5);
  assert.equal(ppu.t & 0x001f, 15);
  assert.equal((ppu.t >> 5) & 0x001f, 11);
  assert.equal((ppu.t >> 12) & 0x07, 6);
});

// ------------------------------------------------------------------ timing

test('vblank is raised at scanline 241 and an NMI is delivered', () => {
  const nes = bootNES((a) => {
    // Enable NMI, then count interrupts in $0010.
    a.op('SEI');
    a.op('LDA', 'IMM', 0x80);
    a.op('STA', 'ABS', 0x2000);
    a.label('forever');
    a.op('JMP', 'ABS', 'forever');

    a.label('nmi');
    a.op('INC', 'ZP0', 0x10);
    a.op('BIT', 'ABS', 0x2002);   // acknowledge
    a.op('RTI');
  });

  // Point the NMI vector at the handler. The handler sits right after the
  // spin loop: SEI(1) + LDA#(2) + STA abs(3) + JMP abs(3) = 9 bytes.
  const nmiVector = ORIGIN + 9;
  nes.cartridge.prgRom[nes.cartridge.prgRom.length - 6] = nmiVector & 0xff;
  nes.cartridge.prgRom[nes.cartridge.prgRom.length - 5] = (nmiVector >> 8) & 0xff;
  nes.reset();

  for (let i = 0; i < 5; i++) nes.runFrame();

  const count = nes.ram[0x10];
  assert.ok(count >= 4 && count <= 6, `expected ~5 NMIs, got ${count}`);
});

test('a frame is about 29780 CPU cycles long', () => {
  const nes = idleNES();
  for (let i = 0; i < 3; i++) nes.runFrame();
  const cycles = nes.runFrame();
  assert.ok(Math.abs(cycles - 29780) < 60, `frame took ${cycles} cycles`);
});

// --------------------------------------------------------------- rendering

/**
 * Boots a ROM that fills the top row of the nametable with a solid tile and
 * turns on background rendering.
 */
function renderTestNES({ scrollX = 0, showLeft = true, columns = 32 } = {}) {
  return bootNES((a) => {
    waitForWarmup(a);

    // Palette: backdrop $0F, then $01 $02 $03.
    setPpuAddr(a, 0x3f00);
    a.op('LDA', 'IMM', 0x0f); a.op('STA', 'ABS', 0x2007);
    a.op('LDA', 'IMM', 0x01); a.op('STA', 'ABS', 0x2007);
    a.op('LDA', 'IMM', 0x02); a.op('STA', 'ABS', 0x2007);
    a.op('LDA', 'IMM', 0x03); a.op('STA', 'ABS', 0x2007);

    // Tile 1 in CHR RAM: low plane all ones, high plane zero -> colour 1.
    setPpuAddr(a, 0x0010);
    fillPpu(a, 8, 0xff, 'tileLo');
    fillPpu(a, 8, 0x00, 'tileHi');

    // Top row of nametable 0 = tile 1.
    setPpuAddr(a, 0x2000);
    fillPpu(a, columns, 0x01, 'nameRow');

    // Scroll.
    a.op('LDA', 'ABS', 0x2002);          // reset the latch
    a.op('LDA', 'IMM', scrollX);
    a.op('STA', 'ABS', 0x2005);
    a.op('LDA', 'IMM', 0x00);
    a.op('STA', 'ABS', 0x2005);

    // Show background (bit 3), optionally including the leftmost 8 pixels.
    a.op('LDA', 'IMM', showLeft ? 0x0a : 0x08);
    a.op('STA', 'ABS', 0x2001);

    a.label('forever');
    a.op('JMP', 'ABS', 'forever');
  });
}

test('renders a background tile row from CHR RAM', () => {
  const nes = renderTestNES();
  for (let i = 0; i < 8; i++) nes.runFrame();

  const fb = nes.frameBuffer;
  // Rows 0-7 come from tile 1 (colour 1 -> palette entry $01).
  assert.equal(fb[0], 0x01);
  assert.equal(fb[7 * SCREEN_WIDTH + 200], 0x01);
  // Row 8 onward is tile 0, which is blank, so the backdrop shows through.
  assert.equal(fb[8 * SCREEN_WIDTH], 0x0f);
  assert.equal(fb[100 * SCREEN_WIDTH + 100], 0x0f);
});

test('the leftmost 8 pixels can be masked off independently', () => {
  const nes = renderTestNES({ showLeft: false });
  for (let i = 0; i < 8; i++) nes.runFrame();

  const fb = nes.frameBuffer;
  assert.equal(fb[0], 0x0f);    // clipped
  assert.equal(fb[7], 0x0f);
  assert.equal(fb[8], 0x01);    // first visible column
});

test('fine X scrolling shifts the image left', () => {
  // A single opaque tile at the top-left corner: with no scroll it occupies
  // columns 0-7, and scrolling by 5 should leave only its last three pixels.
  {
    const nes = renderTestNES({ columns: 1 });
    for (let i = 0; i < 8; i++) nes.runFrame();
    const fb = nes.frameBuffer;
    assert.equal(fb[0], 0x01);
    assert.equal(fb[7], 0x01);
    assert.equal(fb[8], 0x0f);
  }
  {
    const nes = renderTestNES({ columns: 1, scrollX: 5 });
    for (let i = 0; i < 8; i++) nes.runFrame();
    const fb = nes.frameBuffer;
    assert.equal(fb[0], 0x01);
    assert.equal(fb[2], 0x01);
    assert.equal(fb[3], 0x0f, 'the tile should have shifted left by five pixels');
  }
});

test('sprites render over the background and set the sprite-zero hit flag', () => {
  const nes = renderTestNES();
  for (let i = 0; i < 4; i++) nes.runFrame();

  // Give the sprite its own opaque pattern: tile 2, colour 3.
  const ppu = nes.ppu;
  for (let row = 0; row < 8; row++) {
    ppu.ppuWrite(0x0020 + row, 0xff);       // low plane
    ppu.ppuWrite(0x0028 + row, 0xff);       // high plane -> colour 3
  }
  // Sprite palette 0: $3F11..$3F13.
  ppu.ppuWrite(0x3f11, 0x16);
  ppu.ppuWrite(0x3f12, 0x17);
  ppu.ppuWrite(0x3f13, 0x18);

  // Sprite 0 at (x=16, y=0) -> drawn on scanlines 1..8.
  ppu.oam[0] = 0;      // Y
  ppu.oam[1] = 2;      // tile
  ppu.oam[2] = 0;      // attributes: palette 0, in front
  ppu.oam[3] = 16;     // X

  // Enable sprites as well as the background.
  nes.cpuWrite(0x2001, 0x1e);
  nes.runFrame();

  const fb = nes.frameBuffer;
  // Sprite colour 3 of sprite palette 0 is $3F13 = $18.
  assert.equal(fb[2 * SCREEN_WIDTH + 16], 0x18);
  assert.equal(fb[2 * SCREEN_WIDTH + 23], 0x18);
  assert.equal(fb[2 * SCREEN_WIDTH + 24], 0x01, 'background resumes past the sprite');

  assert.ok(nes.ppu.status & 0x40, 'sprite zero hit should be set');
});

test('sprites behind the background are hidden by opaque pixels', () => {
  const nes = renderTestNES();
  for (let i = 0; i < 4; i++) nes.runFrame();

  const ppu = nes.ppu;
  for (let row = 0; row < 8; row++) {
    ppu.ppuWrite(0x0020 + row, 0xff);
    ppu.ppuWrite(0x0028 + row, 0xff);
  }
  ppu.ppuWrite(0x3f13, 0x18);

  ppu.oam[0] = 0;
  ppu.oam[1] = 2;
  ppu.oam[2] = 0x20;   // priority bit: behind the background
  ppu.oam[3] = 16;

  nes.cpuWrite(0x2001, 0x1e);
  nes.runFrame();

  const fb = nes.frameBuffer;
  assert.equal(fb[2 * SCREEN_WIDTH + 16], 0x01, 'background wins over a low-priority sprite');
  // Below the tile row the background is transparent, so the sprite shows.
  assert.equal(fb[8 * SCREEN_WIDTH + 16], 0x18);
});

test('more than eight sprites on a line sets the overflow flag', () => {
  const nes = renderTestNES();
  for (let i = 0; i < 4; i++) nes.runFrame();

  const ppu = nes.ppu;
  for (let i = 0; i < 10; i++) {
    ppu.oam[i * 4] = 40;        // same scanline
    ppu.oam[i * 4 + 1] = 2;
    ppu.oam[i * 4 + 2] = 0;
    ppu.oam[i * 4 + 3] = i * 8;
  }

  nes.cpuWrite(0x2001, 0x1e);
  nes.runFrame();

  assert.ok(nes.ppu.status & 0x20, 'sprite overflow should be set');
});

test('OAM DMA copies a CPU page into sprite memory', () => {
  const nes = idleNES();

  for (let i = 0; i < 256; i++) nes.cpuWrite(0x0300 + i, i ^ 0x5a);

  nes.cpuWrite(0x2003, 0x00);
  const before = nes.cpu.stallCycles;
  nes.cpuWrite(0x4014, 0x03);

  assert.ok(nes.cpu.stallCycles - before >= 513, 'DMA should stall the CPU');
  for (let i = 0; i < 256; i++) {
    assert.equal(nes.ppu.oam[i], i ^ 0x5a);
  }
});

test('8x16 sprites take their pattern table from the tile index', () => {
  const nes = renderTestNES();
  for (let i = 0; i < 4; i++) nes.runFrame();

  const ppu = nes.ppu;
  // Tile index 3 is odd, so the sprite is fetched from $1000 using tiles 2/3.
  for (let row = 0; row < 8; row++) {
    ppu.ppuWrite(0x1020 + row, 0xff);   // tile 2 low  (top half)
    ppu.ppuWrite(0x1028 + row, 0xff);   // tile 2 high
    ppu.ppuWrite(0x1030 + row, 0xff);   // tile 3 low  (bottom half)
    ppu.ppuWrite(0x1038 + row, 0x00);
  }
  ppu.ppuWrite(0x3f13, 0x18);
  ppu.ppuWrite(0x3f11, 0x19);

  ppu.oam[0] = 100;
  ppu.oam[1] = 0x03;
  ppu.oam[2] = 0;
  ppu.oam[3] = 32;

  nes.cpuWrite(0x2000, 0x20);   // 8x16 sprites
  nes.cpuWrite(0x2001, 0x1e);
  nes.runFrame();

  const fb = nes.frameBuffer;
  assert.equal(fb[104 * SCREEN_WIDTH + 32], 0x18, 'top half uses colour 3');
  assert.equal(fb[112 * SCREEN_WIDTH + 32], 0x19, 'bottom half uses colour 1');
});
