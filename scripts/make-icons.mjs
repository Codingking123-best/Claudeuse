// Rasterises the app icon to PNG at the sizes the manifest asks for.
//
// The icon is simple enough to draw analytically (rounded rectangles and
// circles), so we render it per-pixel with 3x3 supersampling and write the
// PNGs directly — no image library, no build step for anyone cloning the repo.
//
//   node scripts/make-icons.mjs

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { encodePNG } from './png.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = join(ROOT, 'icons');

const COLORS = {
  bg: [0x0d, 0x0f, 0x14],
  line: [0x2a, 0x31, 0x40],
  accent: [0xe5, 0x48, 0x4d],
  slate: [0x39, 0x43, 0x5a],
};

// Geometry in the 512x512 design space used by icon.svg.
function shapesFor(maskable) {
  // Maskable icons must keep their content inside the safe zone (the inner
  // 80% circle), so the whole design is scaled down and re-centred.
  const s = maskable ? 0.76 : 1;
  const o = (512 - 512 * s) / 2;
  const m = (x) => x * s + o;

  const shapes = [];

  if (!maskable) {
    shapes.push({ type: 'roundedRectOutline', x: m(28), y: m(28), w: 456 * s, h: 456 * s, r: 90 * s, width: 8 * s, color: COLORS.line });
  }

  shapes.push(
    { type: 'roundedRect', x: m(112), y: m(176), w: 52 * s, h: 160 * s, r: 14 * s, color: COLORS.accent },
    { type: 'roundedRect', x: m(58), y: m(230), w: 160 * s, h: 52 * s, r: 14 * s, color: COLORS.accent },
    { type: 'circle', cx: m(138), cy: m(256), r: 16 * s, color: COLORS.bg },
    { type: 'circle', cx: m(330), cy: m(300), r: 44 * s, color: COLORS.accent },
    { type: 'circle', cx: m(418), cy: m(238), r: 44 * s, color: COLORS.accent },
    { type: 'roundedRect', x: m(212), y: m(352), w: 72 * s, h: 24 * s, r: 12 * s, color: COLORS.slate },
    { type: 'roundedRect', x: m(300), y: m(352), w: 72 * s, h: 24 * s, r: 12 * s, color: COLORS.slate },
  );

  return shapes;
}

function insideRoundedRect(x, y, s) {
  const { x: rx, y: ry, w, h, r } = s;
  if (x < rx || x > rx + w || y < ry || y > ry + h) return false;
  const cx = Math.min(Math.max(x, rx + r), rx + w - r);
  const cy = Math.min(Math.max(y, ry + r), ry + h - r);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

function sampleColor(x, y, shapes, background) {
  let color = background;
  for (const shape of shapes) {
    switch (shape.type) {
      case 'roundedRect':
        if (insideRoundedRect(x, y, shape)) color = shape.color;
        break;
      case 'roundedRectOutline': {
        const outer = insideRoundedRect(x, y, shape);
        const inner = insideRoundedRect(x, y, {
          x: shape.x + shape.width, y: shape.y + shape.width,
          w: shape.w - shape.width * 2, h: shape.h - shape.width * 2,
          r: Math.max(0, shape.r - shape.width),
        });
        if (outer && !inner) color = shape.color;
        break;
      }
      case 'circle':
        if ((x - shape.cx) ** 2 + (y - shape.cy) ** 2 <= shape.r * shape.r) color = shape.color;
        break;
    }
  }
  return color;
}

function render(size, { maskable = false } = {}) {
  const shapes = shapesFor(maskable);
  const scale = 512 / size;
  const samples = 3;
  const pixels = Buffer.alloc(size * size * 4);

  // The rounded-square silhouette of a normal icon; maskable icons fill the
  // whole square and let the platform apply its own mask.
  const outline = { x: 0, y: 0, w: 512, h: 512, r: maskable ? 0 : 112 };

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let r = 0, g = 0, b = 0, a = 0;

      for (let sy = 0; sy < samples; sy++) {
        for (let sx = 0; sx < samples; sx++) {
          const x = (px + (sx + 0.5) / samples) * scale;
          const y = (py + (sy + 0.5) / samples) * scale;

          if (!maskable && !insideRoundedRect(x, y, outline)) continue;

          const color = sampleColor(x, y, shapes, COLORS.bg);
          r += color[0]; g += color[1]; b += color[2]; a += 255;
        }
      }

      const total = samples * samples;
      const index = (py * size + px) * 4;
      // Premultiplied averaging keeps the rounded edge from fringing.
      pixels[index] = a === 0 ? 0 : Math.round(r / total * (total * 255 / a));
      pixels[index + 1] = a === 0 ? 0 : Math.round(g / total * (total * 255 / a));
      pixels[index + 2] = a === 0 ? 0 : Math.round(b / total * (total * 255 / a));
      pixels[index + 3] = Math.round(a / total);
    }
  }

  return pixels;
}

const TARGETS = [
  { file: 'icon-180.png', size: 180 },
  { file: 'icon-192.png', size: 192 },
  { file: 'icon-512.png', size: 512 },
  { file: 'icon-512-maskable.png', size: 512, maskable: true },
];

mkdirSync(OUT_DIR, { recursive: true });

for (const target of TARGETS) {
  const pixels = render(target.size, { maskable: target.maskable });
  const png = encodePNG(pixels, target.size, target.size);
  writeFileSync(join(OUT_DIR, target.file), png);
  console.log(`wrote icons/${target.file} (${target.size}x${target.size}, ${png.length} bytes)`);
}
