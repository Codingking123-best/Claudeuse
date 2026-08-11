// Runs a ROM headlessly and writes a PNG of the resulting frame.
//
//   node scripts/screenshot.mjs demo/test-pattern.gba out.png [frames] [scale]

import { readFileSync, writeFileSync } from 'node:fs';

import { GBA, SCREEN_WIDTH, SCREEN_HEIGHT } from '../src/gba.js';
import { encodePNG } from './png.mjs';

const [romPath, outPath = 'screenshot.png', frameCount = '60', scaleArg = '2'] =
  process.argv.slice(2);

if (!romPath) {
  console.error('usage: node scripts/screenshot.mjs <rom.gba> [out.png] [frames] [scale]');
  process.exit(1);
}

const frames = Number(frameCount);
const scale = Math.max(1, Number(scaleArg));

const gba = new GBA();
const header = gba.loadROM(new Uint8Array(readFileSync(romPath)));
for (let i = 0; i < frames; i++) gba.runFrame();

const width = SCREEN_WIDTH * scale;
const height = SCREEN_HEIGHT * scale;
const pixels = Buffer.alloc(width * height * 4);
const source = gba.framebuffer;

for (let y = 0; y < height; y++) {
  for (let x = 0; x < width; x++) {
    // The framebuffer is already packed 0xAABBGGRR, matching RGBA byte order.
    const value = source[Math.floor(y / scale) * SCREEN_WIDTH + Math.floor(x / scale)];
    const offset = (y * width + x) * 4;
    pixels[offset] = value & 0xff;
    pixels[offset + 1] = (value >> 8) & 0xff;
    pixels[offset + 2] = (value >> 16) & 0xff;
    pixels[offset + 3] = 0xff;
  }
}

writeFileSync(outPath, encodePNG(pixels, width, height));
console.log(`${header.title || romPath}: ${frames} frames -> ${outPath} (${width}x${height})`);
console.log(`  save type: ${header.saveType}`);
