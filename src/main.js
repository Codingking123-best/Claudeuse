// Application shell: canvas, audio, touch pad, keyboard, saves and the frame
// loop. Written to work from a local file:// page, which rules out fetch(),
// service workers and IndexedDB — the demo ROM is embedded at build time and
// persistence uses localStorage.

import { GBA, SCREEN_WIDTH, SCREEN_HEIGHT, FRAME_RATE, KEY_NAMES } from './gba.js';

const FRAME_MS = 1000 / FRAME_RATE;
const SAVE_SLOTS = 4;
const SETTINGS_KEY = 'gba-emulator:settings';
const SAVE_PREFIX = 'gba-emulator:save:';

// The audio worklet keeps its own queue and drains it on the audio thread.
const WORKLET_SOURCE = `
class GBAProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 32768;
    this.buffer = new Float32Array(this.capacity);
    this.read = 0;
    this.write = 0;
    this.last = 0;
    this.reports = 0;
    this.port.onmessage = (event) => {
      const data = event.data;
      if (data.type === 'samples') {
        for (let i = 0; i < data.samples.length; i++) {
          const next = (this.write + 1) % this.capacity;
          if (next === this.read) break;
          this.buffer[this.write] = data.samples[i];
          this.write = next;
        }
      } else if (data.type === 'flush') {
        this.read = this.write = 0;
        this.last = 0;
      }
    };
  }
  process(inputs, outputs) {
    const channel = outputs[0][0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i++) {
      if (this.read !== this.write) {
        this.last = this.buffer[this.read];
        this.read = (this.read + 1) % this.capacity;
      } else {
        this.last *= 0.98;
      }
      channel[i] = this.last;
    }
    for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(channel);
    if (++this.reports >= 16) {
      this.reports = 0;
      this.port.postMessage({ queued: (this.write - this.read + this.capacity) % this.capacity });
    }
    return true;
  }
}
registerProcessor('gba-audio', GBAProcessor);
`;

const DEFAULT_SETTINGS = {
  volume: 0.6,
  muted: false,
  scaleMode: 'fit',
  smoothing: false,
  showFps: false,
  controlOpacity: 0.55,
  controlScale: 1,
  haptics: true,
  turboRate: 10,
};

const KEYMAP = {
  ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
  KeyW: 'up', KeyS: 'down', KeyA: 'left', KeyD: 'right',
  KeyX: 'a', KeyZ: 'b', KeyK: 'a', KeyJ: 'b',
  KeyQ: 'l', KeyE: 'r', Enter: 'start',
  ShiftRight: 'select', ShiftLeft: 'select', Backspace: 'select',
};

class App {
  constructor() {
    this.gba = new GBA();
    this.settings = loadSettings();

    this.paused = true;
    this.romName = '';
    this.romHash = '';

    this.accumulator = 0;
    this.lastTime = 0;
    this.frameScale = 1;
    this.fastForward = false;
    this.fpsFrames = 0;
    this.fpsTime = 0;

    this.touchMask = 0;
    this.keyboardMask = 0;
    this.gamepadMask = 0;

    this.states = new Map();     // slot -> { state, thumbnail, created }
    this.audio = null;
    this.audioQueued = 0;
    this.wakeLock = null;
  }

  // ---- Start-up ----

  init() {
    this.cacheElements();
    this.setupCanvas();
    this.setupTouch();
    this.setupKeyboard();
    this.setupUI();
    this.applySettings();
    this.buildSaveSlots();

    window.addEventListener('resize', () => this.resizeCanvas());
    window.addEventListener('orientationchange', () => {
      setTimeout(() => this.resizeCanvas(), 250);
    });
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && !this.paused) {
        this.wasPlaying = true;
        this.pause();
      } else if (!document.hidden && this.wasPlaying) {
        this.wasPlaying = false;
        this.resume();
      }
    });
    window.addEventListener('beforeunload', () => this.flushSave());

    this.setupDragAndDrop();

    this.lastTime = performance.now();
    requestAnimationFrame((t) => this.loop(t));

    this.setStatus('Open a ROM, or try the demo');
  }

  cacheElements() {
    const $ = (id) => document.getElementById(id);
    this.el = {
      canvas: $('screen'), stage: $('stage'), status: $('status'),
      title: $('rom-title'), fps: $('fps'), toast: $('toast'),
      controls: $('controls'), menu: $('menu'),
      fileInput: $('file-input'), states: $('save-states'),
      settings: {
        volume: $('set-volume'), muted: $('set-muted'),
        scaleMode: $('set-scale'), smoothing: $('set-smoothing'),
        showFps: $('set-fps'), controlOpacity: $('set-opacity'),
        controlScale: $('set-control-scale'), haptics: $('set-haptics'),
        turboRate: $('set-turbo'),
      },
    };
  }

  setupCanvas() {
    this.ctx = this.el.canvas.getContext('2d', { alpha: false });
    this.source = document.createElement('canvas');
    this.source.width = SCREEN_WIDTH;
    this.source.height = SCREEN_HEIGHT;
    this.sourceCtx = this.source.getContext('2d', { alpha: false });
    this.imageData = this.sourceCtx.createImageData(SCREEN_WIDTH, SCREEN_HEIGHT);
    this.pixels = new Uint32Array(this.imageData.data.buffer);
    this.resizeCanvas();
  }

  resizeCanvas() {
    const canvas = this.el.canvas;
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    const width = Math.max(1, Math.round(rect.width * dpr));
    const height = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }

    let scale;
    if (this.settings.scaleMode === 'fill') {
      scale = Math.max(width / SCREEN_WIDTH, height / SCREEN_HEIGHT);
    } else {
      scale = Math.min(width / SCREEN_WIDTH, height / SCREEN_HEIGHT);
      if (this.settings.scaleMode === 'integer' && scale >= 1) scale = Math.floor(scale);
    }

    const destWidth = Math.round(SCREEN_WIDTH * scale);
    const destHeight = Math.round(SCREEN_HEIGHT * scale);
    this.dest = {
      x: Math.round((width - destWidth) / 2),
      y: Math.round((height - destHeight) / 2),
      width: destWidth,
      height: destHeight,
    };
    this.present();
  }

  present() {
    const ctx = this.ctx;
    ctx.imageSmoothingEnabled = this.settings.smoothing;
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, this.el.canvas.width, this.el.canvas.height);
    const { x, y, width, height } = this.dest;
    ctx.drawImage(this.source, 0, 0, SCREEN_WIDTH, SCREEN_HEIGHT, x, y, width, height);
  }

  render() {
    this.pixels.set(this.gba.framebuffer);
    this.sourceCtx.putImageData(this.imageData, 0, 0);
    this.present();
  }

  // ---- Input ----

  setupTouch() {
    const root = this.el.controls;
    this.pointers = new Map();
    this.zones = [];
    this.rectsValid = false;
    this.turboMask = 0;
    this.turboPhase = false;
    this.turboTimer = null;

    const refresh = () => {
      this.zones = Array.from(root.querySelectorAll('[data-button]')).map((element) => ({
        element,
        name: element.dataset.button,
        type: element.dataset.zone || 'button',
        turbo: element.dataset.turbo === 'true',
        rect: null,
      }));
      this.rectsValid = false;
    };
    refresh();

    const options = { passive: false };
    root.addEventListener('pointerdown', (e) => this.handlePointer(e, 'down'), options);
    root.addEventListener('pointermove', (e) => this.handlePointer(e, 'move'), options);
    root.addEventListener('pointerup', (e) => this.handlePointer(e, 'up'), options);
    root.addEventListener('pointercancel', (e) => this.handlePointer(e, 'up'), options);
    root.addEventListener('touchstart', (e) => e.preventDefault(), options);
    root.addEventListener('touchmove', (e) => e.preventDefault(), options);
    root.addEventListener('contextmenu', (e) => e.preventDefault());

    window.addEventListener('resize', () => { this.rectsValid = false; });
    if ('ResizeObserver' in window) {
      new ResizeObserver(() => { this.rectsValid = false; }).observe(root);
    }
  }

  handlePointer(event, phase) {
    event.preventDefault();
    if (phase === 'up') {
      this.pointers.delete(event.pointerId);
    } else {
      if (phase === 'move' && !this.pointers.has(event.pointerId)) return;
      if (!this.rectsValid) {
        for (const zone of this.zones) zone.rect = zone.element.getBoundingClientRect();
        this.rectsValid = true;
      }
      const previous = this.pointers.get(event.pointerId);
      const hit = this.hitTest(event.clientX, event.clientY);
      if (hit.size > 0 && (!previous || !sameSet(previous, hit))) this.vibrate(6);
      this.pointers.set(event.pointerId, hit);
    }
    this.recomputeTouch();
  }

  hitTest(x, y) {
    const result = new Set();
    for (const zone of this.zones) {
      const rect = zone.rect;
      if (!rect || rect.width === 0) continue;
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;

      if (zone.type === 'dpad') {
        const cx = rect.left + rect.width / 2;
        const cy = rect.top + rect.height / 2;
        const dx = (x - cx) / (rect.width / 2);
        const dy = (y - cy) / (rect.height / 2);
        if (Math.hypot(dx, dy) < 0.28) continue;
        // Eight 45-degree wedges, so diagonals get their own zone.
        const sector = (Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) + 8) % 8;
        for (const name of [
          ['right'], ['right', 'down'], ['down'], ['left', 'down'],
          ['left'], ['left', 'up'], ['up'], ['right', 'up'],
        ][sector]) result.add(name);
      } else {
        result.add(zone.turbo ? `turbo:${zone.name}` : zone.name);
      }
    }
    return result;
  }

  recomputeTouch() {
    let mask = 0;
    let turbo = 0;
    const active = new Set();

    for (const buttons of this.pointers.values()) {
      for (const name of buttons) {
        active.add(name);
        if (name.startsWith('turbo:')) turbo |= bitFor(name.slice(6));
        else mask |= bitFor(name);
      }
    }

    this.touchMask = mask;
    this.turboMask = turbo;

    for (const zone of this.zones) {
      if (zone.type === 'dpad') {
        for (const direction of ['up', 'down', 'left', 'right']) {
          const element = zone.element.querySelector(`[data-dir="${direction}"]`);
          if (element) element.classList.toggle('is-pressed', active.has(direction));
        }
      } else {
        const key = zone.turbo ? `turbo:${zone.name}` : zone.name;
        zone.element.classList.toggle('is-pressed', active.has(key));
      }
    }

    this.updateTurbo();
    this.updateKeys();
  }

  updateTurbo() {
    if (this.turboMask === 0) {
      if (this.turboTimer !== null) {
        clearInterval(this.turboTimer);
        this.turboTimer = null;
      }
      this.turboPhase = false;
      return;
    }
    if (this.turboTimer !== null) return;
    this.turboPhase = true;
    this.turboTimer = setInterval(() => {
      this.turboPhase = !this.turboPhase;
      this.updateKeys();
    }, Math.max(20, 1000 / (this.settings.turboRate * 2)));
  }

  setupKeyboard() {
    this.held = new Set();

    window.addEventListener('keydown', (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const target = event.target;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT')) return;

      switch (event.code) {
        case 'Escape': event.preventDefault(); this.toggleMenu(); return;
        case 'KeyP': event.preventDefault(); this.togglePause(); return;
        case 'Space': event.preventDefault(); this.fastForward = true; return;
        case 'F5': event.preventDefault(); this.saveState(1); return;
        case 'F8': event.preventDefault(); this.loadState(1); return;
        default: break;
      }

      if (!KEYMAP[event.code]) return;
      event.preventDefault();
      this.held.add(event.code);
      this.recomputeKeyboard();
    });

    window.addEventListener('keyup', (event) => {
      if (event.code === 'Space') { this.fastForward = false; return; }
      if (!KEYMAP[event.code]) return;
      event.preventDefault();
      this.held.delete(event.code);
      this.recomputeKeyboard();
    });

    window.addEventListener('blur', () => {
      this.held.clear();
      this.recomputeKeyboard();
    });
  }

  recomputeKeyboard() {
    let mask = 0;
    for (const code of this.held) mask |= bitFor(KEYMAP[code]);
    this.keyboardMask = mask;
    this.updateKeys();
  }

  pollGamepad() {
    if (!navigator.getGamepads) return;
    let mask = 0;
    for (const pad of navigator.getGamepads()) {
      if (!pad || !pad.connected) continue;
      const pressed = (index) => pad.buttons[index] && pad.buttons[index].pressed;
      if (pressed(0) || pressed(1)) mask |= bitFor('a');
      if (pressed(2) || pressed(3)) mask |= bitFor('b');
      if (pressed(4) || pressed(6)) mask |= bitFor('l');
      if (pressed(5) || pressed(7)) mask |= bitFor('r');
      if (pressed(8)) mask |= bitFor('select');
      if (pressed(9)) mask |= bitFor('start');
      if (pressed(12)) mask |= bitFor('up');
      if (pressed(13)) mask |= bitFor('down');
      if (pressed(14)) mask |= bitFor('left');
      if (pressed(15)) mask |= bitFor('right');
      const [ax, ay] = pad.axes;
      if (typeof ax === 'number' && Math.abs(ax) > 0.45) mask |= bitFor(ax > 0 ? 'right' : 'left');
      if (typeof ay === 'number' && Math.abs(ay) > 0.45) mask |= bitFor(ay > 0 ? 'down' : 'up');
    }
    if (mask !== this.gamepadMask) {
      this.gamepadMask = mask;
      this.updateKeys();
    }
  }

  updateKeys() {
    let mask = this.touchMask | this.keyboardMask | this.gamepadMask;
    if (this.turboPhase) mask |= this.turboMask;
    // Real hardware cannot report both directions of an axis at once.
    if ((mask & 0x30) === 0x30) mask &= ~0x30;
    if ((mask & 0xc0) === 0xc0) mask &= ~0xc0;
    this.gba.setKeys(mask);
  }

  vibrate(ms) {
    if (!this.settings.haptics || !navigator.vibrate) return;
    try { navigator.vibrate(ms); } catch { /* unsupported */ }
  }

  // ---- Audio ----

  async initAudio() {
    if (this.audio) return;
    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) return;

    const context = new Ctor({ latencyHint: 'interactive' });
    const gain = context.createGain();
    gain.gain.value = this.settings.muted ? 0 : this.settings.volume;
    gain.connect(context.destination);

    let node = null;
    if (context.audioWorklet) {
      // A blob URL works from file://, where a module URL would not.
      const url = URL.createObjectURL(new Blob([WORKLET_SOURCE], { type: 'application/javascript' }));
      try {
        await context.audioWorklet.addModule(url);
        node = new AudioWorkletNode(context, 'gba-audio', {
          numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1],
        });
        node.port.onmessage = (event) => { this.audioQueued = event.data.queued; };
        node.connect(gain);
      } catch {
        node = null;
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    if (!node) {
      // Older mobile browsers only have the deprecated processor node.
      const fallback = context.createScriptProcessor(2048, 0, 1);
      const scratch = new Float32Array(2048);
      fallback.onaudioprocess = (event) => {
        this.gba.apu.readSamples(scratch);
        event.outputBuffer.getChannelData(0).set(scratch);
      };
      fallback.connect(gain);
      node = fallback;
      this.audioFallback = true;
    }

    this.audio = { context, gain, node };
    this.gba.apu.setSampleRate(context.sampleRate);
    this.scratch = new Float32Array(4096);
  }

  pumpAudio() {
    if (!this.audio || this.audioFallback) return;
    let available = this.gba.apu.available;
    while (available > 0) {
      const count = Math.min(available, this.scratch.length);
      const view = count === this.scratch.length ? this.scratch : this.scratch.subarray(0, count);
      this.gba.apu.readSamples(view);
      this.audio.node.port.postMessage({ type: 'samples', samples: view.slice() });
      available -= count;
    }
  }

  flushAudio() {
    this.gba.apu.clearBuffer();
    this.audioQueued = 0;
    if (this.audio && !this.audioFallback) {
      this.audio.node.port.postMessage({ type: 'flush' });
    }
  }

  // ---- ROM loading ----

  async loadRom(data, name) {
    this.flushSave();
    try {
      const header = this.gba.loadROM(data);
      this.romName = name || header.title || 'Untitled';
      this.romHash = header.hash;
      this.states.clear();
      this.loadBatterySave();
      this.el.title.textContent = this.romName;
      this.setStatus('');
      this.closeMenu();
      this.buildSaveSlots();
      await this.resume();
      this.toast(`${this.romName} — ${header.saveType === 'none' ? 'no save chip' : header.saveType}`);
    } catch (error) {
      this.showError(error);
    }
  }

  async loadFile(file) {
    try {
      const buffer = await file.arrayBuffer();
      await this.loadRom(new Uint8Array(buffer), file.name.replace(/\.(gba|bin|agb)$/i, ''));
    } catch (error) {
      this.showError(error);
    }
  }

  loadDemo() {
    const encoded = window.__GBA_DEMO_ROM__;
    if (!encoded) {
      this.showError(new Error('No demo ROM is bundled in this build.'));
      return;
    }
    const binary = atob(encoded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    this.loadRom(bytes, 'Test Pattern (demo)');
  }

  setupDragAndDrop() {
    const root = document.getElementById('app');
    for (const type of ['dragenter', 'dragover']) {
      root.addEventListener(type, (e) => { e.preventDefault(); root.classList.add('drag-over'); });
    }
    for (const type of ['dragleave', 'drop']) {
      root.addEventListener(type, (e) => {
        e.preventDefault();
        if (type === 'dragleave' && e.relatedTarget) return;
        root.classList.remove('drag-over');
      });
    }
    root.addEventListener('drop', (e) => {
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) this.loadFile(file);
    });
  }

  // ---- Battery saves ----

  /**
   * Save data goes to localStorage, which is the only storage a file:// page
   * can rely on. Anything larger than the quota falls back to manual export.
   */
  flushSave() {
    if (!this.gba.loaded || !this.gba.saveDirty) return;
    const data = this.gba.saveData;
    if (!data) return;
    try {
      localStorage.setItem(SAVE_PREFIX + this.romHash, bytesToBase64(data));
      this.gba.markSaveClean();
    } catch {
      // Quota exceeded, or storage disabled in this context.
    }
  }

  loadBatterySave() {
    try {
      const stored = localStorage.getItem(SAVE_PREFIX + this.romHash);
      if (stored) this.gba.loadSaveData(base64ToBytes(stored));
    } catch { /* storage unavailable */ }
  }

  exportSave() {
    const data = this.gba.saveData;
    if (!data) { this.toast('This ROM has no save memory'); return; }
    download(`${this.romName}.sav`, data);
  }

  importSave(file) {
    file.arrayBuffer().then((buffer) => {
      this.gba.loadSaveData(new Uint8Array(buffer));
      this.toast('Save file imported');
    });
  }

  // ---- Save states ----

  buildSaveSlots() {
    const container = this.el.states;
    container.innerHTML = '';
    for (let slot = 1; slot <= SAVE_SLOTS; slot++) {
      const entry = this.states.get(slot);
      const card = document.createElement('div');
      card.className = 'state-slot';
      card.innerHTML = `
        <div class="state-thumb">${entry
          ? `<img src="${entry.thumbnail}" alt="Slot ${slot}">`
          : '<span>Empty</span>'}</div>
        <div class="state-meta"><strong>Slot ${slot}</strong></div>
        <div class="state-actions">
          <button class="btn small" data-save="${slot}">Save</button>
          <button class="btn small" data-load="${slot}"${entry ? '' : ' disabled'}>Load</button>
        </div>`;
      container.appendChild(card);
    }
  }

  saveState(slot) {
    if (!this.gba.loaded) { this.toast('No ROM loaded'); return; }
    try {
      const state = this.gba.saveState();
      this.states.set(slot, { state, thumbnail: this.captureThumbnail(), created: Date.now() });
      this.buildSaveSlots();
      this.toast(`Saved to slot ${slot}`);
    } catch (error) {
      this.showError(error);
    }
  }

  loadState(slot) {
    const entry = this.states.get(slot);
    if (!entry) { this.toast(`Slot ${slot} is empty`); return; }
    try {
      this.gba.loadState(entry.state);
      this.flushAudio();
      this.render();
      this.closeMenu();
      this.toast(`Loaded slot ${slot}`);
    } catch (error) {
      this.showError(error);
    }
  }

  captureThumbnail() {
    const canvas = document.createElement('canvas');
    canvas.width = 120;
    canvas.height = 80;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(this.source, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/png');
  }

  // ---- Playback ----

  async resume() {
    if (!this.gba.loaded) return;
    try {
      await this.initAudio();
      if (this.audio && this.audio.context.state === 'suspended') {
        await this.audio.context.resume();
      }
    } catch { /* audio needs a gesture; the emulator still runs */ }

    this.paused = false;
    this.accumulator = 0;
    this.lastTime = performance.now();
    this.flushAudio();
    this.setStatus('');
    this.requestWakeLock();
  }

  pause() {
    this.paused = true;
    this.setStatus('Paused');
    this.flushSave();
    if (this.audio) this.audio.context.suspend().catch(() => {});
    this.releaseWakeLock();
  }

  togglePause() {
    if (!this.gba.loaded) { this.openMenu(); return; }
    if (this.paused) this.resume(); else this.pause();
  }

  reset() {
    if (!this.gba.loaded) return;
    this.gba.reset();
    this.flushAudio();
    this.closeMenu();
    this.toast('Reset');
  }

  loop(now) {
    requestAnimationFrame((t) => this.loop(t));

    const elapsed = Math.min(now - this.lastTime, 250);
    this.lastTime = now;
    if (this.paused || !this.gba.loaded) return;

    this.pollGamepad();

    // Nudge the frame duration slightly so the audio queue stays level; this
    // absorbs the mismatch between the display, the audio clock and 59.73Hz.
    if (this.audio && !this.audioFallback && !this.settings.muted) {
      const target = this.audio.context.sampleRate * 0.05;
      if (this.audioQueued < target * 0.6) this.frameScale = 0.99;
      else if (this.audioQueued > target * 1.8) this.frameScale = 1.01;
      else this.frameScale = 1;
    } else {
      this.frameScale = 1;
    }

    const frameTime = FRAME_MS * this.frameScale;
    this.accumulator += elapsed;

    const maxFrames = this.fastForward ? 8 : 4;
    let frames = 0;
    while (this.accumulator >= frameTime && frames < maxFrames) {
      this.gba.runFrame();
      this.pumpAudio();
      this.accumulator -= this.fastForward ? frameTime / 3 : frameTime;
      frames++;
    }
    if (frames >= maxFrames) this.accumulator = 0;

    if (frames > 0) this.render();

    this.fpsFrames += frames;
    if (now - this.fpsTime >= 500) {
      const fps = Math.round((this.fpsFrames * 1000) / (now - this.fpsTime));
      this.fpsFrames = 0;
      this.fpsTime = now;
      if (this.settings.showFps) this.el.fps.textContent = `${fps} fps`;
      // Persist battery saves periodically rather than on every write.
      this.flushSave();
    }
  }

  // ---- Chrome ----

  setupUI() {
    const on = (id, handler) => {
      const element = document.getElementById(id);
      if (element) element.addEventListener('click', handler);
    };

    on('btn-menu', () => this.toggleMenu());
    on('btn-close-menu', () => this.closeMenu());
    on('btn-load', () => this.el.fileInput.click());
    on('btn-demo', () => this.loadDemo());
    on('btn-pause', () => this.togglePause());
    on('btn-reset', () => this.reset());
    on('btn-export-save', () => this.exportSave());
    on('btn-import-save', () => document.getElementById('save-input').click());
    on('btn-fullscreen', () => this.toggleFullscreen());

    this.el.menu.addEventListener('click', (event) => {
      if (event.target === this.el.menu) this.closeMenu();
    });

    this.el.fileInput.addEventListener('change', (event) => {
      const file = event.target.files && event.target.files[0];
      if (file) this.loadFile(file);
      event.target.value = '';
    });

    document.getElementById('save-input').addEventListener('change', (event) => {
      const file = event.target.files && event.target.files[0];
      if (file) this.importSave(file);
      event.target.value = '';
    });

    this.el.states.addEventListener('click', (event) => {
      const button = event.target.closest('button');
      if (!button) return;
      if (button.dataset.save) this.saveState(Number(button.dataset.save));
      else if (button.dataset.load) this.loadState(Number(button.dataset.load));
    });

    const forward = document.getElementById('btn-fast-forward');
    forward.addEventListener('pointerdown', (e) => { e.preventDefault(); this.fastForward = true; });
    for (const type of ['pointerup', 'pointercancel', 'pointerleave']) {
      forward.addEventListener(type, () => { this.fastForward = false; });
    }

    this.el.stage.addEventListener('click', () => {
      if (this.gba.loaded && this.paused && !this.el.menu.classList.contains('is-open')) {
        this.resume();
      }
    });

    this.bindSettings();
  }

  bindSettings() {
    const s = this.el.settings;
    const bind = (element, key, read) => {
      if (!element) return;
      if (element.type === 'checkbox') element.checked = Boolean(this.settings[key]);
      else element.value = this.settings[key];
      element.addEventListener(element.type === 'range' ? 'input' : 'change', () => {
        this.settings[key] = read(element);
        this.applySettings();
        saveSettings(this.settings);
      });
    };

    bind(s.volume, 'volume', (e) => Number(e.value));
    bind(s.muted, 'muted', (e) => e.checked);
    bind(s.scaleMode, 'scaleMode', (e) => e.value);
    bind(s.smoothing, 'smoothing', (e) => e.checked);
    bind(s.showFps, 'showFps', (e) => e.checked);
    bind(s.controlOpacity, 'controlOpacity', (e) => Number(e.value));
    bind(s.controlScale, 'controlScale', (e) => Number(e.value));
    bind(s.haptics, 'haptics', (e) => e.checked);
    bind(s.turboRate, 'turboRate', (e) => Number(e.value));
  }

  applySettings() {
    const s = this.settings;
    if (this.audio) this.audio.gain.gain.value = s.muted ? 0 : s.volume;
    this.el.controls.style.setProperty('--control-opacity', String(s.controlOpacity));
    this.el.controls.style.setProperty('--control-scale', String(s.controlScale));
    this.el.fps.classList.toggle('is-hidden', !s.showFps);
    this.rectsValid = false;
    this.resizeCanvas();
  }

  openMenu() {
    this.el.menu.classList.add('is-open');
    this.pointers.clear();
    this.recomputeTouch();
  }

  closeMenu() {
    this.el.menu.classList.remove('is-open');
    this.rectsValid = false;
  }

  toggleMenu() {
    if (this.el.menu.classList.contains('is-open')) this.closeMenu();
    else this.openMenu();
  }

  async toggleFullscreen() {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen({ navigationUI: 'hide' });
        if (screen.orientation && screen.orientation.lock) {
          screen.orientation.lock('landscape').catch(() => {});
        }
      } else {
        await document.exitFullscreen();
      }
    } catch {
      this.toast('Fullscreen is not available here');
    }
    setTimeout(() => this.resizeCanvas(), 150);
  }

  async requestWakeLock() {
    if (!navigator.wakeLock || this.wakeLock) return;
    try {
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => { this.wakeLock = null; });
    } catch { /* denied or unsupported */ }
  }

  releaseWakeLock() {
    if (!this.wakeLock) return;
    this.wakeLock.release().catch(() => {});
    this.wakeLock = null;
  }

  setStatus(text) {
    this.el.status.textContent = text;
    this.el.status.classList.toggle('is-hidden', !text);
  }

  toast(message) {
    const element = this.el.toast;
    element.textContent = message;
    element.classList.add('is-visible');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => element.classList.remove('is-visible'), 2400);
  }

  showError(error) {
    console.error(error);
    const message = error instanceof Error ? error.message : String(error);
    this.toast(message);
    if (!this.gba.loaded) this.setStatus(message);
  }
}

// ---- Helpers ----

function bitFor(name) {
  const index = KEY_NAMES.indexOf(name);
  return index < 0 ? 0 : (1 << index);
}

function sameSet(a, b) {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToBytes(text) {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function download(name, bytes) {
  const url = URL.createObjectURL(new Blob([bytes], { type: 'application/octet-stream' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function loadSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_KEY);
    return raw ? { ...DEFAULT_SETTINGS, ...JSON.parse(raw) } : { ...DEFAULT_SETTINGS };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(settings) {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch { /* storage disabled */ }
}

const app = new App();
app.init();
window.app = app;
