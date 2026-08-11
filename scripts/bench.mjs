// Measures whole-system throughput: CPU, display, sound, DMA and timers all
// running, which is what actually has to hold 59.73 frames per second.
//
//   node scripts/bench.mjs [frames]

import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { GBA, FRAME_RATE } from '../src/gba.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DEMO = join(ROOT, 'demo', 'test-pattern.gba');
const FRAMES = Number(process.argv[2] || 900);

if (!existsSync(DEMO)) {
  console.error('demo/test-pattern.gba is missing; run scripts/make-demo-rom.mjs first');
  process.exit(1);
}

const rom = new Uint8Array(readFileSync(DEMO));

function benchmark(label, configure) {
  const gba = new GBA();
  gba.apu.setSampleRate(48000);
  gba.loadROM(rom);
  configure(gba);

  // Warm up so the JIT has compiled the hot paths before measuring.
  for (let i = 0; i < 120; i++) {
    gba.runFrame();
    gba.apu.clearBuffer();
  }

  const start = process.hrtime.bigint();
  for (let i = 0; i < FRAMES; i++) {
    gba.runFrame();
    gba.apu.clearBuffer();
  }
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;

  const perFrame = elapsedMs / FRAMES;
  const fps = 1000 / perFrame;
  console.log(
    `${label.padEnd(22)} ${perFrame.toFixed(2).padStart(6)} ms/frame` +
    `   ${fps.toFixed(0).padStart(5)} fps   ${(fps / FRAME_RATE).toFixed(1)}x realtime`
  );
  return fps;
}

console.log(`${FRAMES} frames each\n`);

// The demo as it stands: a mode 3 bitmap plus eight sprites.
benchmark('demo ROM', () => {});

// A heavier load: every sprite slot in use, so sprite evaluation and the
// per-pixel compositing path are as busy as the hardware allows.
benchmark('128 sprites', (gba) => {
  const oam = gba.memory.oam;
  for (let i = 0; i < 128; i++) {
    const base = i * 8;
    // Spread them down the screen so many share each scanline.
    oam[base] = (i * 5) % 160;
    oam[base + 1] = 0x40;                    // 16x16, 4bpp
    oam[base + 2] = (i * 13) % 240;
    oam[base + 3] = 0x40;                    // size 1
    oam[base + 4] = 0x00;
    oam[base + 5] = 0x02;                    // tile 512
  }
});

// Blending on top of everything, which forces the two-layer search in the
// compositor for every pixel.
benchmark('sprites + blending', (gba) => {
  const oam = gba.memory.oam;
  for (let i = 0; i < 128; i++) {
    const base = i * 8;
    oam[base] = (i * 5) % 160;
    oam[base + 1] = 0x40;
    oam[base + 2] = (i * 13) % 240;
    oam[base + 3] = 0x40;
    oam[base + 4] = 0x00;
    oam[base + 5] = 0x02;
  }
  gba.io.write16(0x04000050, (1 << 6) | 0x0014);   // alpha blend, BG2 + OBJ
  gba.io.write16(0x04000052, (8 << 8) | 8);
});

console.log();
console.log(`full speed is ${FRAME_RATE.toFixed(2)} fps`);
