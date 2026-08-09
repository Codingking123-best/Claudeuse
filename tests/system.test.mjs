import test from 'node:test';
import assert from 'node:assert/strict';

import { NES } from '../src/nes.js';
import { Controller, sanitizeDpad, BUTTON_A, BUTTON_START, BUTTON_RIGHT } from '../src/controller.js';
import { buildPalette, PALETTE_PRESETS } from '../src/palette.js';
import { Assembler, buildRom } from './helpers.mjs';

const ORIGIN = 0xc000;

/**
 * A ROM that scrolls a striped background one pixel per frame from its NMI
 * handler, so the machine's state keeps evolving in a way that depends on the
 * CPU, the PPU and RAM together.
 */
function scrollerRom() {
  const a = new Assembler(ORIGIN);

  a.op('SEI');
  a.op('CLD');
  a.op('LDA', 'IMM', 0x00);
  a.op('STA', 'ABS', 0x2000);
  a.op('STA', 'ABS', 0x2001);
  a.label('vb1'); a.op('LDA', 'ABS', 0x2002); a.op('BPL', 'REL', 'vb1');
  a.label('vb2'); a.op('LDA', 'ABS', 0x2002); a.op('BPL', 'REL', 'vb2');

  // Palette.
  a.op('LDA', 'IMM', 0x3f); a.op('STA', 'ABS', 0x2006);
  a.op('LDA', 'IMM', 0x00); a.op('STA', 'ABS', 0x2006);
  a.op('LDA', 'IMM', 0x0f); a.op('STA', 'ABS', 0x2007);
  a.op('LDA', 'IMM', 0x21); a.op('STA', 'ABS', 0x2007);
  a.op('LDA', 'IMM', 0x11); a.op('STA', 'ABS', 0x2007);
  a.op('LDA', 'IMM', 0x31); a.op('STA', 'ABS', 0x2007);

  // Tile 1: vertical stripe (left four pixels opaque).
  a.op('LDA', 'IMM', 0x00); a.op('STA', 'ABS', 0x2006);
  a.op('LDA', 'IMM', 0x10); a.op('STA', 'ABS', 0x2006);
  a.op('LDX', 'IMM', 8); a.op('LDA', 'IMM', 0xf0);
  a.label('lo'); a.op('STA', 'ABS', 0x2007); a.op('DEX'); a.op('BNE', 'REL', 'lo');
  a.op('LDX', 'IMM', 8); a.op('LDA', 'IMM', 0x00);
  a.label('hi'); a.op('STA', 'ABS', 0x2007); a.op('DEX'); a.op('BNE', 'REL', 'hi');

  // Fill the first four rows of the nametable with tile 1.
  a.op('LDA', 'IMM', 0x20); a.op('STA', 'ABS', 0x2006);
  a.op('LDA', 'IMM', 0x00); a.op('STA', 'ABS', 0x2006);
  a.op('LDX', 'IMM', 128); a.op('LDA', 'IMM', 0x01);
  a.label('names'); a.op('STA', 'ABS', 0x2007); a.op('DEX'); a.op('BNE', 'REL', 'names');

  a.op('LDA', 'IMM', 0x00);
  a.op('STA', 'ZP0', 0x00);
  a.op('LDA', 'IMM', 0x80); a.op('STA', 'ABS', 0x2000);   // enable NMI
  a.op('LDA', 'IMM', 0x0a); a.op('STA', 'ABS', 0x2001);   // show background

  a.label('forever');
  a.op('JMP', 'ABS', 'forever');

  a.label('nmi');
  a.op('INC', 'ZP0', 0x00);
  a.op('LDA', 'ABS', 0x2002);       // reset the scroll latch
  a.op('LDA', 'ZP0', 0x00);
  a.op('STA', 'ABS', 0x2005);
  a.op('LDA', 'IMM', 0x00);
  a.op('STA', 'ABS', 0x2005);
  a.op('RTI');

  const code = a.assemble();
  return buildRom({ code, origin: ORIGIN, nmi: a.labels.get('nmi') });
}

function checksum(bytes) {
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function run(nes, frames) {
  for (let i = 0; i < frames; i++) nes.runFrame();
}

// ------------------------------------------------------------- controllers

test('the controller shifts out eight buttons then returns ones', () => {
  const controller = new Controller();
  controller.setButton(BUTTON_A, true);
  controller.setButton(BUTTON_START, true);

  controller.write(1);   // strobe high
  controller.write(0);   // latch on the falling edge

  const bits = [];
  for (let i = 0; i < 8; i++) bits.push(controller.read());
  assert.deepEqual(bits, [1, 0, 0, 1, 0, 0, 0, 0]);   // A and Start

  // Reads past the eighth return 1 on real hardware.
  assert.equal(controller.read(), 1);
  assert.equal(controller.read(), 1);
});

test('while the strobe is high the controller reports A continuously', () => {
  const controller = new Controller();
  controller.write(1);

  assert.equal(controller.read(), 0);
  controller.setButton(BUTTON_A, true);
  assert.equal(controller.read(), 1);
  assert.equal(controller.read(), 1);
});

test('the D-pad filter drops impossible direction pairs', () => {
  const up = 1 << 4, down = 1 << 5, left = 1 << 6, right = 1 << 7;

  assert.equal(sanitizeDpad(up | down), 0);
  assert.equal(sanitizeDpad(left | right), 0);
  assert.equal(sanitizeDpad(up | right), up | right);      // diagonals are fine
  assert.equal(sanitizeDpad(up | down | 1), 1, 'other buttons pass through');
});

test('controller state reaches the CPU through $4016', () => {
  const nes = new NES();
  nes.loadROM(scrollerRom());

  nes.setButton(0, BUTTON_A, true);
  nes.setButton(0, BUTTON_RIGHT, true);

  nes.cpuWrite(0x4016, 1);
  nes.cpuWrite(0x4016, 0);

  const bits = [];
  for (let i = 0; i < 8; i++) bits.push(nes.cpuRead(0x4016) & 1);
  assert.deepEqual(bits, [1, 0, 0, 0, 0, 0, 0, 1]);
});

// ------------------------------------------------------------- save states

test('emulation is deterministic for a given ROM', () => {
  const rom = scrollerRom();

  const a = new NES();
  a.loadROM(rom);
  run(a, 40);

  const b = new NES();
  b.loadROM(rom);
  run(b, 40);

  assert.equal(checksum(a.frameBuffer), checksum(b.frameBuffer));
  assert.equal(a.ram[0x00], b.ram[0x00]);
});

test('a save state resumes to a bit-identical future', () => {
  const rom = scrollerRom();

  const nes = new NES();
  nes.loadROM(rom);
  run(nes, 30);

  const state = nes.saveState();
  const scrollAtSave = nes.ram[0x00];

  run(nes, 25);
  const expected = checksum(nes.frameBuffer);
  const expectedScroll = nes.ram[0x00];

  // Diverge, so a failed restore cannot accidentally look correct.
  run(nes, 7);
  assert.notEqual(checksum(nes.frameBuffer), expected);

  nes.loadState(state);
  assert.equal(nes.ram[0x00], scrollAtSave);

  run(nes, 25);
  assert.equal(checksum(nes.frameBuffer), expected);
  assert.equal(nes.ram[0x00], expectedScroll);
});

test('a save state restores into a fresh machine', () => {
  const rom = scrollerRom();

  const source = new NES();
  source.loadROM(rom);
  run(source, 33);
  const state = source.saveState();
  run(source, 20);

  const target = new NES();
  target.loadROM(rom);
  target.loadState(state);
  run(target, 20);

  assert.equal(checksum(target.frameBuffer), checksum(source.frameBuffer));
});

test('a save state from a different ROM is rejected', () => {
  const nes = new NES();
  nes.loadROM(scrollerRom());
  const state = nes.saveState();
  state.romHash = 'deadbeef-0';

  assert.throws(() => nes.loadState(state), /different ROM/);
});

test('save states capture CHR RAM and battery RAM', () => {
  const nes = new NES();
  nes.loadROM(buildRom({ mapper: 0, prgBanks: 1, battery: true }));

  nes.cpuWrite(0x6000, 0x77);
  nes.ppu.ppuWrite(0x0000, 0x88);

  const state = nes.saveState();

  nes.cpuWrite(0x6000, 0x00);
  nes.ppu.ppuWrite(0x0000, 0x00);

  nes.loadState(state);
  assert.equal(nes.cpuRead(0x6000), 0x77);
  assert.equal(nes.ppu.ppuRead(0x0000), 0x88);
});

test('reset returns the machine to a reproducible state', () => {
  const rom = scrollerRom();
  const nes = new NES();
  nes.loadROM(rom);
  run(nes, 20);
  const afterFirstRun = checksum(nes.frameBuffer);

  nes.reset();
  run(nes, 20);
  assert.equal(checksum(nes.frameBuffer), afterFirstRun);
});

// ---------------------------------------------------------------- palette

test('the palette table has an entry for every colour and emphasis pair', () => {
  const palette = buildPalette('default');
  assert.equal(palette.length, 512);

  for (let i = 0; i < 512; i++) {
    assert.equal(palette[i] >>> 24, 0xff, `entry ${i} must be fully opaque`);
  }
});

test('colour emphasis attenuates the channels it does not emphasise', () => {
  const palette = buildPalette('default');

  const plainWhite = palette[0x20];             // $20 is white
  const redEmphasis = palette[(1 << 6) | 0x20];

  const green = (value) => (value >> 8) & 0xff;
  const red = (value) => value & 0xff;

  assert.equal(red(redEmphasis), red(plainWhite), 'the emphasised channel is untouched');
  assert.ok(green(redEmphasis) < green(plainWhite), 'the others are dimmed');
});

test('every palette preset builds', () => {
  for (const key of Object.keys(PALETTE_PRESETS)) {
    const palette = buildPalette(key);
    assert.equal(palette.length, 512);
    assert.ok(palette.every((value) => Number.isFinite(value)));
  }
});

test('the monochrome preset removes colour', () => {
  const palette = buildPalette('mono');
  const entry = palette[0x16];   // a strong red on the default palette
  const r = entry & 0xff;
  const g = (entry >> 8) & 0xff;
  const b = (entry >> 16) & 0xff;

  assert.ok(Math.abs(r - g) <= 1 && Math.abs(g - b) <= 1, `expected grey, got ${r},${g},${b}`);
});

// ------------------------------------------------------------------ timing

test('sixty frames take about one second of emulated CPU time', () => {
  const nes = new NES();
  nes.loadROM(scrollerRom());

  const start = nes.cpu.cycles;
  run(nes, 60);
  const elapsed = nes.cpu.cycles - start;

  // 60 frames * 29780.5 cycles = 1,786,830, i.e. one NTSC second within 1%.
  assert.ok(Math.abs(elapsed - 1786830) / 1786830 < 0.01,
    `60 frames took ${elapsed} cycles`);
});

test('the emulator survives a ROM that never enables rendering', () => {
  const a = new Assembler(ORIGIN);
  a.label('forever');
  a.op('JMP', 'ABS', 'forever');

  const nes = new NES();
  nes.loadROM(buildRom({ code: a.assemble(), origin: ORIGIN }));

  for (let i = 0; i < 10; i++) {
    const cycles = nes.runFrame();
    assert.ok(cycles > 0 && cycles < 100000);
  }
});

test('a jammed CPU does not hang the frame loop', () => {
  const nes = new NES();
  // $02 is a KIL/JAM opcode.
  nes.loadROM(buildRom({ code: Uint8Array.from([0x02]), origin: ORIGIN }));

  const cycles = nes.runFrame();
  assert.ok(cycles > 0, 'the frame should still terminate');
  assert.equal(nes.cpu.pc, ORIGIN, 'the CPU should sit on the jammed opcode');
});
