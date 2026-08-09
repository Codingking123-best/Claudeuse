// Measures raw emulation throughput so regressions are visible.
//
//   node scripts/bench.mjs [frames]
//
// The workload is a synthetic ROM that keeps the CPU, PPU and all five APU
// channels busy, which is a fair stand-in for a demanding game.

import { NES } from '../src/nes.js';
import { Assembler, buildRom } from '../tests/helpers.mjs';

const ORIGIN = 0xc000;
const FRAMES = Number(process.argv[2] || 900);

function benchmarkRom() {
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
  a.op('LDX', 'IMM', 32); a.op('LDA', 'IMM', 0x21);
  a.label('pal'); a.op('STA', 'ABS', 0x2007); a.op('DEX'); a.op('BNE', 'REL', 'pal');

  // A full pattern table of noise, so every tile fetch hits real data.
  a.op('LDA', 'IMM', 0x00); a.op('STA', 'ABS', 0x2006);
  a.op('LDA', 'IMM', 0x00); a.op('STA', 'ABS', 0x2006);
  a.op('LDY', 'IMM', 32);
  a.label('chrOuter');
  a.op('LDX', 'IMM', 0);
  a.label('chrInner');
  a.op('TXA');
  a.op('STA', 'ABS', 0x2007);
  a.op('DEX');
  a.op('BNE', 'REL', 'chrInner');
  a.op('DEY');
  a.op('BNE', 'REL', 'chrOuter');

  // Fill both nametables with varying tiles.
  a.op('LDA', 'IMM', 0x20); a.op('STA', 'ABS', 0x2006);
  a.op('LDA', 'IMM', 0x00); a.op('STA', 'ABS', 0x2006);
  a.op('LDY', 'IMM', 8);
  a.label('ntOuter');
  a.op('LDX', 'IMM', 0);
  a.label('ntInner');
  a.op('TXA');
  a.op('STA', 'ABS', 0x2007);
  a.op('DEX');
  a.op('BNE', 'REL', 'ntInner');
  a.op('DEY');
  a.op('BNE', 'REL', 'ntOuter');

  // Sixty-four sprites spread down the screen, so sprite evaluation is busy.
  a.op('LDX', 'IMM', 0);
  a.label('oam');
  a.op('TXA');
  a.op('STA', 'ABS', 0x2003);
  a.op('STA', 'ABS', 0x2004);
  a.op('INX');
  a.op('BNE', 'REL', 'oam');

  // All four tone channels running.
  a.op('LDA', 'IMM', 0x0f); a.op('STA', 'ABS', 0x4015);
  a.op('LDA', 'IMM', 0xbf); a.op('STA', 'ABS', 0x4000);
  a.op('LDA', 'IMM', 0x40); a.op('STA', 'ABS', 0x4002);
  a.op('LDA', 'IMM', 0x08); a.op('STA', 'ABS', 0x4003);
  a.op('LDA', 'IMM', 0x7f); a.op('STA', 'ABS', 0x4004);
  a.op('LDA', 'IMM', 0x60); a.op('STA', 'ABS', 0x4006);
  a.op('LDA', 'IMM', 0x08); a.op('STA', 'ABS', 0x4007);
  a.op('LDA', 'IMM', 0xff); a.op('STA', 'ABS', 0x4008);
  a.op('LDA', 'IMM', 0x30); a.op('STA', 'ABS', 0x400a);
  a.op('LDA', 'IMM', 0x08); a.op('STA', 'ABS', 0x400b);
  a.op('LDA', 'IMM', 0x3f); a.op('STA', 'ABS', 0x400c);
  a.op('LDA', 'IMM', 0x04); a.op('STA', 'ABS', 0x400e);
  a.op('LDA', 'IMM', 0x08); a.op('STA', 'ABS', 0x400f);

  a.op('LDA', 'IMM', 0x80); a.op('STA', 'ABS', 0x2000);
  a.op('LDA', 'IMM', 0x1e); a.op('STA', 'ABS', 0x2001);

  // Keep the CPU doing real work between interrupts.
  a.label('forever');
  a.op('INC', 'ZP0', 0x10);
  a.op('LDA', 'ZP0', 0x10);
  a.op('EOR', 'IMM', 0x5a);
  a.op('STA', 'ABX', 0x0300);
  a.op('JMP', 'ABS', 'forever');

  a.label('nmi');
  a.op('INC', 'ZP0', 0x00);
  a.op('LDA', 'ABS', 0x2002);
  a.op('LDA', 'ZP0', 0x00);
  a.op('STA', 'ABS', 0x2005);
  a.op('LDA', 'IMM', 0x00);
  a.op('STA', 'ABS', 0x2005);
  a.op('LDA', 'IMM', 0x03);
  a.op('STA', 'ABS', 0x4014);        // OAM DMA every frame
  a.op('RTI');

  const code = a.assemble();
  return buildRom({ code, origin: ORIGIN, nmi: a.labels.get('nmi') });
}

const nes = new NES();
nes.apu.setSampleRate(48000);
nes.loadROM(benchmarkRom());

// Warm up so the JIT has compiled the hot paths before we measure.
for (let i = 0; i < 120; i++) {
  nes.runFrame();
  nes.apu.clearBuffer();
}

const start = process.hrtime.bigint();
for (let i = 0; i < FRAMES; i++) {
  nes.runFrame();
  nes.apu.clearBuffer();
}
const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;

const perFrame = elapsedMs / FRAMES;
const fps = 1000 / perFrame;

console.log(`frames        ${FRAMES}`);
console.log(`total         ${elapsedMs.toFixed(1)} ms`);
console.log(`per frame     ${perFrame.toFixed(3)} ms`);
console.log(`throughput    ${fps.toFixed(0)} fps`);
console.log(`realtime      ${(fps / 60.0988).toFixed(1)}x`);
