// Builds demo/test-pattern.nes — an original homebrew ROM used as the
// emulator's built-in demo and as the fixture for the browser smoke test.
//
// It exercises the parts of the machine that are easiest to get subtly wrong:
// four background palettes selected through the attribute table, an 8x8 font,
// hardware sprites with per-sprite palettes, a sprite-zero-hit raster split
// with a mid-frame scroll write, NMI-driven animation and OAM DMA.
//
//   node scripts/make-demo-rom.mjs

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Assembler, buildRom } from '../tests/helpers.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ORIGIN = 0xc000;

// ---------------------------------------------------------------- CHR data

// A compact 8x8 font covering ASCII $20-$5F, so a tile index is just the
// character code. '#' is on, anything else is off.
const FONT = {
  ' ': ['........', '........', '........', '........', '........', '........', '........', '........'],
  '!': ['...##...', '...##...', '...##...', '...##...', '...##...', '........', '...##...', '........'],
  '-': ['........', '........', '........', '.######.', '........', '........', '........', '........'],
  '.': ['........', '........', '........', '........', '........', '........', '...##...', '........'],
  '/': ['......##', '.....##.', '....##..', '...##...', '..##....', '.##.....', '##......', '........'],
  '0': ['.####...', '##..##..', '##..##..', '##..##..', '##..##..', '##..##..', '.####...', '........'],
  '1': ['..##....', '.###....', '..##....', '..##....', '..##....', '..##....', '.####...', '........'],
  '2': ['.####...', '##..##..', '....##..', '..###...', '.##.....', '##......', '######..', '........'],
  '3': ['.####...', '##..##..', '....##..', '..###...', '....##..', '##..##..', '.####...', '........'],
  '4': ['...###..', '..####..', '.##.##..', '##..##..', '######..', '....##..', '....##..', '........'],
  '5': ['######..', '##......', '#####...', '....##..', '....##..', '##..##..', '.####...', '........'],
  '6': ['..###...', '.##.....', '##......', '#####...', '##..##..', '##..##..', '.####...', '........'],
  '7': ['######..', '....##..', '...##...', '..##....', '.##.....', '.##.....', '.##.....', '........'],
  '8': ['.####...', '##..##..', '##..##..', '.####...', '##..##..', '##..##..', '.####...', '........'],
  '9': ['.####...', '##..##..', '##..##..', '.#####..', '....##..', '...##...', '.###....', '........'],
  ':': ['........', '...##...', '...##...', '........', '...##...', '...##...', '........', '........'],
  'A': ['..###...', '.##.##..', '##...##.', '##...##.', '#######.', '##...##.', '##...##.', '........'],
  'B': ['######..', '##...##.', '##...##.', '######..', '##...##.', '##...##.', '######..', '........'],
  'C': ['..####..', '.##..##.', '##......', '##......', '##......', '.##..##.', '..####..', '........'],
  'D': ['#####...', '##..##..', '##...##.', '##...##.', '##...##.', '##..##..', '#####...', '........'],
  'E': ['#######.', '##......', '##......', '#####...', '##......', '##......', '#######.', '........'],
  'F': ['#######.', '##......', '##......', '#####...', '##......', '##......', '##......', '........'],
  'G': ['..####..', '.##..##.', '##......', '##..###.', '##...##.', '.##..##.', '..####..', '........'],
  'H': ['##...##.', '##...##.', '##...##.', '#######.', '##...##.', '##...##.', '##...##.', '........'],
  'I': ['.#####..', '...##...', '...##...', '...##...', '...##...', '...##...', '.#####..', '........'],
  'J': ['...####.', '.....##.', '.....##.', '.....##.', '##...##.', '##...##.', '.#####..', '........'],
  'K': ['##...##.', '##..##..', '##.##...', '####....', '##.##...', '##..##..', '##...##.', '........'],
  'L': ['##......', '##......', '##......', '##......', '##......', '##......', '#######.', '........'],
  'M': ['##...##.', '###.###.', '#######.', '##.#.##.', '##...##.', '##...##.', '##...##.', '........'],
  'N': ['##...##.', '###..##.', '####.##.', '##.####.', '##..###.', '##...##.', '##...##.', '........'],
  'O': ['..###...', '.##.##..', '##...##.', '##...##.', '##...##.', '.##.##..', '..###...', '........'],
  'P': ['######..', '##...##.', '##...##.', '######..', '##......', '##......', '##......', '........'],
  'Q': ['..###...', '.##.##..', '##...##.', '##...##.', '##.###..', '.##.##..', '..####..', '........'],
  'R': ['######..', '##...##.', '##...##.', '######..', '##.##...', '##..##..', '##...##.', '........'],
  'S': ['..####..', '.##..##.', '.##.....', '..###...', '....##..', '.##..##.', '..####..', '........'],
  'T': ['#######.', '...##...', '...##...', '...##...', '...##...', '...##...', '...##...', '........'],
  'U': ['##...##.', '##...##.', '##...##.', '##...##.', '##...##.', '##...##.', '.#####..', '........'],
  'V': ['##...##.', '##...##.', '##...##.', '##...##.', '.##.##..', '..###...', '...#....', '........'],
  'W': ['##...##.', '##...##.', '##...##.', '##.#.##.', '#######.', '###.###.', '##...##.', '........'],
  'X': ['##...##.', '.##.##..', '..###...', '...#....', '..###...', '.##.##..', '##...##.', '........'],
  'Y': ['##...##.', '.##.##..', '..###...', '...##...', '...##...', '...##...', '...##...', '........'],
  'Z': ['#######.', '.....##.', '....##..', '...##...', '..##....', '.##.....', '#######.', '........'],
};

/** Encode one 8x8 tile from a per-pixel colour function into 16 CHR bytes. */
function encodeTile(colorAt) {
  const bytes = new Uint8Array(16);
  for (let y = 0; y < 8; y++) {
    let lo = 0;
    let hi = 0;
    for (let x = 0; x < 8; x++) {
      const color = colorAt(x, y) & 3;
      if (color & 1) lo |= 0x80 >> x;
      if (color & 2) hi |= 0x80 >> x;
    }
    bytes[y] = lo;
    bytes[y + 8] = hi;
  }
  return bytes;
}

function buildChr() {
  const chr = new Uint8Array(0x2000);
  const put = (table, index, bytes) => chr.set(bytes, table * 0x1000 + index * 16);

  // ---- Pattern table 0: background ----

  put(0, 0x01, encodeTile(() => 1));
  put(0, 0x02, encodeTile(() => 2));
  put(0, 0x03, encodeTile(() => 3));
  // Checkerboard, diagonal stripes, a 50% dither and a vertical ramp.
  put(0, 0x04, encodeTile((x, y) => (((x >> 1) + (y >> 1)) & 1 ? 1 : 2)));
  put(0, 0x05, encodeTile((x, y) => (((x + y) >> 1) % 3) + 1));
  put(0, 0x06, encodeTile((x, y) => ((x + y) & 1 ? 3 : 1)));
  put(0, 0x07, encodeTile((x, y) => (y >> 1) % 3 + 1));
  // A framed box, useful for spotting off-by-one scrolling.
  put(0, 0x08, encodeTile((x, y) => (x === 0 || y === 0 || x === 7 || y === 7 ? 3 : 0)));

  for (const [character, rows] of Object.entries(FONT)) {
    const code = character.charCodeAt(0);
    put(0, code, encodeTile((x, y) => (rows[y][x] === '#' ? 1 : 0)));
  }

  // ---- Pattern table 1: sprites ----

  put(1, 0x01, encodeTile(() => 1));                    // solid, for sprite 0

  const inCircle = (x, y, r) => {
    const dx = x - 3.5;
    const dy = y - 3.5;
    return dx * dx + dy * dy <= r * r;
  };
  put(1, 0x10, encodeTile((x, y) => (inCircle(x, y, 3.6) ? (inCircle(x, y, 2) ? 2 : 1) : 0)));
  put(1, 0x11, encodeTile((x, y) => (inCircle(x, y, 3.6) && !inCircle(x, y, 2.2) ? 3 : 0)));
  put(1, 0x12, encodeTile((x, y) => (Math.abs(x - 3.5) + Math.abs(y - 3.5) <= 3.5 ? 2 : 0)));
  put(1, 0x13, encodeTile((x, y) => {
    const dx = Math.abs(x - 3.5);
    const dy = Math.abs(y - 3.5);
    return dx < 1 || dy < 1 || Math.abs(dx - dy) < 1 ? 3 : 0;
  }));

  return chr;
}

// ------------------------------------------------------------ screen data

const WIDTH = 32;
const HEIGHT = 30;

class Screen {
  constructor() {
    this.tiles = new Uint8Array(WIDTH * HEIGHT);
    this.palettes = new Uint8Array(WIDTH * HEIGHT);
  }

  set(x, y, tile, palette = 0) {
    if (x < 0 || x >= WIDTH || y < 0 || y >= HEIGHT) return;
    this.tiles[y * WIDTH + x] = tile;
    this.palettes[y * WIDTH + x] = palette;
  }

  text(x, y, string, palette = 0) {
    for (let i = 0; i < string.length; i++) {
      this.set(x + i, y, string.charCodeAt(i), palette);
    }
  }

  centered(y, string, palette = 0) {
    this.text(Math.floor((WIDTH - string.length) / 2), y, string, palette);
  }

  fill(x, y, w, h, tile, palette = 0) {
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) this.set(x + dx, y + dy, tile, palette);
    }
  }

  /**
   * Pack into the 960-byte nametable plus its 64-byte attribute table. Each
   * attribute byte holds four palette numbers, one per 16x16 pixel quadrant of
   * a 32x32 pixel block.
   */
  encode() {
    const out = new Uint8Array(0x400);
    out.set(this.tiles, 0);

    for (let block = 0; block < 64; block++) {
      const bx = (block % 8) * 4;
      const by = Math.floor(block / 8) * 4;

      // Sample the top-left tile of each quadrant.
      const quadrant = (qx, qy) => {
        const x = bx + qx * 2;
        const y = by + qy * 2;
        if (y >= HEIGHT) return 0;
        return this.palettes[y * WIDTH + x] & 3;
      };

      out[960 + block] =
        quadrant(0, 0) | (quadrant(1, 0) << 2) | (quadrant(0, 1) << 4) | (quadrant(1, 1) << 6);
    }

    return out;
  }
}

function buildScreen() {
  const screen = new Screen();

  screen.centered(2, 'NES MOBILE', 0);
  screen.centered(4, 'TEST PATTERN', 3);

  // Eight colour bars, cycling through all four background palettes.
  for (let bar = 0; bar < 8; bar++) {
    screen.fill(bar * 4, 7, 4, 3, 0x01 + (bar % 3), bar % 4);
  }

  // Pattern showcase: four 8x2 blocks, one per pattern, one per palette.
  const patterns = [0x04, 0x05, 0x06, 0x07];
  for (let i = 0; i < 4; i++) {
    screen.fill(i * 8, 11, 8, 3, patterns[i], i);
  }

  screen.centered(  15, 'SPRITE ZERO SPLIT BELOW', 0);

  // Row 16 is the opaque bar that sprite zero overlaps.
  screen.fill(0, 16, WIDTH, 1, 0x01, 1);

  // Everything from here down is moved by the mid-frame scroll write.
  screen.fill(0, 17, WIDTH, 13, 0x00, 0);
  screen.text(0, 19, 'SCROLLING SPLIT '.repeat(2), 2);
  screen.fill(0, 21, WIDTH, 2, 0x06, 3);
  screen.text(0, 24, '0123456789 ABCDEFGHIJKLMNOPQRSTU', 0);
  screen.fill(0, 26, WIDTH, 2, 0x04, 1);
  screen.text(0, 28, 'HOMEBREW DEMO - NO ROM NEEDED', 3);

  return screen.encode();
}

const PALETTE = new Uint8Array([
  // Background
  0x0f, 0x30, 0x10, 0x00,
  0x0f, 0x16, 0x27, 0x28,
  0x0f, 0x1a, 0x2a, 0x3a,
  0x0f, 0x12, 0x22, 0x32,
  // Sprites
  0x0f, 0x30, 0x27, 0x16,
  0x0f, 0x30, 0x2a, 0x1a,
  0x0f, 0x30, 0x22, 0x12,
  0x0f, 0x30, 0x34, 0x14,
]);

function buildOam() {
  const oam = new Uint8Array(256).fill(0xff);

  // Sprite 0: an invisible marker behind the opaque bar on row 16, used to
  // trigger the raster split. Y is one less than the first scanline it covers.
  oam[0] = 16 * 8;
  oam[1] = 0x01;
  oam[2] = 0x20;        // behind the background, so it is never seen
  oam[3] = 8;

  // Eight bouncing shapes, cycling shape and palette.
  const shapes = [0x10, 0x11, 0x12, 0x13];
  for (let i = 0; i < 8; i++) {
    const base = (i + 1) * 4;
    oam[base] = 0xa0;
    oam[base + 1] = shapes[i % shapes.length];
    oam[base + 2] = i % 4;
    oam[base + 3] = 24 + i * 26;
  }

  return oam;
}

// A quarter-period sine ramp expanded to a full 64-entry cycle, amplitude 24.
const SINE = new Uint8Array(64);
for (let i = 0; i < 64; i++) {
  SINE[i] = Math.round(24 + 24 * Math.sin((i / 64) * Math.PI * 2));
}

// Colours cycled through background palette 1, entry 1.
const CYCLE = new Uint8Array([
  0x16, 0x17, 0x18, 0x19, 0x1a, 0x1b, 0x1c, 0x1b,
  0x1a, 0x19, 0x18, 0x17, 0x16, 0x15, 0x14, 0x15,
]);

// ----------------------------------------------------------------- program

// Zero page usage.
const FRAME = 0x10;
const TEMP = 0x11;
const OAM_INDEX = 0x12;
const SCROLL = 0x13;

function assemble(labels) {
  const a = new Assembler(ORIGIN);
  const at = (name) => labels[name] || 0;

  // ---- Reset ----
  a.op('SEI');
  a.op('CLD');
  a.op('LDX', 'IMM', 0xff);
  a.op('TXS');
  a.op('LDA', 'IMM', 0x00);
  a.op('STA', 'ABS', 0x2000);
  a.op('STA', 'ABS', 0x2001);
  a.op('STA', 'ABS', 0x4015);       // silence the APU
  a.op('LDA', 'IMM', 0x40);
  a.op('STA', 'ABS', 0x4017);       // no frame IRQ

  a.label('wait1'); a.op('LDA', 'ABS', 0x2002); a.op('BPL', 'REL', 'wait1');

  // Clear zero page while the PPU warms up.
  a.op('LDA', 'IMM', 0x00);
  a.op('TAX');
  a.label('clear');
  a.op('STA', 'ZPX', 0x00);
  a.op('INX');
  a.op('BNE', 'REL', 'clear');

  a.label('wait2'); a.op('LDA', 'ABS', 0x2002); a.op('BPL', 'REL', 'wait2');

  // ---- Palette ----
  a.op('LDA', 'ABS', 0x2002);
  a.op('LDA', 'IMM', 0x3f); a.op('STA', 'ABS', 0x2006);
  a.op('LDA', 'IMM', 0x00); a.op('STA', 'ABS', 0x2006);
  a.op('LDX', 'IMM', 0x00);
  a.label('palLoop');
  a.op('LDA', 'ABX', at('palData'));
  a.op('STA', 'ABS', 0x2007);
  a.op('INX');
  a.op('CPX', 'IMM', 32);
  a.op('BNE', 'REL', 'palLoop');

  // ---- Nametable + attributes: 1024 bytes through a zero-page pointer ----
  a.op('LDA', 'IMM', 0x20); a.op('STA', 'ABS', 0x2006);
  a.op('LDA', 'IMM', 0x00); a.op('STA', 'ABS', 0x2006);
  a.op('LDA', 'IMM', at('screenData') & 0xff); a.op('STA', 'ZP0', 0x00);
  a.op('LDA', 'IMM', (at('screenData') >> 8) & 0xff); a.op('STA', 'ZP0', 0x01);
  a.op('LDX', 'IMM', 4);
  a.op('LDY', 'IMM', 0);
  a.label('ntLoop');
  a.op('LDA', 'IZY', 0x00);
  a.op('STA', 'ABS', 0x2007);
  a.op('INY');
  a.op('BNE', 'REL', 'ntLoop');
  a.op('INC', 'ZP0', 0x01);
  a.op('DEX');
  a.op('BNE', 'REL', 'ntLoop');

  // ---- OAM shadow at $0200 ----
  a.op('LDX', 'IMM', 0x00);
  a.label('oamLoop');
  a.op('LDA', 'ABX', at('oamData'));
  a.op('STA', 'ABX', 0x0200);
  a.op('INX');
  a.op('BNE', 'REL', 'oamLoop');

  a.op('LDA', 'IMM', 0x00);
  a.op('STA', 'ZP0', FRAME);
  a.op('STA', 'ZP0', SCROLL);

  // ---- Enable rendering: NMI on, sprites from pattern table 1 ----
  a.op('LDA', 'IMM', 0x88); a.op('STA', 'ABS', 0x2000);
  a.op('LDA', 'IMM', 0x1e); a.op('STA', 'ABS', 0x2001);

  // ---- Main loop: the sprite-zero raster split ----
  a.label('forever');
  // Wait for the hit flag to clear at the top of the frame...
  a.label('waitClear');
  a.op('BIT', 'ABS', 0x2002);
  a.op('BVS', 'REL', 'waitClear');
  // ...then for sprite zero to be hit on the bar.
  a.label('waitHit');
  a.op('BIT', 'ABS', 0x2002);
  a.op('BVC', 'REL', 'waitHit');
  // Mid-frame X scroll write: takes effect from the next scanline down.
  a.op('LDA', 'ZP0', SCROLL);
  a.op('STA', 'ABS', 0x2005);
  a.op('LDA', 'IMM', 0x00);
  a.op('STA', 'ABS', 0x2005);
  a.op('JMP', 'ABS', 'forever');

  // ---- NMI: DMA, animation, palette cycling, scroll reset ----
  a.label('nmi');
  a.op('PHA');
  a.op('TXA'); a.op('PHA');
  a.op('TYA'); a.op('PHA');

  a.op('LDA', 'ABS', 0x2002);       // acknowledge and reset the write latch
  a.op('LDA', 'IMM', 0x02);
  a.op('STA', 'ABS', 0x4014);       // OAM DMA from $0200

  a.op('INC', 'ZP0', FRAME);

  // Bounce the eight shapes on a sine, phase-shifted per sprite.
  a.op('LDA', 'IMM', 0x04);
  a.op('STA', 'ZP0', OAM_INDEX);
  a.label('animLoop');
  a.op('LDA', 'ZP0', OAM_INDEX);
  a.op('ASL', 'ACC');               // sprite index * 8 == OAM offset * 2
  a.op('CLC');
  a.op('ADC', 'ZP0', FRAME);
  a.op('AND', 'IMM', 0x3f);
  a.op('TAY');
  a.op('LDA', 'ABY', at('sineData'));
  a.op('CLC');
  a.op('ADC', 'IMM', 0x96);         // baseline Y
  a.op('LDX', 'ZP0', OAM_INDEX);
  a.op('STA', 'ABX', 0x0200);
  a.op('LDA', 'ZP0', OAM_INDEX);
  a.op('CLC');
  a.op('ADC', 'IMM', 0x04);
  a.op('STA', 'ZP0', OAM_INDEX);
  a.op('CMP', 'IMM', 0x24);         // eight sprites, starting at index 1
  a.op('BNE', 'REL', 'animLoop');

  // Cycle one background palette entry every eight frames.
  a.op('LDA', 'ZP0', FRAME);
  a.op('LSR', 'ACC'); a.op('LSR', 'ACC'); a.op('LSR', 'ACC');
  a.op('AND', 'IMM', 0x0f);
  a.op('TAY');
  a.op('LDA', 'ABY', at('cycleData'));
  a.op('STA', 'ZP0', TEMP);
  a.op('LDA', 'ABS', 0x2002);
  a.op('LDA', 'IMM', 0x3f); a.op('STA', 'ABS', 0x2006);
  a.op('LDA', 'IMM', 0x05); a.op('STA', 'ABS', 0x2006);
  a.op('LDA', 'ZP0', TEMP); a.op('STA', 'ABS', 0x2007);

  // Advance the split scroll.
  a.op('INC', 'ZP0', SCROLL);

  // Reset the scroll for the top of the frame. This has to come last, and the
  // $2000 write is not optional: the $2006 writes above left the nametable
  // select bits of the internal address latch pointing at $2C00, and only a
  // PPUCTRL write puts them back.
  a.op('LDA', 'ABS', 0x2002);
  a.op('LDA', 'IMM', 0x88);
  a.op('STA', 'ABS', 0x2000);
  a.op('LDA', 'IMM', 0x00);
  a.op('STA', 'ABS', 0x2005);
  a.op('STA', 'ABS', 0x2005);

  a.op('PLA'); a.op('TAY');
  a.op('PLA'); a.op('TAX');
  a.op('PLA');
  a.op('RTI');

  a.label('irq');
  a.op('RTI');

  // ---- Data ----
  a.label('palData'); a.byte(...PALETTE);
  a.label('sineData'); a.byte(...SINE);
  a.label('cycleData'); a.byte(...CYCLE);
  a.label('oamData'); a.byte(...buildOam());

  // The nametable copy walks a page at a time, so it must start page-aligned.
  while ((ORIGIN + a.bytes.length) & 0xff) a.byte(0);
  a.label('screenData'); a.byte(...buildScreen());

  return a;
}

// Two passes: the first discovers label addresses for the immediate-mode
// pointer setup, the second emits the real values. Instruction sizes do not
// depend on the values, so the layout is identical in both.
const first = assemble({});
const labels = Object.fromEntries(first.labels);
const program = assemble(labels);

for (const [name, address] of program.labels) {
  if (labels[name] !== address) {
    throw new Error(`label ${name} moved between passes: ${labels[name]} -> ${address}`);
  }
}

const rom = buildRom({
  code: program.assemble(),
  origin: ORIGIN,
  mapper: 0,
  prgBanks: 1,
  chrBanks: 1,
  chr: buildChr(),
  mirroring: 0,                 // horizontal, so the split scroll wraps
  reset: ORIGIN,
  nmi: program.labels.get('nmi'),
  irq: program.labels.get('irq'),
});

mkdirSync(join(ROOT, 'demo'), { recursive: true });
writeFileSync(join(ROOT, 'demo', 'test-pattern.nes'), rom);
console.log(`wrote demo/test-pattern.nes (${rom.length} bytes)`);
