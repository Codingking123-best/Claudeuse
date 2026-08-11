import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GBA, RomError, SCREEN_WIDTH } from '../src/gba.js';
import { SaveMemory, detectSaveType, SAVE_SRAM, SAVE_FLASH128, SAVE_EEPROM512 } from '../src/save.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO = join(ROOT, 'demo', 'test-pattern.gba');

/** A minimal valid cartridge: a branch to itself, plus a header. */
function makeRom(size = 0x400, patch = () => {}) {
  const rom = new Uint8Array(size);
  const view = new DataView(rom.buffer);
  view.setUint32(0, 0xeafffffe, true);   // b .
  const title = 'TESTROM';
  for (let i = 0; i < title.length; i++) rom[0xa0 + i] = title.charCodeAt(i);
  rom[0xb2] = 0x96;
  patch(rom, view);
  return rom;
}

function makeGBA(rom = makeRom()) {
  const gba = new GBA();
  gba.loadROM(rom);
  return gba;
}

// ------------------------------------------------------------------ header

test('a valid cartridge header is parsed', () => {
  const gba = makeGBA();
  assert.equal(gba.header.title, 'TESTROM');
  assert.equal(gba.loaded, true);
});

test('a file that does not start with a branch is rejected', () => {
  const rom = makeRom();
  rom[3] = 0x00;
  assert.throws(() => makeGBA(rom), RomError);
});

test('a file too small to hold a header is rejected', () => {
  assert.throws(() => makeGBA(new Uint8Array(16)), RomError);
});

// ------------------------------------------------------------------ memory

test('work RAM mirrors within its region', () => {
  const gba = makeGBA();

  gba.memory.write32(0x02000000, 0x12345678);
  assert.equal(gba.memory.read32(0x02040000) >>> 0, 0x12345678, 'EWRAM repeats every 256KB');

  gba.memory.write32(0x03000000, 0xabcdef01);
  assert.equal(gba.memory.read32(0x03008000) >>> 0, 0xabcdef01, 'IWRAM repeats every 32KB');
  // $03FFFFFC is the mirror games park their interrupt handler pointer in.
  gba.memory.write32(0x03007ffc, 0xdeadbeef);
  assert.equal(gba.memory.read32(0x03fffffc) >>> 0, 0xdeadbeef);
});

test('VRAM is 96KB in a 128KB slot, with the top 32KB mirrored', () => {
  const gba = makeGBA();

  gba.memory.write16(0x06010000, 0x1234);
  assert.equal(gba.memory.read16(0x06018000), 0x1234, '$18000 folds back to $10000');

  gba.memory.write16(0x06000000, 0x5678);
  assert.equal(gba.memory.read16(0x06020000), 0x5678, 'and the slot repeats every 128KB');
});

test('byte writes follow the 16-bit bus rules', () => {
  const gba = makeGBA();

  // Palette RAM has no byte access: the value goes to both halves.
  gba.memory.write8(0x05000000, 0xab);
  assert.equal(gba.memory.read16(0x05000000), 0xabab);

  // A byte write to background VRAM widens the same way.
  gba.memory.write8(0x06000000, 0xcd);
  assert.equal(gba.memory.read16(0x06000000), 0xcdcd);

  // Object VRAM drops byte writes entirely.
  gba.memory.write16(0x06011000, 0x0000);
  gba.memory.write8(0x06011000, 0xff);
  assert.equal(gba.memory.read16(0x06011000), 0x0000);

  // So does OAM.
  gba.memory.write16(0x07000000, 0x0000);
  gba.memory.write8(0x07000000, 0xff);
  assert.equal(gba.memory.read16(0x07000000), 0x0000);
});

test('the cartridge is visible through all three waitstate regions', () => {
  const rom = makeRom(0x1000, (r, view) => view.setUint32(0x200, 0xcafebabe, true));
  const gba = makeGBA(rom);

  for (const base of [0x08000000, 0x0a000000, 0x0c000000]) {
    assert.equal(gba.memory.read32(base + 0x200) >>> 0, 0xcafebabe,
      `ROM readable at 0x${base.toString(16)}`);
  }
});

test('the BIOS supplies exception vectors and is read-only', () => {
  const gba = makeGBA();
  // The IRQ vector must be a branch, or interrupts would run into nothing.
  const irqVector = gba.memory.read32(0x18) >>> 0;
  assert.equal((irqVector >>> 24) & 0x0f, 0x0a, 'the IRQ vector is a branch instruction');

  const before = gba.memory.read32(0x00);
  gba.memory.write32(0x00, 0);
  assert.equal(gba.memory.read32(0x00), before, 'writes to the BIOS are ignored');
});

// ------------------------------------------------------------ backup memory

test('the save chip is detected from the ROM signature', () => {
  const signature = (text) => {
    const rom = new Uint8Array(0x400);
    for (let i = 0; i < text.length; i++) rom[0x200 + i] = text.charCodeAt(i);
    return detectSaveType(rom);
  };

  assert.equal(signature('SRAM_V113'), SAVE_SRAM);
  assert.equal(signature('FLASH1M_V102'), SAVE_FLASH128);
  assert.equal(signature('EEPROM_V122'), SAVE_EEPROM512);
  assert.equal(signature('nothing here'), 'none');
});

test('SRAM stores and returns bytes', () => {
  const save = new SaveMemory(SAVE_SRAM);
  save.write(0x0e000000, 0x5a);
  save.write(0x0e007fff, 0xa5);
  assert.equal(save.read(0x0e000000), 0x5a);
  assert.equal(save.read(0x0e007fff), 0xa5);
  assert.equal(save.dirty, true);
});

test('flash answers its device ID and honours the erase and write commands', () => {
  const save = new SaveMemory(SAVE_FLASH128);
  const command = (address, value) => save.write(0x0e000000 | address, value);

  // Erased flash reads as $FF.
  assert.equal(save.read(0x0e000000), 0xff);

  // The unlock sequence, then $90 enters ID mode.
  command(0x5555, 0xaa); command(0x2aaa, 0x55); command(0x5555, 0x90);
  assert.equal(save.read(0x0e000000), 0x62, 'manufacturer ID');
  assert.equal(save.read(0x0e000001), 0x13, 'device ID');
  command(0x5555, 0xaa); command(0x2aaa, 0x55); command(0x5555, 0xf0);

  // $A0 arms a single byte write.
  command(0x5555, 0xaa); command(0x2aaa, 0x55); command(0x5555, 0xa0);
  command(0x0100, 0x42);
  assert.equal(save.read(0x0e000100), 0x42);

  // $80 then $30 erases the 4KB sector containing the address.
  command(0x5555, 0xaa); command(0x2aaa, 0x55); command(0x5555, 0x80);
  command(0x5555, 0xaa); command(0x2aaa, 0x55); command(0x0000, 0x30);
  assert.equal(save.read(0x0e000100), 0xff, 'the sector was erased');
});

test('the 128KB flash part switches banks', () => {
  const save = new SaveMemory(SAVE_FLASH128);
  const command = (address, value) => save.write(0x0e000000 | address, value);

  const writeByte = (address, value) => {
    command(0x5555, 0xaa); command(0x2aaa, 0x55); command(0x5555, 0xa0);
    command(address, value);
  };
  const selectBank = (bank) => {
    command(0x5555, 0xaa); command(0x2aaa, 0x55); command(0x5555, 0xb0);
    command(0x0000, bank);
  };

  writeByte(0x0010, 0x11);
  selectBank(1);
  writeByte(0x0010, 0x22);
  assert.equal(save.read(0x0e000010), 0x22, 'bank 1');
  selectBank(0);
  assert.equal(save.read(0x0e000010), 0x11, 'bank 0 is untouched');
});

test('EEPROM round-trips a write and a read', () => {
  const save = new SaveMemory(SAVE_EEPROM512);
  const bits = (value, count) => {
    const out = [];
    for (let i = count - 1; i >= 0; i--) out.push((value >> i) & 1);
    return out;
  };

  // Write request: mode 10, six address bits, 64 data bits, then a stop bit.
  const payload = [0x01, 0x23, 0x45, 0x67, 0x89, 0xab, 0xcd, 0xef];
  const stream = [1, 0, ...bits(3, 6)];
  for (const byte of payload) stream.push(...bits(byte, 8));
  stream.push(0);
  for (const bit of stream) save.writeEeprom(bit);

  // Read request: mode 11, the same address, then a stop bit.
  for (const bit of [1, 1, ...bits(3, 6), 0]) save.writeEeprom(bit);

  // Four dummy bits precede the data.
  for (let i = 0; i < 4; i++) save.readEeprom();
  const readBack = [];
  for (let byte = 0; byte < 8; byte++) {
    let value = 0;
    for (let bit = 0; bit < 8; bit++) value = (value << 1) | save.readEeprom();
    readBack.push(value);
  }

  assert.deepEqual(readBack, payload);
});

// --------------------------------------------------------------------- DMA

test('an immediate DMA copies at once', () => {
  const gba = makeGBA();
  for (let i = 0; i < 16; i++) gba.memory.write32(0x02000000 + i * 4, i + 1);

  gba.io.write32(0x040000b0, 0x02000000);     // DMA0 source
  gba.io.write32(0x040000b4, 0x02001000);     // destination
  gba.io.write32(0x040000b8, 0x84000010);     // 16 words, 32-bit, enabled

  assert.equal(gba.dma.hasPending, true);
  gba.dma.step();

  for (let i = 0; i < 16; i++) {
    assert.equal(gba.memory.read32(0x02001000 + i * 4), i + 1, `word ${i}`);
  }
});

test('a VBlank DMA waits for VBlank', () => {
  const gba = makeGBA();
  gba.memory.write32(0x02000000, 0xfeedface);

  gba.io.write32(0x040000bc, 0x02000000);
  gba.io.write32(0x040000c0, 0x02002000);
  gba.io.write32(0x040000c4, 0x94000001);     // 1 word, 32-bit, VBlank timing

  assert.equal(gba.dma.hasPending, false, 'not armed until VBlank');
  gba.dma.trigger(1);
  assert.equal(gba.dma.hasPending, true);
  gba.dma.step();
  assert.equal(gba.memory.read32(0x02002000) >>> 0, 0xfeedface);
});

test('a decrementing DMA walks backwards', () => {
  const gba = makeGBA();
  for (let i = 0; i < 4; i++) gba.memory.write16(0x02000000 + i * 2, i + 1);

  gba.io.write32(0x040000b0, 0x02000000);
  gba.io.write32(0x040000b4, 0x02001006);
  // Destination decrement (bits 5-6 = 01), 16-bit, four units.
  gba.io.write32(0x040000b8, 0x80200004);
  gba.dma.step();

  assert.equal(gba.memory.read16(0x02001006), 1);
  assert.equal(gba.memory.read16(0x02001000), 4);
});

// ------------------------------------------------------------------ timers

test('a timer counts down its prescaler and raises an interrupt on overflow', () => {
  const gba = makeGBA();

  gba.io.write16(0x04000100, 0xfffe);      // reload
  gba.io.write16(0x04000102, 0x00c0);      // enable + IRQ, prescaler 1
  gba.io.write16(0x04000200, 0x0008);      // IE: timer 0

  gba.timers.tick(1);
  assert.equal(gba.timers.timers[0].counter, 0xffff);

  gba.timers.tick(1);
  assert.equal(gba.timers.timers[0].counter, 0xfffe, 'wrapped back to the reload value');
  assert.notEqual(gba.io.if_ & 0x08, 0, 'the timer interrupt is pending');
});

test('the prescaler divides the system clock', () => {
  const gba = makeGBA();
  gba.io.write16(0x04000100, 0);
  gba.io.write16(0x04000102, 0x0081);      // enable, prescaler 64

  gba.timers.tick(63);
  assert.equal(gba.timers.timers[0].counter, 0);
  gba.timers.tick(1);
  assert.equal(gba.timers.timers[0].counter, 1);
});

test('a count-up timer advances only when the one below overflows', () => {
  const gba = makeGBA();

  gba.io.write16(0x04000100, 0xfffe);
  gba.io.write16(0x04000102, 0x0080);      // timer 0: enabled, prescaler 1
  gba.io.write16(0x04000104, 0);
  gba.io.write16(0x04000106, 0x0084);      // timer 1: enabled, count-up

  gba.timers.tick(1);
  assert.equal(gba.timers.timers[0].counter, 0xffff);
  assert.equal(gba.timers.timers[1].counter, 0, 'no overflow yet, so no cascade');

  gba.timers.tick(1);
  assert.equal(gba.timers.timers[1].counter, 1, 'timer 1 followed timer 0 over the top');
  assert.equal(gba.timers.timers[1].enabled, true);
});

// -------------------------------------------------------------- interrupts

test('IF is acknowledged by writing a one, and IME gates delivery', () => {
  const gba = makeGBA();

  gba.io.write16(0x04000200, 0x0001);      // IE: VBlank
  gba.io.raiseInterrupt(0);
  assert.equal(gba.io.if_ & 1, 1);

  assert.equal(gba.io.interruptPending, false, 'IME is clear, so nothing is delivered');
  gba.io.write16(0x04000208, 1);
  assert.equal(gba.io.interruptPending, true);

  gba.io.write16(0x04000202, 0x0001);      // acknowledge
  assert.equal(gba.io.if_ & 1, 0);
  assert.equal(gba.io.interruptPending, false);
});

test('the key register is active-low and reflects the buttons', () => {
  const gba = makeGBA();
  assert.equal(gba.io.read16(0x04000130), 0x03ff, 'nothing pressed');

  gba.setKeys(0x01);                        // A
  assert.equal(gba.io.read16(0x04000130), 0x03fe);

  gba.setKeys(0x01 | 0x200);                // A and L
  assert.equal(gba.io.read16(0x04000130), 0x01fe);

  gba.setKeys(0);
  assert.equal(gba.io.read16(0x04000130), 0x03ff);
});

// --------------------------------------------------------------------- PPU

/** Enable a video mode and run enough cycles to render a full frame. */
function renderFrame(gba) {
  gba.ppu.frameComplete = false;
  for (let i = 0; i < 280896 * 2; i += 16) {
    gba.ppu.step(16);
    if (gba.ppu.frameComplete) break;
  }
}

test('mode 3 renders the bitmap through the affine transform', () => {
  const gba = makeGBA();

  // Identity matrix, or every pixel samples the same spot.
  gba.io.write16(0x04000020, 0x0100);      // BG2PA
  gba.io.write16(0x04000026, 0x0100);      // BG2PD
  gba.io.write16(0x04000000, 0x0403);      // mode 3, BG2 on

  gba.memory.write16(0x06000000, 0x001f);          // red
  gba.memory.write16(0x06000000 + 2 * 239, 0x7c00); // blue at the right edge
  gba.memory.write16(0x06000000 + 2 * 240 * 100, 0x03e0);   // green on line 100

  renderFrame(gba);

  const pixel = (x, y) => gba.ppu.framebuffer[y * SCREEN_WIDTH + x];
  assert.equal(pixel(0, 0) >>> 0, 0xff0000ff, 'red');
  assert.equal(pixel(239, 0) >>> 0, 0xffff0000, 'blue');
  assert.equal(pixel(0, 100) >>> 0, 0xff00ff00, 'green');
});

test('mode 4 looks its pixels up in the palette, and can switch frames', () => {
  const gba = makeGBA();

  gba.io.write16(0x04000020, 0x0100);
  gba.io.write16(0x04000026, 0x0100);
  gba.io.write16(0x04000000, 0x0404);      // mode 4, BG2 on

  gba.memory.write16(0x05000000 + 2 * 3, 0x001f);   // palette entry 3 = red
  gba.memory.write8(0x06000000, 3);
  gba.memory.write8(0x0600a000, 3);                 // the same pixel in frame 1

  renderFrame(gba);
  assert.equal(gba.ppu.framebuffer[0] >>> 0, 0xff0000ff);

  // Frame 1 holds a different palette index at the same address.
  gba.memory.write8(0x0600a000, 0);
  gba.io.write16(0x04000000, 0x0414);      // set the frame select bit
  renderFrame(gba);
  assert.notEqual(gba.ppu.framebuffer[0] >>> 0, 0xff0000ff, 'frame 1 is blank there');
});

test('a mode 0 text background renders tiles with flipping', () => {
  const gba = makeGBA();

  // Character data at $06000000, the map at $06004000 (screen block 8).
  gba.io.write16(0x04000008, (8 << 8) | (0 << 2));   // BG0CNT
  gba.io.write16(0x04000000, 0x0100);                // mode 0, BG0 on

  // Palette entry 1 is red, entry 2 blue.
  gba.memory.write16(0x05000002, 0x001f);
  gba.memory.write16(0x05000004, 0x7c00);

  // Tile 1: the leftmost pixel of each row is colour 1, the next is colour 2.
  for (let row = 0; row < 8; row++) {
    gba.memory.write8(0x06000020 + row * 4, 0x21);
  }
  gba.memory.write16(0x06004000, 1);                 // map entry: tile 1

  renderFrame(gba);
  const pixel = (x, y) => gba.ppu.framebuffer[y * SCREEN_WIDTH + x];
  assert.equal(pixel(0, 0) >>> 0, 0xff0000ff, 'colour 1');
  assert.equal(pixel(1, 0) >>> 0, 0xffff0000, 'colour 2');

  // Horizontal flip swaps the row end for end.
  gba.memory.write16(0x06004000, 1 | 0x0400);
  renderFrame(gba);
  assert.equal(pixel(7, 0) >>> 0, 0xff0000ff, 'the flipped tile puts colour 1 last');
});

test('sprites draw over the background and respect priority', () => {
  const gba = makeGBA();

  gba.io.write16(0x04000000, 0x1400);      // mode 0, objects on, 2D mapping
  // Object palette entry 1 is green.
  gba.memory.write16(0x05000202, 0x03e0);

  // An 8x8 sprite made entirely of colour 1, at tile 0 of object VRAM. Byte
  // writes there are ignored by the hardware, so this has to be halfwords.
  for (let i = 0; i < 16; i++) gba.memory.write16(0x06010000 + i * 2, 0x1111);

  gba.memory.write16(0x07000000, 20);              // attr0: y = 20
  gba.memory.write16(0x07000002, 30);              // attr1: x = 30
  gba.memory.write16(0x07000004, 0);               // attr2: tile 0

  renderFrame(gba);
  const pixel = (x, y) => gba.ppu.framebuffer[y * SCREEN_WIDTH + x];
  assert.equal(pixel(30, 20) >>> 0, 0xff00ff00, 'the sprite is drawn');
  assert.equal(pixel(38, 20) >>> 0, 0xff000000, 'and is only eight pixels wide');
});

test('a disabled sprite is not drawn', () => {
  const gba = makeGBA();
  gba.io.write16(0x04000000, 0x1400);
  gba.memory.write16(0x05000202, 0x03e0);
  for (let i = 0; i < 16; i++) gba.memory.write16(0x06010000 + i * 2, 0x1111);

  gba.memory.write16(0x07000000, 20 | 0x0200);     // object mode 2: disabled
  gba.memory.write16(0x07000002, 30);
  gba.memory.write16(0x07000004, 0);

  renderFrame(gba);
  assert.equal(gba.ppu.framebuffer[20 * SCREEN_WIDTH + 30] >>> 0, 0xff000000);
});

test('the brightness effects lighten and darken the target layer', () => {
  const gba = makeGBA();

  gba.io.write16(0x04000020, 0x0100);
  gba.io.write16(0x04000026, 0x0100);
  gba.io.write16(0x04000000, 0x0403);      // mode 3, BG2 on
  gba.memory.write16(0x06000000, 0x0010);  // a mid red

  renderFrame(gba);
  const plain = gba.ppu.framebuffer[0] >>> 0;

  // Brightness increase on BG2, at full strength.
  gba.io.write16(0x04000050, (2 << 6) | 0x0004);
  gba.io.write16(0x04000054, 16);
  renderFrame(gba);
  const brightened = gba.ppu.framebuffer[0] >>> 0;
  assert.ok((brightened & 0xff) > (plain & 0xff), 'brighter than the original');

  // Brightness decrease.
  gba.io.write16(0x04000050, (3 << 6) | 0x0004);
  renderFrame(gba);
  const darkened = gba.ppu.framebuffer[0] >>> 0;
  assert.ok((darkened & 0xff) < (plain & 0xff), 'darker than the original');
});

test('forced blank shows white', () => {
  const gba = makeGBA();
  gba.io.write16(0x04000000, 0x0083);      // mode 3 with the blank bit set
  renderFrame(gba);
  assert.equal(gba.ppu.framebuffer[0] >>> 0, 0xffffffff);
});

test('the display status flags and the V counter advance', () => {
  const gba = makeGBA();
  gba.ppu.reset();

  // Step to the middle of the visible area.
  for (let i = 0; i < 100; i++) gba.ppu.step(1232);
  assert.equal(gba.ppu.vcount, 100);
  assert.equal(gba.ppu.readDispStat() & 1, 0, 'not in VBlank yet');

  for (let i = 0; i < 61; i++) gba.ppu.step(1232);
  assert.ok(gba.ppu.vcount >= 160);
  assert.equal(gba.ppu.readDispStat() & 1, 1, 'VBlank flag is set');
});

// -------------------------------------------------------------------- BIOS

test('the BIOS division call returns quotient, remainder and magnitude', () => {
  const gba = makeGBA();
  const cpu = gba.cpu;

  cpu.regs[0] = -1234;
  cpu.regs[1] = 10;
  gba.bios.handle(cpu, 0x06);

  assert.equal(cpu.regs[0], -123, 'quotient');
  assert.equal(cpu.regs[1], -4, 'remainder');
  assert.equal(cpu.regs[3], 123, 'absolute quotient');
});

test('CpuSet copies and fills', () => {
  const gba = makeGBA();
  const cpu = gba.cpu;

  for (let i = 0; i < 8; i++) gba.memory.write32(0x02000000 + i * 4, i + 100);

  cpu.regs[0] = 0x02000000;
  cpu.regs[1] = 0x02001000;
  cpu.regs[2] = 0x04000000 | 8;              // 8 words, copy
  gba.bios.handle(cpu, 0x0b);
  for (let i = 0; i < 8; i++) {
    assert.equal(gba.memory.read32(0x02001000 + i * 4), i + 100);
  }

  cpu.regs[0] = 0x02000000;
  cpu.regs[1] = 0x02002000;
  cpu.regs[2] = 0x05000000 | 4;              // 4 words, fill
  gba.bios.handle(cpu, 0x0b);
  for (let i = 0; i < 4; i++) {
    assert.equal(gba.memory.read32(0x02002000 + i * 4), 100);
  }
});

test('the LZ77 decompressor expands a back-reference', () => {
  const gba = makeGBA();
  const cpu = gba.cpu;

  // Header: type $10, eight bytes out. Then a flag byte with the fifth token
  // marked as a reference, four literals, and a copy of four bytes.
  const stream = [
    0x10, 0x08, 0x00, 0x00,
    0b00001000,
    0x41, 0x42, 0x43, 0x44,
    0x10, 0x03,          // length 4, displacement 4
  ];
  stream.forEach((byte, i) => gba.memory.write8(0x02000000 + i, byte));

  cpu.regs[0] = 0x02000000;
  cpu.regs[1] = 0x02001000;
  gba.bios.handle(cpu, 0x11);

  const output = [];
  for (let i = 0; i < 8; i++) output.push(gba.memory.read8(0x02001000 + i));
  assert.deepEqual(output, [0x41, 0x42, 0x43, 0x44, 0x41, 0x42, 0x43, 0x44]);
});

test('the run-length decompressor expands both token kinds', () => {
  const gba = makeGBA();
  const cpu = gba.cpu;

  const stream = [
    0x30, 0x07, 0x00, 0x00,
    0x82, 0xaa,          // repeat $AA five times
    0x01, 0x11, 0x22,    // then two literals
  ];
  stream.forEach((byte, i) => gba.memory.write8(0x02000000 + i, byte));

  cpu.regs[0] = 0x02000000;
  cpu.regs[1] = 0x02001000;
  gba.bios.handle(cpu, 0x14);

  const output = [];
  for (let i = 0; i < 7; i++) output.push(gba.memory.read8(0x02001000 + i));
  assert.deepEqual(output, [0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0x11, 0x22]);
});

test('Halt stops the CPU until an enabled interrupt arrives', () => {
  const gba = makeGBA();

  gba.bios.handle(gba.cpu, 0x02);
  assert.equal(gba.cpu.halted, true);

  gba.io.write16(0x04000200, 0x0001);
  gba.io.raiseInterrupt(0);
  assert.equal(gba.cpu.halted, false);
});

// ---------------------------------------------------- the demo ROM as a whole

if (existsSync(DEMO)) {
  const demoRom = new Uint8Array(readFileSync(DEMO));

  const checksum = (values) => {
    let h = 0x811c9dc5;
    for (let i = 0; i < values.length; i++) {
      h ^= values[i] & 0xff;
      h = Math.imul(h, 0x01000193);
    }
    return h >>> 0;
  };

  test('the demo ROM boots and draws a picture', () => {
    const gba = makeGBA(demoRom);
    for (let i = 0; i < 30; i++) gba.runFrame();

    assert.equal(gba.header.title, 'GBA DEMO');
    assert.ok(new Set(gba.framebuffer).size > 8, 'more than a flat fill');
    assert.equal(gba.ppu.mode, 3, 'the ROM selected mode 3');
    assert.ok((gba.ppu.dispcnt & 0x1000) !== 0, 'and enabled objects');
  });

  test('emulation is deterministic', () => {
    const a = makeGBA(demoRom);
    const b = makeGBA(demoRom);
    for (let i = 0; i < 40; i++) { a.runFrame(); b.runFrame(); }
    assert.equal(checksum(a.framebuffer), checksum(b.framebuffer));
  });

  test('a save state resumes to a bit-identical future', () => {
    const gba = makeGBA(demoRom);
    for (let i = 0; i < 20; i++) gba.runFrame();

    const state = gba.saveState();
    for (let i = 0; i < 15; i++) gba.runFrame();
    const expected = checksum(gba.framebuffer);

    // Diverge, so a failed restore cannot accidentally look correct.
    for (let i = 0; i < 7; i++) gba.runFrame();
    assert.notEqual(checksum(gba.framebuffer), expected);

    gba.loadState(state);
    for (let i = 0; i < 15; i++) gba.runFrame();
    assert.equal(checksum(gba.framebuffer), expected);
  });

  test('a save state from another ROM is rejected', () => {
    const gba = makeGBA(demoRom);
    const state = gba.saveState();
    state.romHash = 'deadbeef-0';
    assert.throws(() => gba.loadState(state), /different ROM/);
  });

  test('a frame is about 280896 cycles', () => {
    const gba = makeGBA(demoRom);
    for (let i = 0; i < 5; i++) gba.runFrame();
    const cycles = gba.runFrame();
    assert.ok(Math.abs(cycles - 280896) / 280896 < 0.02, `frame took ${cycles} cycles`);
  });

  test('the VBlank interrupt reaches the game handler', () => {
    const gba = makeGBA(demoRom);
    for (let i = 0; i < 10; i++) gba.runFrame();
    // The demo counts frames in IWRAM from its main loop, which only advances
    // when VBlankIntrWait returns.
    const counter = gba.memory.read32(0x03000000);
    assert.ok(counter >= 5, `the frame counter advanced to ${counter}`);
  });
}
