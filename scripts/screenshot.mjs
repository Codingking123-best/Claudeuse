// Runs a ROM headlessly and writes a PNG of the resulting frame. Handy for
// eyeballing rendering changes without a browser.
//
//   node scripts/screenshot.mjs demo/test-pattern.nes out.png [frames] [scale]

import { readFileSync, writeFileSync } from 'node:fs';

import { NES } from '../src/nes.js';
import { SCREEN_WIDTH, SCREEN_HEIGHT } from '../src/ppu.js';
import { buildPalette } from '../src/palette.js';
import { encodePNG } from './png.mjs';

const [romPath, outPath = 'screenshot.png', frameCount = '120', scaleArg = '2'] = process.argv.slice(2);

if (!romPath) {
  console.error('usage: node scripts/screenshot.mjs <rom.nes> [out.png] [frames] [scale]');
  process.exit(1);
}

const frames = Number(frameCount);
const scale = Math.max(1, Number(scaleArg));

const nes = new NES();
nes.loadROM(new Uint8Array(readFileSync(romPath)));
for (let i = 0; i < frames; i++) nes.runFrame();

const palette = buildPalette('default');
const base = nes.frameEmphasis << 6;
const width = SCREEN_WIDTH * scale;
const height = SCREEN_HEIGHT * scale;
const pixels = Buffer.alloc(width * height * 4);

for (let y = 0; y < height; y++) {
  for (let x = 0; x < width; x++) {
    const index = Math.floor(y / scale) * SCREEN_WIDTH + Math.floor(x / scale);
    // The palette entries are packed 0xAABBGGRR, matching an RGBA byte order.
    const abgr = palette[base | nes.frameBuffer[index]];
    const offset = (y * width + x) * 4;
    pixels[offset] = abgr & 0xff;
    pixels[offset + 1] = (abgr >> 8) & 0xff;
    pixels[offset + 2] = (abgr >> 16) & 0xff;
    pixels[offset + 3] = 0xff;
  }
}

writeFileSync(outPath, encodePNG(pixels, width, height));
console.log(`${romPath}: ${frames} frames -> ${outPath} (${width}x${height})`);
