// Canvas renderer.
//
// The PPU hands us 8-bit palette indices; we expand them through the active
// RGB palette into a 256x240 ImageData, blit that to an offscreen canvas, then
// scale it onto the visible canvas with smoothing disabled.

import { SCREEN_WIDTH, SCREEN_HEIGHT } from './ppu.js';
import { buildPalette } from './palette.js';

// The NES's visible field has 8 scanlines at the top and bottom that most
// televisions cut off; games routinely leave garbage there.
const OVERSCAN_TOP = 8;
const OVERSCAN_BOTTOM = 8;

export class Display {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true });

    this.source = document.createElement('canvas');
    this.source.width = SCREEN_WIDTH;
    this.source.height = SCREEN_HEIGHT;
    this.sourceCtx = this.source.getContext('2d', { alpha: false });

    this.imageData = this.sourceCtx.createImageData(SCREEN_WIDTH, SCREEN_HEIGHT);
    this.pixels = new Uint32Array(this.imageData.data.buffer);

    this.palette = buildPalette('default');
    this.scaleMode = 'fit';
    this.aspect = 'square';
    this.smoothing = false;
    this.overscan = true;
    this.crtFilter = false;

    this.destRect = { x: 0, y: 0, width: 0, height: 0 };
    this.resize();
  }

  setPalette(name) {
    this.palette = buildPalette(name);
  }

  setOptions({ scaleMode, aspect, smoothing, overscan, crtFilter }) {
    if (scaleMode !== undefined) this.scaleMode = scaleMode;
    if (aspect !== undefined) this.aspect = aspect;
    if (smoothing !== undefined) this.smoothing = smoothing;
    if (overscan !== undefined) this.overscan = overscan;
    if (crtFilter !== undefined) this.crtFilter = crtFilter;
    this.resize();
  }

  /** Match the backing store to the element's CSS size and device pixel ratio. */
  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const width = Math.max(1, Math.round(rect.width * dpr));
    const height = Math.max(1, Math.round(rect.height * dpr));

    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }

    this.computeDestRect(width, height);
    this.ctx.imageSmoothingEnabled = this.smoothing;
  }

  computeDestRect(width, height) {
    const srcW = SCREEN_WIDTH;
    const srcH = this.overscan ? SCREEN_HEIGHT - OVERSCAN_TOP - OVERSCAN_BOTTOM : SCREEN_HEIGHT;

    // 8:7 pixel aspect reproduces the shape of the image on a CRT.
    const pixelAspect = this.aspect === 'ntsc' ? 8 / 7 : 1;
    const logicalW = srcW * pixelAspect;

    let scale;
    if (this.scaleMode === 'fill') {
      scale = Math.max(width / logicalW, height / srcH);
    } else {
      scale = Math.min(width / logicalW, height / srcH);
      if (this.scaleMode === 'integer' && scale >= 1) scale = Math.floor(scale);
    }

    const destW = Math.round(logicalW * scale);
    const destH = Math.round(srcH * scale);

    this.destRect = {
      x: Math.round((width - destW) / 2),
      y: Math.round((height - destH) / 2),
      width: destW,
      height: destH,
    };
  }

  /** Convert palette indices to RGB and present the frame. */
  render(frameBuffer, emphasis = 0) {
    const palette = this.palette;
    const pixels = this.pixels;
    const base = emphasis << 6;

    for (let i = 0; i < frameBuffer.length; i++) {
      pixels[i] = palette[base | frameBuffer[i]];
    }

    this.sourceCtx.putImageData(this.imageData, 0, 0);
    this.present();
  }

  present() {
    const ctx = this.ctx;
    const { x, y, width, height } = this.destRect;

    ctx.imageSmoothingEnabled = this.smoothing;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);

    const sy = this.overscan ? OVERSCAN_TOP : 0;
    const sh = this.overscan ? SCREEN_HEIGHT - OVERSCAN_TOP - OVERSCAN_BOTTOM : SCREEN_HEIGHT;

    ctx.drawImage(this.source, 0, sy, SCREEN_WIDTH, sh, x, y, width, height);

    if (this.crtFilter) this.drawScanlines();
  }

  drawScanlines() {
    const { x, y, width, height } = this.destRect;
    const lines = this.overscan ? SCREEN_HEIGHT - OVERSCAN_TOP - OVERSCAN_BOTTOM : SCREEN_HEIGHT;
    const lineHeight = height / lines;
    if (lineHeight < 2) return;   // too small to look like anything but noise

    const ctx = this.ctx;
    ctx.save();
    ctx.globalAlpha = 0.18;
    ctx.fillStyle = '#000';
    for (let i = 0; i < lines; i++) {
      ctx.fillRect(x, y + i * lineHeight + lineHeight * 0.6, width, lineHeight * 0.4);
    }
    ctx.restore();
  }

  clear() {
    this.ctx.fillStyle = '#000';
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }

  /** A small PNG data URL of the current frame, used for save-state thumbnails. */
  captureThumbnail(width = 128) {
    const canvas = document.createElement('canvas');
    const srcH = SCREEN_HEIGHT - OVERSCAN_TOP - OVERSCAN_BOTTOM;
    canvas.width = width;
    canvas.height = Math.round(width * srcH / SCREEN_WIDTH);
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(this.source, 0, OVERSCAN_TOP, SCREEN_WIDTH, srcH,
      0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  }
}
