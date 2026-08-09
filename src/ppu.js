// Ricoh 2C02 PPU.
//
// Runs on a scanline/dot timing model with the real background fetch pipeline
// (nametable -> attribute -> pattern low -> pattern high on an 8-dot cadence,
// feeding 16-bit shift registers). Sprite evaluation is done in one shot at
// dot 257 rather than spread across dots 65..256, which is accurate in effect
// for everything except a few OAM-corruption tricks no commercial game uses.

export const SCREEN_WIDTH = 256;
export const SCREEN_HEIGHT = 240;

export const MIRROR_HORIZONTAL = 0;
export const MIRROR_VERTICAL = 1;
export const MIRROR_SINGLE_LOW = 2;
export const MIRROR_SINGLE_HIGH = 3;
export const MIRROR_FOUR_SCREEN = 4;

export class PPU {
  constructor(nes) {
    this.nes = nes;

    this.vram = new Uint8Array(0x1000);     // 4KB covers four-screen carts
    this.paletteRam = new Uint8Array(32);
    this.oam = new Uint8Array(256);

    // Output is 8-bit palette indices; the display layer maps them through the
    // RGB palette so a palette change does not require re-rendering.
    this.frameBuffer = new Uint8Array(SCREEN_WIDTH * SCREEN_HEIGHT);
    this.frameEmphasis = 0;

    this.reset();
  }

  reset() {
    this.ctrl = 0;
    this.mask = 0;
    this.status = 0;
    this.oamAddr = 0;

    // Loopy registers
    this.v = 0;   // current VRAM address (15 bits)
    this.t = 0;   // temporary VRAM address / top-left of screen
    this.fineX = 0;
    this.writeToggle = 0;

    this.readBuffer = 0;

    this.scanline = 261;
    this.cycle = 0;
    this.frame = 0;
    this.oddFrame = false;
    this.frameComplete = false;

    // Background pipeline latches
    this.ntByte = 0;
    this.atByte = 0;
    this.tileLo = 0;
    this.tileHi = 0;
    this.shiftPatternLo = 0;
    this.shiftPatternHi = 0;
    this.shiftAttribLo = 0;
    this.shiftAttribHi = 0;

    // Sprite state for the scanline being drawn
    this.spriteCount = 0;
    this.spriteX = new Int32Array(8);
    this.spritePatternLo = new Uint8Array(8);
    this.spritePatternHi = new Uint8Array(8);
    this.spriteAttr = new Uint8Array(8);
    this.spriteIsZero = new Uint8Array(8);

    // The evaluated sprites rasterised into a scanline-wide buffer, so pixel
    // composition is one array read instead of a loop over eight sprites.
    this.spriteLinePixel = new Uint8Array(SCREEN_WIDTH);
    this.spriteLinePalette = new Uint8Array(SCREEN_WIDTH);
    this.spriteLinePriority = new Uint8Array(SCREEN_WIDTH);
    this.spriteLineIsZero = new Uint8Array(SCREEN_WIDTH);
    this.spriteLineDirty = false;

    this.nmiPrevious = false;
    this.openBus = 0;

    // Values derived from PPUCTRL/PPUMASK, cached because the render loop
    // reads them tens of thousands of times per frame.
    this.bgPatternBase = 0;
    this.spritePatternBase = 0;
    this.spriteSize = 8;
    this.addressIncrement = 1;
    this.nmiOn = false;
    this.renderBg = false;
    this.renderSprites = false;
    this.renderBgLeft = false;
    this.renderSpritesLeft = false;
    this.renderingOn = false;
    this.greyscaleOn = false;
    this.emphasisBits = 0;

    // Palette RAM with mirroring and greyscale already applied, so pixel
    // composition is a single array read.
    this.paletteCache = new Uint8Array(32);

    this.vram.fill(0);
    this.oam.fill(0);
    this.paletteRam.set([
      0x09, 0x01, 0x00, 0x01, 0x00, 0x02, 0x02, 0x0d,
      0x08, 0x10, 0x08, 0x24, 0x00, 0x00, 0x04, 0x2c,
      0x09, 0x01, 0x34, 0x03, 0x00, 0x04, 0x00, 0x14,
      0x08, 0x3a, 0x00, 0x02, 0x00, 0x20, 0x2c, 0x08,
    ]);
    this.frameBuffer.fill(0);

    this.refreshControlFlags();
    this.refreshMaskFlags();
    this.refreshPaletteCache();
  }

  refreshControlFlags() {
    this.bgPatternBase = this.ctrl & 0x10 ? 0x1000 : 0x0000;
    this.spritePatternBase = this.ctrl & 0x08 ? 0x1000 : 0x0000;
    this.spriteSize = this.ctrl & 0x20 ? 16 : 8;
    this.addressIncrement = this.ctrl & 0x04 ? 32 : 1;
    this.nmiOn = (this.ctrl & 0x80) !== 0;
  }

  refreshMaskFlags() {
    this.renderBg = (this.mask & 0x08) !== 0;
    this.renderSprites = (this.mask & 0x10) !== 0;
    this.renderBgLeft = (this.mask & 0x02) !== 0;
    this.renderSpritesLeft = (this.mask & 0x04) !== 0;
    this.renderingOn = (this.mask & 0x18) !== 0;
    this.emphasisBits = (this.mask >> 5) & 0x07;

    const greyscale = (this.mask & 0x01) !== 0;
    if (greyscale !== this.greyscaleOn) {
      this.greyscaleOn = greyscale;
      this.refreshPaletteCache();
    }
  }

  refreshPaletteCache() {
    for (let i = 0; i < 32; i++) {
      // $3F10/$14/$18/$1C mirror the backdrop entry of each background slot.
      const source = (i & 0x13) === 0x10 ? i & ~0x10 : i;
      const value = this.paletteRam[source];
      this.paletteCache[i] = this.greyscaleOn ? value & 0x30 : value;
    }
  }

  // ---- Control register helpers ----

  get nametableSelect() { return this.ctrl & 0x03; }
  get vramIncrement() { return this.ctrl & 0x04 ? 32 : 1; }
  get spritePatternTable() { return this.ctrl & 0x08 ? 0x1000 : 0x0000; }
  get bgPatternTable() { return this.ctrl & 0x10 ? 0x1000 : 0x0000; }
  get spriteHeight() { return this.ctrl & 0x20 ? 16 : 8; }
  get nmiEnabled() { return (this.ctrl & 0x80) !== 0; }

  get greyscale() { return (this.mask & 0x01) !== 0; }
  get showBgLeft() { return (this.mask & 0x02) !== 0; }
  get showSpritesLeft() { return (this.mask & 0x04) !== 0; }
  get showBg() { return (this.mask & 0x08) !== 0; }
  get showSprites() { return (this.mask & 0x10) !== 0; }
  get renderingEnabled() { return (this.mask & 0x18) !== 0; }
  get emphasis() { return (this.mask >> 5) & 0x07; }

  // ---- CPU-facing registers ($2000-$2007) ----

  readRegister(addr) {
    switch (addr & 7) {
      case 2: {
        // Low 5 bits of the status port read back PPU open bus.
        const value = (this.status & 0xe0) | (this.openBus & 0x1f);
        this.status &= ~0x80;
        this.writeToggle = 0;
        this.openBus = value;
        return value;
      }
      case 4: {
        let value = this.oam[this.oamAddr];
        // Attribute byte bits 2-4 do not exist in OAM.
        if ((this.oamAddr & 3) === 2) value &= 0xe3;
        this.openBus = value;
        return value;
      }
      case 7: {
        const addr14 = this.v & 0x3fff;
        let value;
        if (addr14 >= 0x3f00) {
          // Palette reads are immediate, but the buffer still latches the
          // nametable byte mirrored underneath the palette.
          value = this.readPalette(addr14);
          this.readBuffer = this.ppuRead(addr14 - 0x1000);
        } else {
          value = this.readBuffer;
          this.readBuffer = this.ppuRead(addr14);
        }
        this.incrementVRAMAddress();
        this.openBus = value;
        return value;
      }
      default:
        return this.openBus;
    }
  }

  writeRegister(addr, value) {
    value &= 0xff;
    this.openBus = value;

    switch (addr & 7) {
      case 0: {
        const wasEnabled = this.nmiEnabled;
        this.ctrl = value;
        this.refreshControlFlags();
        this.t = (this.t & 0xf3ff) | ((value & 0x03) << 10);
        // Enabling NMI while the vblank flag is already set fires immediately.
        if (!wasEnabled && this.nmiEnabled && (this.status & 0x80)) {
          this.nes.cpu.triggerNMI();
        }
        break;
      }
      case 1:
        this.mask = value;
        this.refreshMaskFlags();
        break;
      case 3:
        this.oamAddr = value;
        break;
      case 4:
        this.oam[this.oamAddr] = value;
        this.oamAddr = (this.oamAddr + 1) & 0xff;
        break;
      case 5:
        if (this.writeToggle === 0) {
          this.fineX = value & 0x07;
          this.t = (this.t & 0xffe0) | (value >> 3);
          this.writeToggle = 1;
        } else {
          this.t = (this.t & 0x8fff) | ((value & 0x07) << 12);
          this.t = (this.t & 0xfc1f) | ((value & 0xf8) << 2);
          this.writeToggle = 0;
        }
        break;
      case 6:
        if (this.writeToggle === 0) {
          this.t = (this.t & 0x00ff) | ((value & 0x3f) << 8);
          this.writeToggle = 1;
        } else {
          this.t = (this.t & 0xff00) | value;
          this.v = this.t;
          this.writeToggle = 0;
        }
        break;
      case 7:
        this.ppuWrite(this.v & 0x3fff, value);
        this.incrementVRAMAddress();
        break;
    }
  }

  incrementVRAMAddress() {
    this.v = (this.v + this.addressIncrement) & 0x7fff;
  }

  /** OAM DMA: copy a 256-byte page into OAM starting at the current OAM addr. */
  writeOAMDMA(data) {
    for (let i = 0; i < 256; i++) {
      this.oam[(this.oamAddr + i) & 0xff] = data[i];
    }
  }

  // ---- PPU bus ----

  mirrorNametable(addr) {
    const offset = (addr - 0x2000) & 0x0fff;
    const table = offset >> 10;
    const index = offset & 0x03ff;

    switch (this.nes.cartridge.mirroring) {
      case MIRROR_HORIZONTAL: return ((table >> 1) << 10) | index;
      case MIRROR_VERTICAL: return ((table & 1) << 10) | index;
      case MIRROR_SINGLE_LOW: return index;
      case MIRROR_SINGLE_HIGH: return 0x0400 | index;
      case MIRROR_FOUR_SCREEN: return offset;
      default: return index;
    }
  }

  readPalette(addr) {
    let index = addr & 0x1f;
    // $3F10/$14/$18/$1C mirror the backdrop entries of each background slot.
    if ((index & 0x13) === 0x10) index &= ~0x10;
    let value = this.paletteRam[index];
    if (this.greyscale) value &= 0x30;
    return value;
  }

  writePalette(addr, value) {
    let index = addr & 0x1f;
    if ((index & 0x13) === 0x10) index &= ~0x10;
    this.paletteRam[index] = value & 0x3f;
    this.refreshPaletteCache();
  }

  ppuRead(addr) {
    addr &= 0x3fff;
    if (addr < 0x2000) return this.nes.cartridge.ppuRead(addr);
    if (addr < 0x3f00) return this.vram[this.mirrorNametable(addr & 0x2fff)];
    return this.readPalette(addr);
  }

  ppuWrite(addr, value) {
    addr &= 0x3fff;
    if (addr < 0x2000) {
      this.nes.cartridge.ppuWrite(addr, value);
    } else if (addr < 0x3f00) {
      this.vram[this.mirrorNametable(addr & 0x2fff)] = value;
    } else {
      this.writePalette(addr, value);
    }
  }

  // ---- Scrolling (loopy) ----

  incrementScrollX() {
    if ((this.v & 0x001f) === 31) {
      this.v &= ~0x001f;
      this.v ^= 0x0400;          // hop to the horizontally adjacent nametable
    } else {
      this.v++;
    }
  }

  incrementScrollY() {
    if ((this.v & 0x7000) !== 0x7000) {
      this.v += 0x1000;          // fine Y
    } else {
      this.v &= ~0x7000;
      let coarseY = (this.v & 0x03e0) >> 5;
      if (coarseY === 29) {
        coarseY = 0;
        this.v ^= 0x0800;        // wrap to the vertically adjacent nametable
      } else if (coarseY === 31) {
        coarseY = 0;             // out of bounds: wrap without switching
      } else {
        coarseY++;
      }
      this.v = (this.v & ~0x03e0) | (coarseY << 5);
    }
  }

  copyX() {
    this.v = (this.v & ~0x041f) | (this.t & 0x041f);
  }

  copyY() {
    this.v = (this.v & ~0x7be0) | (this.t & 0x7be0);
  }

  // ---- Background pipeline ----

  loadShifters() {
    this.shiftPatternLo = (this.shiftPatternLo & 0xff00) | this.tileLo;
    this.shiftPatternHi = (this.shiftPatternHi & 0xff00) | this.tileHi;
    this.shiftAttribLo = (this.shiftAttribLo & 0xff00) | ((this.atByte & 1) ? 0xff : 0x00);
    this.shiftAttribHi = (this.shiftAttribHi & 0xff00) | ((this.atByte & 2) ? 0xff : 0x00);
  }

  updateShifters() {
    if (this.renderBg) {
      this.shiftPatternLo = (this.shiftPatternLo << 1) & 0xffff;
      this.shiftPatternHi = (this.shiftPatternHi << 1) & 0xffff;
      this.shiftAttribLo = (this.shiftAttribLo << 1) & 0xffff;
      this.shiftAttribHi = (this.shiftAttribHi << 1) & 0xffff;
    }
  }

  fetchBackground() {
    switch ((this.cycle - 1) & 7) {
      case 0:
        this.loadShifters();
        this.ntByte = this.ppuRead(0x2000 | (this.v & 0x0fff));
        break;
      case 2: {
        const attrAddr = 0x23c0 |
          (this.v & 0x0c00) |
          ((this.v >> 4) & 0x38) |
          ((this.v >> 2) & 0x07);
        let attr = this.ppuRead(attrAddr);
        if (this.v & 0x0040) attr >>= 4;   // bottom half of the 32x32 quad
        if (this.v & 0x0002) attr >>= 2;   // right half
        this.atByte = attr & 0x03;
        break;
      }
      case 4: {
        const fineY = (this.v >> 12) & 7;
        this.tileLo = this.ppuRead(this.bgPatternBase + (this.ntByte << 4) + fineY);
        break;
      }
      case 6: {
        const fineY = (this.v >> 12) & 7;
        this.tileHi = this.ppuRead(this.bgPatternBase + (this.ntByte << 4) + fineY + 8);
        break;
      }
      case 7:
        this.incrementScrollX();
        break;
    }
  }

  // ---- Sprites ----

  evaluateSprites() {
    this.spriteCount = 0;
    this.spriteIsZero.fill(0);

    const height = this.spriteSize;
    const line = this.scanline;

    for (let i = 0; i < 64; i++) {
      const base = i << 2;
      const y = this.oam[base];
      const diff = line - y;
      if (diff < 0 || diff >= height) continue;

      if (this.spriteCount === 8) {
        // Real hardware has a buggy overflow search; games only check the flag.
        this.status |= 0x20;
        break;
      }

      const tile = this.oam[base + 1];
      const attr = this.oam[base + 2];
      const x = this.oam[base + 3];
      const flipH = (attr & 0x40) !== 0;
      const flipV = (attr & 0x80) !== 0;

      let row = flipV ? height - 1 - diff : diff;

      let patternAddr;
      if (height === 16) {
        // 8x16 sprites take their pattern table from bit 0 of the tile index
        // and use the next tile for the bottom half.
        const table = (tile & 1) << 12;
        let index = tile & 0xfe;
        if (row >= 8) { index++; row -= 8; }
        patternAddr = table + (index << 4) + row;
      } else {
        patternAddr = this.spritePatternBase + (tile << 4) + row;
      }

      let lo = this.ppuRead(patternAddr);
      let hi = this.ppuRead(patternAddr + 8);

      if (flipH) {
        lo = reverseByte(lo);
        hi = reverseByte(hi);
      }

      const slot = this.spriteCount++;
      this.spriteX[slot] = x;
      this.spritePatternLo[slot] = lo;
      this.spritePatternHi[slot] = hi;
      this.spriteAttr[slot] = attr;
      this.spriteIsZero[slot] = i === 0 ? 1 : 0;
    }

    this.rasterizeSprites();
  }

  /**
   * Expand the evaluated sprites into the scanline buffer. Sprites are drawn
   * back to front so that the first one in OAM order ends up on top, which is
   * both the hardware priority rule and what sprite-zero hit detection needs.
   */
  rasterizeSprites() {
    this.clearSpriteLine();
    if (this.spriteCount === 0) return;

    const pixels = this.spriteLinePixel;
    const palettes = this.spriteLinePalette;
    const priorities = this.spriteLinePriority;
    const zeroes = this.spriteLineIsZero;

    for (let i = this.spriteCount - 1; i >= 0; i--) {
      const startX = this.spriteX[i];
      if (startX >= SCREEN_WIDTH) continue;

      const lo = this.spritePatternLo[i];
      const hi = this.spritePatternHi[i];
      if ((lo | hi) === 0) continue;      // fully transparent

      const attr = this.spriteAttr[i];
      const palette = (attr & 0x03) + 4;
      const inFront = (attr & 0x20) === 0 ? 1 : 0;
      const isZero = this.spriteIsZero[i];

      const width = Math.min(8, SCREEN_WIDTH - startX);
      for (let offset = 0; offset < width; offset++) {
        const bit = 0x80 >> offset;
        const pixel = ((lo & bit) ? 1 : 0) | ((hi & bit) ? 2 : 0);
        if (pixel === 0) continue;

        const x = startX + offset;
        pixels[x] = pixel;
        palettes[x] = palette;
        priorities[x] = inFront;
        zeroes[x] = isZero;
      }
    }

    this.spriteLineDirty = true;
  }

  /** Blank the sprite scanline buffer, but only if something was drawn to it. */
  clearSpriteLine() {
    if (!this.spriteLineDirty) return;
    this.spriteLinePixel.fill(0);
    this.spriteLineDirty = false;
  }

  // ---- Pixel composition ----

  renderPixel() {
    const x = this.cycle - 1;
    const y = this.scanline;

    let bgPixel = 0;
    let bgPalette = 0;

    if (this.renderBg && (x >= 8 || this.renderBgLeft)) {
      const bit = 0x8000 >> this.fineX;
      const p0 = (this.shiftPatternLo & bit) ? 1 : 0;
      const p1 = (this.shiftPatternHi & bit) ? 2 : 0;
      bgPixel = p0 | p1;
      if (bgPixel !== 0) {
        const a0 = (this.shiftAttribLo & bit) ? 1 : 0;
        const a1 = (this.shiftAttribHi & bit) ? 2 : 0;
        bgPalette = a0 | a1;
      }
    }

    let fgPixel = 0;
    let fgPalette = 0;
    let fgPriority = false;
    let fgIsZero = false;

    if (this.renderSprites && (x >= 8 || this.renderSpritesLeft)) {
      fgPixel = this.spriteLinePixel[x];
      if (fgPixel !== 0) {
        fgPalette = this.spriteLinePalette[x];
        fgPriority = this.spriteLinePriority[x] === 1;
        fgIsZero = this.spriteLineIsZero[x] === 1;
      }
    }

    // Sprite-zero hit: both layers opaque, both enabled, and not on dot 255.
    if (fgIsZero && bgPixel !== 0 && fgPixel !== 0 &&
        this.renderBg && this.renderSprites && x !== 255 &&
        (x >= 8 || (this.renderBgLeft && this.renderSpritesLeft))) {
      this.status |= 0x40;
    }

    let pixel, palette;
    if (bgPixel === 0 && fgPixel === 0) {
      pixel = 0; palette = 0;
    } else if (bgPixel === 0) {
      pixel = fgPixel; palette = fgPalette;
    } else if (fgPixel === 0) {
      pixel = bgPixel; palette = bgPalette;
    } else if (fgPriority) {
      pixel = fgPixel; palette = fgPalette;
    } else {
      pixel = bgPixel; palette = bgPalette;
    }

    this.frameBuffer[y * SCREEN_WIDTH + x] = this.paletteCache[(palette << 2) | pixel];
  }

  /**
   * The background fetch pipeline, shared by the visible and pre-render lines.
   * Only called while rendering is enabled.
   */
  backgroundCycle(cycle) {
    if ((cycle >= 2 && cycle <= 257) || (cycle >= 321 && cycle <= 337)) {
      this.updateShifters();
      this.fetchBackground();
    }

    if (cycle === 256) {
      this.incrementScrollY();
    } else if (cycle === 257) {
      this.loadShifters();
      this.copyX();
    } else if (cycle === 338 || cycle === 340) {
      // Dummy nametable fetches at the end of the line. They keep the fetch
      // counter honest and are what address-watching mappers key off.
      this.ntByte = this.ppuRead(0x2000 | (this.v & 0x0fff));
    }
  }

  /** Advance the PPU by one dot. */
  tick() {
    const scanline = this.scanline;
    const cycle = this.cycle;

    if (scanline < 240) {
      // Visible line: the hot path, so it is checked first.
      if (this.renderingOn) {
        this.backgroundCycle(cycle);
        if (cycle >= 1 && cycle <= 256) this.renderPixel();

        // Sprite evaluation for the next line. OAM Y is compared against the
        // current scanline, which is why a sprite at Y appears on line Y+1.
        if (cycle === 257) this.evaluateSprites();
        // MMC3 counts A12 rises during sprite pattern fetches; approximating
        // that at a fixed dot is stable and matches what games expect.
        else if (cycle === 260) this.nes.cartridge.mapper.onScanline();
      } else {
        if (cycle >= 1 && cycle <= 256) this.renderPixel();
        if (cycle === 257) {
          this.spriteCount = 0;
          this.clearSpriteLine();
        }
      }
    } else if (scanline === 261) {
      // Pre-render line.
      if (cycle === 1) this.status &= ~0xe0;   // vblank, sprite 0 hit, overflow

      if (this.renderingOn) {
        this.backgroundCycle(cycle);
        if (cycle >= 280 && cycle <= 304) this.copyY();
        else if (cycle === 260) this.nes.cartridge.mapper.onScanline();
      }
      // No sprite evaluation happens here, so scanline 0 never has sprites.
      if (cycle === 257) {
        this.spriteCount = 0;
        this.clearSpriteLine();
      }
    } else if (scanline === 241 && cycle === 1) {
      this.status |= 0x80;
      this.frameEmphasis = this.emphasisBits;
      this.frameComplete = true;
      if (this.nmiOn) this.nes.cpu.triggerNMI();
    }

    // Advance the dot counter.
    this.cycle = cycle + 1;
    if (this.cycle > 340) {
      this.cycle = 0;
      this.scanline = scanline + 1;
      if (this.scanline > 261) {
        this.scanline = 0;
        this.frame++;
        this.oddFrame = !this.oddFrame;
      }
    } else if (scanline === 261 && this.cycle === 340 && this.oddFrame && this.renderBg) {
      // On odd frames with the background enabled the pre-render line is one
      // dot shorter.
      this.cycle = 0;
      this.scanline = 0;
      this.frame++;
      this.oddFrame = !this.oddFrame;
    }
  }

  /**
   * Advance by `count` dots. Post-render and vblank lines have no per-dot work
   * beyond raising vblank at (241, 1), so they are skipped in bulk.
   */
  tickMany(count) {
    while (count > 0) {
      const scanline = this.scanline;

      if (scanline >= 240 && scanline <= 260 && !(scanline === 241 && this.cycle <= 1)) {
        const skip = Math.min(count, 341 - this.cycle);
        this.cycle += skip;
        count -= skip;
        if (this.cycle >= 341) {
          this.cycle = 0;
          this.scanline = scanline + 1;
        }
        continue;
      }

      this.tick();
      count--;
    }
  }

  saveState() {
    return {
      vram: this.vram.slice(),
      paletteRam: this.paletteRam.slice(),
      oam: this.oam.slice(),
      ctrl: this.ctrl, mask: this.mask, status: this.status, oamAddr: this.oamAddr,
      v: this.v, t: this.t, fineX: this.fineX, writeToggle: this.writeToggle,
      readBuffer: this.readBuffer, openBus: this.openBus,
      scanline: this.scanline, cycle: this.cycle, frame: this.frame,
      oddFrame: this.oddFrame,
      ntByte: this.ntByte, atByte: this.atByte,
      tileLo: this.tileLo, tileHi: this.tileHi,
      shiftPatternLo: this.shiftPatternLo, shiftPatternHi: this.shiftPatternHi,
      shiftAttribLo: this.shiftAttribLo, shiftAttribHi: this.shiftAttribHi,
      spriteCount: this.spriteCount,
      spriteX: this.spriteX.slice(),
      spritePatternLo: this.spritePatternLo.slice(),
      spritePatternHi: this.spritePatternHi.slice(),
      spriteAttr: this.spriteAttr.slice(),
      spriteIsZero: this.spriteIsZero.slice(),
      frameBuffer: this.frameBuffer.slice(),
      frameEmphasis: this.frameEmphasis,
    };
  }

  loadState(s) {
    this.vram.set(s.vram);
    this.paletteRam.set(s.paletteRam);
    this.oam.set(s.oam);
    this.ctrl = s.ctrl; this.mask = s.mask; this.status = s.status;
    this.oamAddr = s.oamAddr;
    this.v = s.v; this.t = s.t; this.fineX = s.fineX;
    this.writeToggle = s.writeToggle;
    this.readBuffer = s.readBuffer; this.openBus = s.openBus;
    this.scanline = s.scanline; this.cycle = s.cycle; this.frame = s.frame;
    this.oddFrame = s.oddFrame;
    this.ntByte = s.ntByte; this.atByte = s.atByte;
    this.tileLo = s.tileLo; this.tileHi = s.tileHi;
    this.shiftPatternLo = s.shiftPatternLo; this.shiftPatternHi = s.shiftPatternHi;
    this.shiftAttribLo = s.shiftAttribLo; this.shiftAttribHi = s.shiftAttribHi;
    this.spriteCount = s.spriteCount;
    this.spriteX.set(s.spriteX);
    this.spritePatternLo.set(s.spritePatternLo);
    this.spritePatternHi.set(s.spritePatternHi);
    this.spriteAttr.set(s.spriteAttr);
    this.spriteIsZero.set(s.spriteIsZero);
    this.rasterizeSprites();
    this.frameBuffer.set(s.frameBuffer);
    this.frameEmphasis = s.frameEmphasis;

    this.refreshControlFlags();
    this.greyscaleOn = (this.mask & 0x01) !== 0;
    this.refreshMaskFlags();
    this.refreshPaletteCache();
  }
}

const REVERSE = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  let b = i;
  b = ((b & 0xf0) >> 4) | ((b & 0x0f) << 4);
  b = ((b & 0xcc) >> 2) | ((b & 0x33) << 2);
  b = ((b & 0xaa) >> 1) | ((b & 0x55) << 1);
  REVERSE[i] = b;
}

function reverseByte(b) { return REVERSE[b]; }
