// NES (2C02) master palette plus the eight colour-emphasis variants.
//
// The PPU emits a 6-bit index (0..63). The three emphasis bits in PPUMASK
// attenuate the colour channels that are *not* emphasised, so the practical
// result is eight distinct 64-entry palettes. We precompute all of them and
// index with `(emphasis << 6) | colourIndex`.

const BASE = [
  0x666666, 0x002a88, 0x1412a7, 0x3b00a4, 0x5c007e, 0x6e0040, 0x6c0600, 0x561d00,
  0x333500, 0x0b4800, 0x005200, 0x004f08, 0x00404d, 0x000000, 0x000000, 0x000000,
  0xadadad, 0x155fd9, 0x4240ff, 0x7527fe, 0xa01acc, 0xb71e7b, 0xb53120, 0x994e00,
  0x6b6d00, 0x388700, 0x0c9300, 0x008f32, 0x007c8d, 0x000000, 0x000000, 0x000000,
  0xfffeff, 0x64b0ff, 0x9290ff, 0xc676ff, 0xf36aff, 0xfe6ecc, 0xfe8170, 0xea9e22,
  0xbcbe00, 0x88d800, 0x5ce430, 0x45e082, 0x48cdde, 0x4f4f4f, 0x000000, 0x000000,
  0xfffeff, 0xc0dfff, 0xd3d2ff, 0xe8c8ff, 0xfbc2ff, 0xfec4ea, 0xfeccc5, 0xf7d8a5,
  0xe4e594, 0xcfef96, 0xbdf4ab, 0xb3f3cc, 0xb5ebf2, 0xb8b8b8, 0x000000, 0x000000,
];

// Alternate palettes users can pick from in settings. Values are multipliers
// applied per channel plus a gamma tweak, which is enough to approximate the
// look of the common CRT/composite palettes without shipping 4 more tables.
export const PALETTE_PRESETS = {
  default: { name: 'Default', r: 1, g: 1, b: 1, gamma: 1 },
  warm: { name: 'Warm CRT', r: 1.06, g: 0.98, b: 0.88, gamma: 1.05 },
  cool: { name: 'Cool', r: 0.92, g: 0.98, b: 1.08, gamma: 1 },
  vivid: { name: 'Vivid', r: 1.05, g: 1.05, b: 1.05, gamma: 0.85 },
  mono: { name: 'Monochrome', r: 1, g: 1, b: 1, gamma: 1, desaturate: 1 },
};

const ATTENUATION = 0.746;

function clamp255(v) {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

/**
 * Build a Uint32Array of 512 ABGR values (little-endian friendly, matching the
 * byte order of a Uint8ClampedArray-backed ImageData on all common platforms).
 */
export function buildPalette(presetKey = 'default') {
  const preset = PALETTE_PRESETS[presetKey] || PALETTE_PRESETS.default;
  const out = new Uint32Array(512);

  for (let emphasis = 0; emphasis < 8; emphasis++) {
    // Bit 0 emphasises red, bit 1 green, bit 2 blue. An emphasised channel
    // keeps its level; the other two are attenuated.
    const er = emphasis & 1, eg = emphasis & 2, eb = emphasis & 4;
    for (let i = 0; i < 64; i++) {
      const rgb = BASE[i];
      let r = (rgb >> 16) & 0xff;
      let g = (rgb >> 8) & 0xff;
      let b = rgb & 0xff;

      if (emphasis !== 0) {
        if (!er) r *= ATTENUATION;
        if (!eg) g *= ATTENUATION;
        if (!eb) b *= ATTENUATION;
      }

      if (preset.desaturate) {
        const l = 0.299 * r + 0.587 * g + 0.114 * b;
        r = r + (l - r) * preset.desaturate;
        g = g + (l - g) * preset.desaturate;
        b = b + (l - b) * preset.desaturate;
      }

      r *= preset.r;
      g *= preset.g;
      b *= preset.b;

      if (preset.gamma !== 1) {
        r = 255 * Math.pow(r / 255, preset.gamma);
        g = 255 * Math.pow(g / 255, preset.gamma);
        b = 255 * Math.pow(b / 255, preset.gamma);
      }

      // 0xAABBGGRR
      out[(emphasis << 6) | i] =
        0xff000000 | (clamp255(b) << 16) | (clamp255(g) << 8) | clamp255(r);
    }
  }

  return out;
}
