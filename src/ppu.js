// The GBA display controller.
//
// Six video modes: 0-2 are tile based (with a mix of scrolling and affine
// backgrounds), 3-5 are bitmaps. On top of that sit 128 sprites, two
// rectangular windows plus an object window, mosaic, and an alpha/brightness
// blending unit.
//
// Rendering is per scanline. Each enabled layer produces a 240-entry line of
// 15-bit colours, then a compositing pass resolves priority, applies the
// windows and runs the blend.

export const SCREEN_WIDTH = 240;
export const SCREEN_HEIGHT = 160;

// A scanline is 308 dots of four cycles each; 228 lines make a frame.
const CYCLES_PER_DOT = 4;
const DOTS_VISIBLE = 240;
const DOTS_PER_LINE = 308;
const CYCLES_PER_LINE = DOTS_PER_LINE * CYCLES_PER_DOT;   // 1232
const LINES_TOTAL = 228;

// Layer identifiers used while compositing.
const LAYER_BG0 = 0;
const LAYER_OBJ = 4;
const LAYER_BACKDROP = 5;

// Bit 15 marks an entry in a line buffer as opaque; bits 0-14 are the colour.
const OPAQUE = 0x8000;

// Sprite dimensions indexed by [shape][size].
const OBJ_SIZES = [
  [[8, 8], [16, 16], [32, 32], [64, 64]],     // square
  [[16, 8], [32, 8], [32, 16], [64, 32]],     // wide
  [[8, 16], [8, 32], [16, 32], [32, 64]],     // tall
];

/** Expand 15-bit BGR to 32-bit RGBA once, so rendering never converts. */
function buildColourTable() {
  const table = new Uint32Array(0x8000);
  for (let value = 0; value < 0x8000; value++) {
    const r = value & 0x1f;
    const g = (value >> 5) & 0x1f;
    const b = (value >> 10) & 0x1f;
    // Scale 5 bits to 8 by replicating the high bits.
    const r8 = (r << 3) | (r >> 2);
    const g8 = (g << 3) | (g >> 2);
    const b8 = (b << 3) | (b >> 2);
    table[value] = 0xff000000 | (b8 << 16) | (g8 << 8) | r8;
  }
  return table;
}

const COLOUR_TABLE = buildColourTable();

export class PPU {
  constructor(gba) {
    this.gba = gba;

    this.framebuffer = new Uint32Array(SCREEN_WIDTH * SCREEN_HEIGHT);

    // One line buffer per background plus one for sprites.
    this.bgLines = [0, 1, 2, 3].map(() => new Uint16Array(SCREEN_WIDTH));
    this.objLine = new Uint16Array(SCREEN_WIDTH);
    this.objPriority = new Uint8Array(SCREEN_WIDTH);
    this.objSemiTransparent = new Uint8Array(SCREEN_WIDTH);
    this.objWindowMask = new Uint8Array(SCREEN_WIDTH);

    this.windowMask = new Uint8Array(SCREEN_WIDTH);

    this.reset();
  }

  reset() {
    this.vcount = 0;
    this.dot = 0;
    this.cycles = 0;

    this.dispcnt = 0;
    this.dispstat = 0;
    this.frameComplete = false;

    // Affine reference points latch at the start of a frame and advance by
    // one dmx/dmy per scanline, so they need internal copies.
    this.bgx = [0, 0];
    this.bgy = [0, 0];
    this.bgxLatch = [0, 0];
    this.bgyLatch = [0, 0];

    this.framebuffer.fill(0xff000000);
  }

  get io() { return this.gba.io; }
  get vram() { return this.gba.memory.vram; }
  get palette() { return this.gba.memory.palette; }

  get mode() { return this.dispcnt & 7; }
  get forcedBlank() { return (this.dispcnt & 0x0080) !== 0; }
  get objMapping1D() { return (this.dispcnt & 0x0040) !== 0; }

  // ---- Register access ----

  writeDispCnt(value) {
    this.dispcnt = value;
    // Object tiles start higher in the bitmap modes, and the memory bus needs
    // to know where that boundary is to handle byte writes to VRAM.
    this.gba.memory.objVramBase = (value & 7) >= 3 ? 0x14000 : 0x10000;
  }

  readDispStat() {
    return this.dispstat;
  }

  writeDispStat(value) {
    // The low three bits are hardware status and cannot be written.
    this.dispstat = (this.dispstat & 0x0007) | (value & 0xff38);
  }

  writeRegister(offset, value) {
    switch (offset) {
      // BG2X / BG2Y / BG3X / BG3Y. Writing either half reloads the latch.
      case 0x028: case 0x02a: this.latchAffineX(0); break;
      case 0x02c: case 0x02e: this.latchAffineY(0); break;
      case 0x038: case 0x03a: this.latchAffineX(1); break;
      case 0x03c: case 0x03e: this.latchAffineY(1); break;
      default: break;
    }
  }

  /** BG2X/BG3X are 28-bit signed fixed point, eight fractional bits. */
  latchAffineX(index) {
    const base = index === 0 ? 0x028 : 0x038;
    const raw = this.io.regs[base >> 1] | (this.io.regs[(base + 2) >> 1] << 16);
    const value = (raw << 4) >> 4;
    this.bgxLatch[index] = value;
    this.bgx[index] = value;
  }

  latchAffineY(index) {
    const base = index === 0 ? 0x02c : 0x03c;
    const raw = this.io.regs[base >> 1] | (this.io.regs[(base + 2) >> 1] << 16);
    const value = (raw << 4) >> 4;
    this.bgyLatch[index] = value;
    this.bgy[index] = value;
  }

  // ---- Timing ----

  /** Advance the display by `cycles` system clocks. */
  step(cycles) {
    this.cycles += cycles;

    while (this.cycles >= CYCLES_PER_DOT) {
      this.cycles -= CYCLES_PER_DOT;
      this.dot++;

      if (this.dot === DOTS_VISIBLE) {
        this.enterHBlank();
      } else if (this.dot >= DOTS_PER_LINE) {
        this.dot = 0;
        this.advanceLine();
      }
    }
  }

  enterHBlank() {
    this.dispstat |= 0x0002;

    // The visible line is drawn at the start of its H-blank, which is when a
    // game's H-blank handler expects the previous line to be finished.
    if (this.vcount < SCREEN_HEIGHT) this.renderScanline();

    if (this.dispstat & 0x0010) this.gba.io.raiseInterrupt(1);
    if (this.vcount < SCREEN_HEIGHT) this.gba.dma.trigger(2);   // HBlank DMA
  }

  advanceLine() {
    this.dispstat &= ~0x0002;
    this.vcount++;

    if (this.vcount >= LINES_TOTAL) {
      this.vcount = 0;
      this.dispstat &= ~0x0001;
      // Reference points reload for the new frame.
      this.bgx[0] = this.bgxLatch[0]; this.bgy[0] = this.bgyLatch[0];
      this.bgx[1] = this.bgxLatch[1]; this.bgy[1] = this.bgyLatch[1];
    } else if (this.vcount === SCREEN_HEIGHT) {
      this.dispstat |= 0x0001;
      this.frameComplete = true;
      if (this.dispstat & 0x0008) this.gba.io.raiseInterrupt(0);
      this.gba.dma.trigger(1);   // VBlank DMA
    } else if (this.vcount < SCREEN_HEIGHT) {
      // Affine backgrounds step their reference point once per visible line.
      const io = this.io;
      this.bgx[0] += signed16(io.regs[0x022 >> 1]);
      this.bgy[0] += signed16(io.regs[0x026 >> 1]);
      this.bgx[1] += signed16(io.regs[0x032 >> 1]);
      this.bgy[1] += signed16(io.regs[0x036 >> 1]);
    }

    // The V-counter match flag and its interrupt.
    const target = (this.dispstat >> 8) & 0xff;
    if (this.vcount === target) {
      this.dispstat |= 0x0004;
      if (this.dispstat & 0x0020) this.gba.io.raiseInterrupt(2);
    } else {
      this.dispstat &= ~0x0004;
    }
  }

  // ---- Scanline rendering ----

  renderScanline() {
    const line = this.vcount;

    if (this.forcedBlank) {
      const start = line * SCREEN_WIDTH;
      this.framebuffer.fill(0xffffffff, start, start + SCREEN_WIDTH);
      return;
    }

    for (const buffer of this.bgLines) buffer.fill(0);
    this.objLine.fill(0);
    this.objWindowMask.fill(0);

    const mode = this.mode;
    switch (mode) {
      case 0:
        for (let bg = 0; bg < 4; bg++) {
          if (this.bgEnabled(bg)) this.renderTextBG(bg, line);
        }
        break;
      case 1:
        if (this.bgEnabled(0)) this.renderTextBG(0, line);
        if (this.bgEnabled(1)) this.renderTextBG(1, line);
        if (this.bgEnabled(2)) this.renderAffineBG(2, line);
        break;
      case 2:
        if (this.bgEnabled(2)) this.renderAffineBG(2, line);
        if (this.bgEnabled(3)) this.renderAffineBG(3, line);
        break;
      case 3:
        if (this.bgEnabled(2)) this.renderBitmapDirect(line, SCREEN_WIDTH, SCREEN_HEIGHT, 0);
        break;
      case 4:
        if (this.bgEnabled(2)) this.renderBitmapPaletted(line);
        break;
      case 5:
        if (this.bgEnabled(2)) {
          const frameOffset = (this.dispcnt & 0x0010) ? 0xa000 : 0;
          this.renderBitmapDirect(line, 160, 128, frameOffset);
        }
        break;
      default:
        break;
    }

    if (this.dispcnt & 0x1000) this.renderSprites(line);

    this.composite(line);
  }

  bgEnabled(index) {
    return (this.dispcnt & (0x0100 << index)) !== 0;
  }

  // ---- Tiled backgrounds ----

  renderTextBG(index, line) {
    const io = this.io;
    const control = io.regs[(0x008 + index * 2) >> 1];
    const hofs = io.regs[(0x010 + index * 4) >> 1] & 0x1ff;
    const vofs = io.regs[(0x012 + index * 4) >> 1] & 0x1ff;

    const charBase = ((control >> 2) & 3) * 0x4000;
    const screenBase = ((control >> 8) & 0x1f) * 0x800;
    const is256 = (control & 0x0080) !== 0;
    const size = (control >> 14) & 3;

    const widthTiles = (size === 1 || size === 3) ? 64 : 32;
    const heightTiles = (size === 2 || size === 3) ? 64 : 32;

    const mosaic = (control & 0x0040) !== 0;
    const mosaicX = mosaic ? ((io.regs[0x04c >> 1] & 0x0f) + 1) : 1;
    const mosaicY = mosaic ? (((io.regs[0x04c >> 1] >> 4) & 0x0f) + 1) : 1;

    const effectiveLine = mosaic ? line - (line % mosaicY) : line;
    const y = (effectiveLine + vofs) & (heightTiles * 8 - 1);
    const tileY = (y >> 3) & 31;
    const withinY = y & 7;

    const vram = this.vram;
    const palette = this.palette;
    const output = this.bgLines[index];

    for (let x = 0; x < SCREEN_WIDTH; x++) {
      const screenX = mosaic ? x - (x % mosaicX) : x;
      const worldX = (screenX + hofs) & (widthTiles * 8 - 1);

      // Screen blocks are 32x32 tiles; wider or taller maps chain extra ones.
      let mapOffset = screenBase;
      if (worldX >= 256) mapOffset += 0x800;
      if (y >= 256) mapOffset += widthTiles === 64 ? 0x1000 : 0x800;

      const tileX = (worldX >> 3) & 31;
      const entryAddress = mapOffset + (tileY * 32 + tileX) * 2;
      const entry = vram[entryAddress] | (vram[entryAddress + 1] << 8);

      const tileNumber = entry & 0x03ff;
      const flipH = (entry & 0x0400) !== 0;
      const flipV = (entry & 0x0800) !== 0;
      const paletteBank = (entry >> 12) & 0x0f;

      const pixelX = flipH ? 7 - (worldX & 7) : (worldX & 7);
      const pixelY = flipV ? 7 - withinY : withinY;

      let colourIndex;
      if (is256) {
        const address = charBase + tileNumber * 64 + pixelY * 8 + pixelX;
        colourIndex = vram[address];
        if (colourIndex === 0) continue;
      } else {
        const address = charBase + tileNumber * 32 + pixelY * 4 + (pixelX >> 1);
        const byte = vram[address];
        colourIndex = (pixelX & 1) ? (byte >> 4) : (byte & 0x0f);
        if (colourIndex === 0) continue;
        colourIndex |= paletteBank << 4;
      }

      const colour = palette[colourIndex * 2] | (palette[colourIndex * 2 + 1] << 8);
      output[x] = OPAQUE | (colour & 0x7fff);
    }
  }

  renderAffineBG(index, line) {
    const io = this.io;
    const control = io.regs[(0x008 + index * 2) >> 1];
    const affineIndex = index - 2;

    const charBase = ((control >> 2) & 3) * 0x4000;
    const screenBase = ((control >> 8) & 0x1f) * 0x800;
    const wrap = (control & 0x2000) !== 0;
    const size = (control >> 14) & 3;
    const tiles = 16 << size;             // 16, 32, 64 or 128 tiles square
    const pixels = tiles * 8;

    const base = affineIndex === 0 ? 0x020 : 0x030;
    const pa = signed16(io.regs[base >> 1]);
    const pc = signed16(io.regs[(base + 4) >> 1]);

    let x = this.bgx[affineIndex];
    let y = this.bgy[affineIndex];

    const vram = this.vram;
    const palette = this.palette;
    const output = this.bgLines[index];

    for (let i = 0; i < SCREEN_WIDTH; i++, x += pa, y += pc) {
      // The reference point carries eight fractional bits.
      let sampleX = x >> 8;
      let sampleY = y >> 8;

      if (sampleX < 0 || sampleX >= pixels || sampleY < 0 || sampleY >= pixels) {
        if (!wrap) continue;
        sampleX = ((sampleX % pixels) + pixels) % pixels;
        sampleY = ((sampleY % pixels) + pixels) % pixels;
      }

      const tileNumber = vram[screenBase + (sampleY >> 3) * tiles + (sampleX >> 3)];
      const colourIndex = vram[charBase + tileNumber * 64 + (sampleY & 7) * 8 + (sampleX & 7)];
      if (colourIndex === 0) continue;

      const colour = palette[colourIndex * 2] | (palette[colourIndex * 2 + 1] << 8);
      output[i] = OPAQUE | (colour & 0x7fff);
    }
  }

  // ---- Bitmap modes ----

  /** Modes 3 and 5: the frame buffer holds 15-bit colours directly. */
  renderBitmapDirect(line, width, height, frameOffset) {
    const output = this.bgLines[2];
    const vram = this.vram;

    // Modes 3 and 5 are affine layers, so they honour the reference point.
    const io = this.io;
    const pa = signed16(io.regs[0x020 >> 1]);
    const pc = signed16(io.regs[0x024 >> 1]);
    let x = this.bgx[0];
    let y = this.bgy[0];

    for (let i = 0; i < SCREEN_WIDTH; i++, x += pa, y += pc) {
      const sampleX = x >> 8;
      const sampleY = y >> 8;
      if (sampleX < 0 || sampleX >= width || sampleY < 0 || sampleY >= height) continue;

      const address = frameOffset + (sampleY * width + sampleX) * 2;
      const colour = vram[address] | (vram[address + 1] << 8);
      output[i] = OPAQUE | (colour & 0x7fff);
    }
  }

  /** Mode 4: one palette index per pixel, with two switchable frames. */
  renderBitmapPaletted(line) {
    const output = this.bgLines[2];
    const vram = this.vram;
    const palette = this.palette;
    const frameOffset = (this.dispcnt & 0x0010) ? 0xa000 : 0;

    const io = this.io;
    const pa = signed16(io.regs[0x020 >> 1]);
    const pc = signed16(io.regs[0x024 >> 1]);
    let x = this.bgx[0];
    let y = this.bgy[0];

    for (let i = 0; i < SCREEN_WIDTH; i++, x += pa, y += pc) {
      const sampleX = x >> 8;
      const sampleY = y >> 8;
      if (sampleX < 0 || sampleX >= SCREEN_WIDTH || sampleY < 0 || sampleY >= SCREEN_HEIGHT) {
        continue;
      }

      const colourIndex = vram[frameOffset + sampleY * SCREEN_WIDTH + sampleX];
      if (colourIndex === 0) continue;
      const colour = palette[colourIndex * 2] | (palette[colourIndex * 2 + 1] << 8);
      output[i] = OPAQUE | (colour & 0x7fff);
    }
  }

  // ---- Sprites ----

  renderSprites(line) {
    const oam = this.gba.memory.oam;
    const vram = this.vram;
    const palette = this.palette;
    const bitmapMode = this.mode >= 3;
    const oneDimensional = this.objMapping1D;

    // Lower priority values win; among equals the lower OAM index wins, so
    // walking OAM forwards and refusing to overwrite gives the right answer.
    this.objPriority.fill(4);

    for (let index = 0; index < 128; index++) {
      const base = index * 8;
      const attr0 = oam[base] | (oam[base + 1] << 8);
      const attr1 = oam[base + 2] | (oam[base + 3] << 8);
      const attr2 = oam[base + 4] | (oam[base + 5] << 8);

      const objectMode = (attr0 >> 8) & 3;
      if (objectMode === 2) continue;            // disabled

      const affine = objectMode === 1 || objectMode === 3;
      const doubleSize = objectMode === 3;

      const shape = (attr0 >> 14) & 3;
      const size = (attr1 >> 14) & 3;
      if (shape === 3) continue;                 // reserved

      const [width, height] = OBJ_SIZES[shape][size];
      const boxWidth = doubleSize ? width * 2 : width;
      const boxHeight = doubleSize ? height * 2 : height;

      let y = attr0 & 0xff;
      // Sprites wrap around the bottom of the screen.
      if (y + boxHeight > 256) y -= 256;
      const row = line - y;
      if (row < 0 || row >= boxHeight) continue;

      let x = attr1 & 0x1ff;
      if (x >= SCREEN_WIDTH) x -= 512;

      const gfxMode = (attr0 >> 10) & 3;
      const is256 = (attr0 & 0x2000) !== 0;
      const mosaic = (attr0 & 0x1000) !== 0;
      const tileNumber = attr2 & 0x03ff;
      const priority = (attr2 >> 10) & 3;
      const paletteBank = (attr2 >> 12) & 0x0f;

      // In the bitmap modes the lower half of object VRAM belongs to the
      // background, so those tiles simply do not exist.
      if (bitmapMode && tileNumber < 512) continue;

      let pa = 0x100, pb = 0, pc = 0, pd = 0x100;
      if (affine) {
        const parameter = (attr1 >> 9) & 0x1f;
        const group = parameter * 32;
        pa = signed16(oam[group + 6] | (oam[group + 7] << 8));
        pb = signed16(oam[group + 14] | (oam[group + 15] << 8));
        pc = signed16(oam[group + 22] | (oam[group + 23] << 8));
        pd = signed16(oam[group + 30] | (oam[group + 31] << 8));
      }

      const flipH = !affine && (attr1 & 0x1000) !== 0;
      const flipV = !affine && (attr1 & 0x2000) !== 0;

      const mosaicX = mosaic ? ((this.io.regs[0x04c >> 1] >> 8) & 0x0f) + 1 : 1;

      const halfWidth = boxWidth >> 1;
      const halfHeight = boxHeight >> 1;
      const localY = row - halfHeight;

      // A 4bpp tile is 32 bytes; the row stride depends on the mapping mode.
      const tileStride = oneDimensional ? (width >> 3) : 32;
      const bytesPerTile = is256 ? 64 : 32;
      // In 2D mapping with 256-colour tiles, each map entry is two tiles wide.
      const tileBase = 0x10000 + tileNumber * 32;

      for (let column = 0; column < boxWidth; column++) {
        const screenX = x + column;
        if (screenX < 0 || screenX >= SCREEN_WIDTH) continue;

        const localX = column - halfWidth;

        let textureX;
        let textureY;
        if (affine) {
          textureX = ((pa * localX + pb * localY) >> 8) + (width >> 1);
          textureY = ((pc * localX + pd * localY) >> 8) + (height >> 1);
        } else {
          textureX = localX + (width >> 1);
          textureY = localY + (height >> 1);
          if (flipH) textureX = width - 1 - textureX;
          if (flipV) textureY = height - 1 - textureY;
        }

        if (textureX < 0 || textureX >= width || textureY < 0 || textureY >= height) {
          continue;
        }

        const sampleX = mosaic ? textureX - (textureX % mosaicX) : textureX;

        const tileX = sampleX >> 3;
        const tileY = textureY >> 3;
        const withinX = sampleX & 7;
        const withinY = textureY & 7;

        let address;
        if (is256) {
          const stride = oneDimensional ? (width >> 3) * 2 : 32;
          address = tileBase + (tileY * stride + tileX * 2) * 32 + withinY * 8 + withinX;
        } else {
          address = tileBase + (tileY * tileStride + tileX) * bytesPerTile +
            withinY * 4 + (withinX >> 1);
        }

        if (address >= 0x18000) continue;

        let colourIndex;
        if (is256) {
          colourIndex = vram[address];
        } else {
          const byte = vram[address];
          colourIndex = (withinX & 1) ? (byte >> 4) : (byte & 0x0f);
        }
        if (colourIndex === 0) continue;

        // Object-window sprites contribute a mask instead of a colour.
        if (gfxMode === 2) {
          this.objWindowMask[screenX] = 1;
          continue;
        }

        if (priority >= this.objPriority[screenX]) continue;

        const entry = is256 ? colourIndex : (paletteBank << 4) | colourIndex;
        const colour = palette[512 + entry * 2] | (palette[512 + entry * 2 + 1] << 8);

        this.objLine[screenX] = OPAQUE | (colour & 0x7fff);
        this.objPriority[screenX] = priority;
        this.objSemiTransparent[screenX] = gfxMode === 1 ? 1 : 0;
      }
    }
  }

  // ---- Windows and compositing ----

  /**
   * Build a per-pixel mask of which layers are visible and whether special
   * effects apply. Bits 0-3 are BG0-3, bit 4 is objects, bit 5 is blending.
   */
  buildWindowMask(line) {
    const io = this.io;
    const win0Enabled = (this.dispcnt & 0x2000) !== 0;
    const win1Enabled = (this.dispcnt & 0x4000) !== 0;
    const objWinEnabled = (this.dispcnt & 0x8000) !== 0;

    if (!win0Enabled && !win1Enabled && !objWinEnabled) {
      this.windowMask.fill(0x3f);
      return false;
    }

    const outside = io.regs[0x04a >> 1] & 0x3f;
    const objWindow = (io.regs[0x04a >> 1] >> 8) & 0x3f;
    const win0 = io.regs[0x048 >> 1] & 0x3f;
    const win1 = (io.regs[0x048 >> 1] >> 8) & 0x3f;

    const inRange = (value, line, isVertical) => {
      let start = (value >> 8) & 0xff;
      let end = value & 0xff;
      const limit = isVertical ? SCREEN_HEIGHT : SCREEN_WIDTH;
      if (end > limit || end < start) end = limit;
      return { start, end };
    };

    const h0 = inRange(io.regs[0x040 >> 1], line, false);
    const v0 = inRange(io.regs[0x044 >> 1], line, true);
    const h1 = inRange(io.regs[0x042 >> 1], line, false);
    const v1 = inRange(io.regs[0x046 >> 1], line, true);

    const in0Vertical = win0Enabled && line >= v0.start && line < v0.end;
    const in1Vertical = win1Enabled && line >= v1.start && line < v1.end;

    for (let x = 0; x < SCREEN_WIDTH; x++) {
      if (in0Vertical && x >= h0.start && x < h0.end) {
        this.windowMask[x] = win0;
      } else if (in1Vertical && x >= h1.start && x < h1.end) {
        this.windowMask[x] = win1;
      } else if (objWinEnabled && this.objWindowMask[x]) {
        this.windowMask[x] = objWindow;
      } else {
        this.windowMask[x] = outside;
      }
    }
    return true;
  }

  composite(line) {
    const io = this.io;
    this.buildWindowMask(line);

    const bldcnt = io.regs[0x050 >> 1];
    const effect = (bldcnt >> 6) & 3;
    const firstTarget = bldcnt & 0x3f;
    const secondTarget = (bldcnt >> 8) & 0x3f;

    const bldalpha = io.regs[0x052 >> 1];
    const eva = Math.min(16, bldalpha & 0x1f);
    const evb = Math.min(16, (bldalpha >> 8) & 0x1f);
    const evy = Math.min(16, io.regs[0x054 >> 1] & 0x1f);

    const palette = this.palette;
    const backdrop = (palette[0] | (palette[1] << 8)) & 0x7fff;

    const priorities = [
      io.regs[0x008 >> 1] & 3,
      io.regs[0x00a >> 1] & 3,
      io.regs[0x00c >> 1] & 3,
      io.regs[0x00e >> 1] & 3,
    ];

    const output = this.framebuffer;
    const rowStart = line * SCREEN_WIDTH;

    for (let x = 0; x < SCREEN_WIDTH; x++) {
      const mask = this.windowMask[x];

      let topColour = backdrop;
      let topLayer = LAYER_BACKDROP;
      let secondColour = backdrop;
      let secondLayer = LAYER_BACKDROP;
      let found = 0;

      // Walk priorities from front to back; objects sit ahead of backgrounds
      // that share their priority value.
      for (let priority = 0; priority < 4 && found < 2; priority++) {
        if ((mask & 0x10) !== 0 && this.objLine[x] !== 0 &&
            this.objPriority[x] === priority) {
          const colour = this.objLine[x] & 0x7fff;
          if (found === 0) { topColour = colour; topLayer = LAYER_OBJ; found = 1; }
          else { secondColour = colour; secondLayer = LAYER_OBJ; found = 2; break; }
        }

        for (let bg = 0; bg < 4 && found < 2; bg++) {
          if (priorities[bg] !== priority) continue;
          if ((mask & (1 << bg)) === 0) continue;
          const pixel = this.bgLines[bg][x];
          if (pixel === 0) continue;

          const colour = pixel & 0x7fff;
          if (found === 0) { topColour = colour; topLayer = LAYER_BG0 + bg; found = 1; }
          else { secondColour = colour; secondLayer = LAYER_BG0 + bg; found = 2; }
        }
      }

      let finalColour = topColour;

      // A semi-transparent sprite always alpha-blends, whatever BLDCNT says.
      const forceBlend = topLayer === LAYER_OBJ && this.objSemiTransparent[x] === 1;
      const effectsAllowed = (mask & 0x20) !== 0;

      if ((effectsAllowed || forceBlend) && effect !== 0) {
        const topIsTarget = (firstTarget & (1 << topLayer)) !== 0;
        const secondIsTarget = (secondTarget & (1 << secondLayer)) !== 0;

        if ((effect === 1 || forceBlend) && (topIsTarget || forceBlend) && secondIsTarget) {
          finalColour = blend(topColour, secondColour, eva, evb);
        } else if (effect === 2 && topIsTarget) {
          finalColour = brighten(topColour, evy);
        } else if (effect === 3 && topIsTarget) {
          finalColour = darken(topColour, evy);
        }
      }

      output[rowStart + x] = COLOUR_TABLE[finalColour];
    }
  }

  saveState() {
    return {
      vcount: this.vcount, dot: this.dot, cycles: this.cycles,
      dispcnt: this.dispcnt, dispstat: this.dispstat,
      bgx: this.bgx.slice(), bgy: this.bgy.slice(),
      bgxLatch: this.bgxLatch.slice(), bgyLatch: this.bgyLatch.slice(),
      framebuffer: this.framebuffer.slice(),
    };
  }

  loadState(s) {
    this.vcount = s.vcount; this.dot = s.dot; this.cycles = s.cycles;
    this.dispcnt = s.dispcnt; this.dispstat = s.dispstat;
    this.bgx = s.bgx.slice(); this.bgy = s.bgy.slice();
    this.bgxLatch = s.bgxLatch.slice(); this.bgyLatch = s.bgyLatch.slice();
    this.framebuffer.set(s.framebuffer);
  }
}

function signed16(value) {
  return (value << 16) >> 16;
}

/** Per-channel alpha blend with the hardware's 1/16 weights. */
function blend(top, bottom, eva, evb) {
  const r = Math.min(31, (((top & 0x1f) * eva) + ((bottom & 0x1f) * evb)) >> 4);
  const g = Math.min(31, ((((top >> 5) & 0x1f) * eva) + (((bottom >> 5) & 0x1f) * evb)) >> 4);
  const b = Math.min(31, ((((top >> 10) & 0x1f) * eva) + (((bottom >> 10) & 0x1f) * evb)) >> 4);
  return r | (g << 5) | (b << 10);
}

function brighten(colour, evy) {
  const r = colour & 0x1f;
  const g = (colour >> 5) & 0x1f;
  const b = (colour >> 10) & 0x1f;
  return (r + (((31 - r) * evy) >> 4)) |
    ((g + (((31 - g) * evy) >> 4)) << 5) |
    ((b + (((31 - b) * evy) >> 4)) << 10);
}

function darken(colour, evy) {
  const r = colour & 0x1f;
  const g = (colour >> 5) & 0x1f;
  const b = (colour >> 10) & 0x1f;
  return (r - ((r * evy) >> 4)) |
    ((g - ((g * evy) >> 4)) << 5) |
    ((b - ((b * evy) >> 4)) << 10);
}
