// Application shell: owns the emulator instance, the frame loop, the touch
// controls and the menu UI.

import { NES, FRAME_RATE } from './nes.js';
import { Display } from './display.js';
import { AudioBackend } from './audio.js';
import { TouchControls } from './touch.js';
import { KeyboardInput, GamepadInput } from './input.js';
import { sanitizeDpad } from './controller.js';
import { PALETTE_PRESETS } from './palette.js';
import { RomError } from './cartridge.js';
import * as storage from './storage.js';

const FRAME_MS = 1000 / FRAME_RATE;
const SAVE_SLOTS = 4;

class App {
  constructor() {
    this.nes = new NES();
    this.audio = new AudioBackend();
    this.settings = storage.loadSettings();

    this.paused = true;
    this.running = false;
    this.fastForward = false;
    this.currentRom = null;      // { hash, name, size, mapper }

    this.accumulator = 0;
    this.lastTime = 0;
    this.frameTimeScale = 1;     // audio-driven drift correction
    this.fpsFrames = 0;
    this.fpsTime = 0;
    this.fps = 0;
    this.slowFrames = 0;

    this.touchMask = 0;
    this.keyboardMask = 0;
    this.gamepadMask = 0;

    this.saveRamTimer = null;
    this.wakeLock = null;
  }

  async init() {
    this.cacheElements();
    this.display = new Display(this.el.canvas);
    this.setupInput();
    this.setupUI();
    this.applySettings();

    window.addEventListener('resize', () => this.handleResize());
    window.addEventListener('orientationchange', () => {
      // iOS reports stale dimensions until after the rotation settles.
      setTimeout(() => this.handleResize(), 250);
    });
    document.addEventListener('visibilitychange', () => this.handleVisibility());

    this.setupDragAndDrop();
    this.setupFileHandler();
    this.registerServiceWorker();

    await this.refreshLibrary();
    await this.restoreLastSession();

    this.running = true;
    this.lastTime = performance.now();
    requestAnimationFrame((t) => this.loop(t));
  }

  cacheElements() {
    const $ = (id) => document.getElementById(id);
    this.el = {
      canvas: $('screen'),
      stage: $('stage'),
      title: $('rom-title'),
      fps: $('fps'),
      status: $('status'),
      controls: $('controls'),
      menu: $('menu'),
      menuButton: $('btn-menu'),
      closeMenu: $('btn-close-menu'),
      fileInput: $('file-input'),
      loadButton: $('btn-load'),
      demoButton: $('btn-demo'),
      library: $('library'),
      libraryEmpty: $('library-empty'),
      states: $('save-states'),
      btnPause: $('btn-pause'),
      btnReset: $('btn-reset'),
      btnEject: $('btn-eject'),
      btnFullscreen: $('btn-fullscreen'),
      btnFastForward: $('btn-fast-forward'),
      dropZone: $('app'),
      toast: $('toast'),
      settings: {
        volume: $('set-volume'),
        muted: $('set-muted'),
        palette: $('set-palette'),
        scaleMode: $('set-scale'),
        aspect: $('set-aspect'),
        crt: $('set-crt'),
        smoothing: $('set-smoothing'),
        showFps: $('set-fps'),
        opacity: $('set-opacity'),
        controlScale: $('set-control-scale'),
        haptics: $('set-haptics'),
        turboRate: $('set-turbo'),
        showTurbo: $('set-show-turbo'),
        deadzone: $('set-deadzone'),
        autoSave: $('set-autosave'),
      },
    };
  }

  // ---- Input wiring ----

  setupInput() {
    this.touch = new TouchControls(this.el.controls, {
      onChange: (mask) => {
        this.touchMask = mask;
        this.updateController();
      },
    });

    this.keyboard = new KeyboardInput({
      onChange: (mask) => {
        this.keyboardMask = mask;
        this.updateController();
      },
      turboRate: this.settings.turboRate,
    });

    this.gamepad = new GamepadInput({
      onChange: (mask) => {
        this.gamepadMask = mask;
        this.updateController();
      },
      onConnectionChange: (connected) => {
        if (connected) this.toast('Gamepad connected');
      },
      turboRate: this.settings.turboRate,
    });

    // Global shortcuts that are not controller buttons.
    window.addEventListener('keydown', (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'SELECT')) return;

      switch (e.code) {
        case 'Escape': this.toggleMenu(); break;
        case 'KeyP': this.togglePause(); break;
        case 'KeyR': if (e.shiftKey) this.reset(); break;
        case 'Space': e.preventDefault(); this.setFastForward(true); break;
        case 'F5': e.preventDefault(); this.saveState(1); break;
        case 'F8': e.preventDefault(); this.loadState(1); break;
        default: break;
      }
    });
    window.addEventListener('keyup', (e) => {
      if (e.code === 'Space') this.setFastForward(false);
    });
  }

  updateController() {
    const mask = sanitizeDpad(this.touchMask | this.keyboardMask | this.gamepadMask);
    this.nes.controllers[0].setState(mask);
  }

  // ---- UI wiring ----

  setupUI() {
    this.el.menuButton.addEventListener('click', () => this.toggleMenu());
    this.el.closeMenu.addEventListener('click', () => this.closeMenu());
    this.el.menu.addEventListener('click', (e) => {
      if (e.target === this.el.menu) this.closeMenu();
    });

    this.el.loadButton.addEventListener('click', () => this.el.fileInput.click());
    this.el.demoButton.addEventListener('click', () => this.loadDemo());
    this.el.fileInput.addEventListener('change', async (e) => {
      const file = e.target.files && e.target.files[0];
      if (file) await this.loadFile(file);
      e.target.value = '';
    });

    this.el.btnPause.addEventListener('click', () => this.togglePause());
    this.el.btnReset.addEventListener('click', () => this.reset());
    this.el.btnEject.addEventListener('click', () => this.eject());
    this.el.btnFullscreen.addEventListener('click', () => this.toggleFullscreen());

    const ff = this.el.btnFastForward;
    ff.addEventListener('pointerdown', (e) => { e.preventDefault(); this.setFastForward(true); });
    ff.addEventListener('pointerup', () => this.setFastForward(false));
    ff.addEventListener('pointercancel', () => this.setFastForward(false));
    ff.addEventListener('pointerleave', () => this.setFastForward(false));

    this.bindSettings();
    this.buildSaveSlots();
  }

  bindSettings() {
    const s = this.el.settings;

    const bindRange = (element, key, transform = Number) => {
      if (!element) return;
      element.value = this.settings[key];
      element.addEventListener('input', () => {
        this.settings[key] = transform(element.value);
        this.applySettings();
        storage.saveSettings(this.settings);
      });
    };

    const bindCheck = (element, key) => {
      if (!element) return;
      element.checked = Boolean(this.settings[key]);
      element.addEventListener('change', () => {
        this.settings[key] = element.checked;
        this.applySettings();
        storage.saveSettings(this.settings);
      });
    };

    const bindSelect = (element, key) => {
      if (!element) return;
      element.value = this.settings[key];
      element.addEventListener('change', () => {
        this.settings[key] = element.value;
        this.applySettings();
        storage.saveSettings(this.settings);
      });
    };

    // Populate the palette picker from the preset table.
    if (s.palette) {
      s.palette.innerHTML = '';
      for (const [key, preset] of Object.entries(PALETTE_PRESETS)) {
        const option = document.createElement('option');
        option.value = key;
        option.textContent = preset.name;
        s.palette.appendChild(option);
      }
    }

    bindRange(s.volume, 'volume');
    bindCheck(s.muted, 'muted');
    bindSelect(s.palette, 'palette');
    bindSelect(s.scaleMode, 'scaleMode');
    bindSelect(s.aspect, 'aspect');
    bindCheck(s.crt, 'crtFilter');
    bindCheck(s.smoothing, 'smoothing');
    bindCheck(s.showFps, 'showFps');
    bindRange(s.opacity, 'controlOpacity');
    bindRange(s.controlScale, 'controlScale');
    bindCheck(s.haptics, 'hapticFeedback');
    bindRange(s.turboRate, 'turboRate');
    bindCheck(s.showTurbo, 'showTurbo');
    bindRange(s.deadzone, 'dpadDeadzone');
    bindCheck(s.autoSave, 'autoSave');
  }

  applySettings() {
    const s = this.settings;

    this.audio.setVolume(s.volume);
    this.audio.setMuted(s.muted);

    this.display.setPalette(s.palette);
    this.display.setOptions({
      scaleMode: s.scaleMode,
      aspect: s.aspect,
      smoothing: s.smoothing,
      crtFilter: s.crtFilter,
    });

    this.touch.setOptions({
      haptics: s.hapticFeedback,
      deadzone: s.dpadDeadzone,
      turboRate: s.turboRate,
      opacity: s.controlOpacity,
      scale: s.controlScale,
    });
    this.keyboard.setTurboRate(s.turboRate);
    this.gamepad.setTurboRate(s.turboRate);

    this.el.controls.classList.toggle('hide-turbo', !s.showTurbo);
    this.el.fps.classList.toggle('is-hidden', !s.showFps);

    // Re-present so palette/filter changes show up while paused.
    if (this.nes.loaded) this.display.render(this.nes.frameBuffer, this.nes.frameEmphasis);
  }

  buildSaveSlots() {
    this.el.states.innerHTML = '';
    for (let slot = 1; slot <= SAVE_SLOTS; slot++) {
      const card = document.createElement('div');
      card.className = 'state-slot';
      card.innerHTML = `
        <div class="state-thumb" data-thumb="${slot}"><span>Empty</span></div>
        <div class="state-meta"><strong>Slot ${slot}</strong><time data-time="${slot}"></time></div>
        <div class="state-actions">
          <button class="btn small" data-save="${slot}">Save</button>
          <button class="btn small" data-load="${slot}" disabled>Load</button>
          <button class="btn small danger" data-clear="${slot}" disabled>Clear</button>
        </div>`;
      this.el.states.appendChild(card);
    }

    this.el.states.addEventListener('click', async (e) => {
      const target = e.target.closest('button');
      if (!target) return;
      if (target.dataset.save) await this.saveState(Number(target.dataset.save));
      else if (target.dataset.load) await this.loadState(Number(target.dataset.load));
      else if (target.dataset.clear) await this.clearState(Number(target.dataset.clear));
    });
  }

  setupDragAndDrop() {
    const zone = this.el.dropZone;
    for (const type of ['dragenter', 'dragover']) {
      zone.addEventListener(type, (e) => {
        e.preventDefault();
        zone.classList.add('drag-over');
      });
    }
    for (const type of ['dragleave', 'drop']) {
      zone.addEventListener(type, (e) => {
        e.preventDefault();
        if (type === 'dragleave' && e.relatedTarget) return;
        zone.classList.remove('drag-over');
      });
    }
    zone.addEventListener('drop', async (e) => {
      const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      if (file) await this.loadFile(file);
    });
  }

  /** Installed PWAs can be launched with a .nes file; open it when they are. */
  setupFileHandler() {
    if (!('launchQueue' in window)) return;
    window.launchQueue.setConsumer(async (params) => {
      if (!params || !params.files || params.files.length === 0) return;
      try {
        const file = await params.files[0].getFile();
        await this.loadFile(file);
      } catch (error) {
        this.showError(error);
      }
    });
  }

  registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    if (location.protocol !== 'https:' && location.hostname !== 'localhost') return;
    navigator.serviceWorker.register('./sw.js').catch(() => {
      // Offline support is a nicety; failure here should not break the app.
    });
  }

  // ---- ROM loading ----

  /** Load the homebrew test-pattern ROM that ships with the app. */
  async loadDemo() {
    try {
      const response = await fetch('./demo/test-pattern.nes');
      if (!response.ok) throw new Error(`Demo ROM unavailable (${response.status})`);
      const data = new Uint8Array(await response.arrayBuffer());
      await this.loadRom(data, 'Test Pattern (demo)');
    } catch (error) {
      this.showError(error);
    }
  }

  async loadFile(file) {
    try {
      const buffer = await file.arrayBuffer();
      await this.loadRom(new Uint8Array(buffer), file.name);
    } catch (error) {
      this.showError(error);
    }
  }

  async loadRom(data, name) {
    await this.flushSaveRam();

    try {
      const cartridge = this.nes.loadROM(data);
      this.currentRom = {
        hash: cartridge.hash,
        name: cleanName(name),
        size: data.length,
        mapper: cartridge.mapperNumber,
        battery: cartridge.hasBattery,
      };
    } catch (error) {
      this.showError(error);
      return;
    }

    // Restore battery-backed save RAM if we have one on file.
    try {
      const saveRam = await storage.getSaveRam(this.currentRom.hash);
      if (saveRam) this.nes.cartridge.setSaveRam(saveRam);
    } catch { /* storage unavailable */ }

    try {
      await storage.putRom({
        hash: this.currentRom.hash,
        name: this.currentRom.name,
        data,
        size: data.length,
        mapper: this.currentRom.mapper,
        battery: this.currentRom.battery,
        lastPlayed: Date.now(),
      });
    } catch { /* quota exceeded: play anyway, just don't remember it */ }

    this.settings.lastRom = this.currentRom.hash;
    storage.saveSettings(this.settings);

    this.el.title.textContent = this.currentRom.name;
    this.setStatus('');
    this.closeMenu();
    await this.refreshLibrary();
    await this.refreshSaveSlots();

    this.startSaveRamTimer();
    await this.resume();
    this.toast(`Loaded ${this.currentRom.name} — mapper ${this.currentRom.mapper}`);
  }

  async restoreLastSession() {
    const hash = this.settings.lastRom;
    if (!hash) {
      this.setStatus('Load a ROM to start');
      return;
    }
    try {
      const entry = await storage.getRom(hash);
      if (!entry) {
        this.setStatus('Load a ROM to start');
        return;
      }
      const cartridge = this.nes.loadROM(entry.data);
      this.currentRom = {
        hash: cartridge.hash,
        name: entry.name,
        size: entry.size,
        mapper: cartridge.mapperNumber,
        battery: cartridge.hasBattery,
      };
      const saveRam = await storage.getSaveRam(hash);
      if (saveRam) this.nes.cartridge.setSaveRam(saveRam);

      this.el.title.textContent = entry.name;
      // Stay paused until the user taps, so audio can start on a real gesture.
      this.setStatus('Tap to play');
      this.display.render(this.nes.frameBuffer, this.nes.frameEmphasis);
      await this.refreshSaveSlots();
      this.startSaveRamTimer();
    } catch (error) {
      this.setStatus('Load a ROM to start');
      if (!(error instanceof RomError)) console.warn('Failed to restore session', error);
    }
  }

  async refreshLibrary() {
    let roms = [];
    try {
      roms = await storage.listRoms();
    } catch { /* storage unavailable */ }

    this.el.library.innerHTML = '';
    this.el.libraryEmpty.classList.toggle('is-hidden', roms.length > 0);

    for (const rom of roms) {
      const item = document.createElement('div');
      item.className = 'library-item';
      if (this.currentRom && rom.hash === this.currentRom.hash) item.classList.add('is-current');
      item.innerHTML = `
        <button class="library-play">
          <span class="library-name"></span>
          <span class="library-meta">${formatSize(rom.size)} · mapper ${rom.mapper}${rom.battery ? ' · battery' : ''}</span>
        </button>
        <button class="library-delete" title="Remove">&times;</button>`;
      item.querySelector('.library-name').textContent = rom.name;

      item.querySelector('.library-play').addEventListener('click', async () => {
        await this.loadRom(rom.data, rom.name);
      });
      item.querySelector('.library-delete').addEventListener('click', async (e) => {
        e.stopPropagation();
        if (!confirm(`Remove "${rom.name}" and its saves?`)) return;
        await storage.deleteRom(rom.hash);
        if (this.currentRom && this.currentRom.hash === rom.hash) this.eject();
        await this.refreshLibrary();
      });

      this.el.library.appendChild(item);
    }
  }

  // ---- Save states ----

  async saveState(slot) {
    if (!this.nes.loaded) { this.toast('No cartridge loaded'); return; }
    try {
      const state = this.nes.saveState();
      const thumbnail = this.display.captureThumbnail();
      await storage.putState(this.currentRom.hash, slot, state, thumbnail);
      await this.refreshSaveSlots();
      this.toast(`Saved to slot ${slot}`);
    } catch (error) {
      this.showError(error);
    }
  }

  async loadState(slot) {
    if (!this.nes.loaded) return;
    try {
      const entry = await storage.getState(this.currentRom.hash, slot);
      if (!entry) { this.toast(`Slot ${slot} is empty`); return; }
      this.nes.loadState(entry.state);
      this.audio.flush(this.nes.apu);
      this.display.render(this.nes.frameBuffer, this.nes.frameEmphasis);
      this.closeMenu();
      this.toast(`Loaded slot ${slot}`);
    } catch (error) {
      this.showError(error);
    }
  }

  async clearState(slot) {
    if (!this.nes.loaded) return;
    await storage.deleteState(this.currentRom.hash, slot);
    await this.refreshSaveSlots();
  }

  async refreshSaveSlots() {
    const hasRom = this.nes.loaded;
    let states = [];
    if (hasRom) {
      try { states = await storage.listStates(this.currentRom.hash); } catch { /* ignore */ }
    }
    const bySlot = new Map(states.map((s) => [s.slot, s]));

    for (let slot = 1; slot <= SAVE_SLOTS; slot++) {
      const entry = bySlot.get(slot);
      const thumb = this.el.states.querySelector(`[data-thumb="${slot}"]`);
      const time = this.el.states.querySelector(`[data-time="${slot}"]`);
      const saveBtn = this.el.states.querySelector(`[data-save="${slot}"]`);
      const loadBtn = this.el.states.querySelector(`[data-load="${slot}"]`);
      const clearBtn = this.el.states.querySelector(`[data-clear="${slot}"]`);

      saveBtn.disabled = !hasRom;
      loadBtn.disabled = !entry;
      clearBtn.disabled = !entry;

      if (entry) {
        thumb.innerHTML = '';
        const img = document.createElement('img');
        img.src = entry.thumbnail;
        img.alt = `Slot ${slot} preview`;
        thumb.appendChild(img);
        time.textContent = formatTime(entry.created);
      } else {
        thumb.innerHTML = '<span>Empty</span>';
        time.textContent = '';
      }
    }
  }

  // ---- Battery save RAM ----

  startSaveRamTimer() {
    if (this.saveRamTimer !== null) clearInterval(this.saveRamTimer);
    this.saveRamTimer = setInterval(() => this.flushSaveRam(), 5000);
  }

  async flushSaveRam() {
    const cart = this.nes.cartridge;
    if (!cart || !cart.hasBattery || !cart.prgRamDirty || !this.settings.autoSave) return;
    cart.prgRamDirty = false;
    try {
      await storage.putSaveRam(cart.hash, cart.getSaveRam());
    } catch { /* storage unavailable */ }
  }

  // ---- Playback control ----

  async resume() {
    if (!this.nes.loaded) return;

    // Audio contexts only start from a user gesture; this path is always
    // reached from a tap or click.
    try {
      await this.audio.init();
      this.nes.apu.setSampleRate(this.audio.sampleRate);
      await this.audio.resume();
    } catch (error) {
      console.warn('Audio unavailable:', error);
    }

    this.paused = false;
    this.accumulator = 0;
    this.lastTime = performance.now();
    this.audio.flush(this.nes.apu);
    this.setStatus('');
    this.el.btnPause.textContent = 'Pause';
    this.requestWakeLock();
  }

  pause() {
    this.paused = true;
    this.el.btnPause.textContent = 'Resume';
    this.setStatus('Paused');
    this.audio.suspend();
    this.releaseWakeLock();
    this.flushSaveRam();
  }

  togglePause() {
    if (!this.nes.loaded) { this.openMenu(); return; }
    if (this.paused) this.resume();
    else this.pause();
  }

  reset() {
    if (!this.nes.loaded) return;
    this.nes.reset();
    this.audio.flush(this.nes.apu);
    this.toast('Reset');
    this.closeMenu();
  }

  async eject() {
    await this.flushSaveRam();
    this.nes.unload();
    this.currentRom = null;
    this.paused = true;
    this.settings.lastRom = null;
    storage.saveSettings(this.settings);
    this.el.title.textContent = 'No cartridge';
    this.setStatus('Load a ROM to start');
    this.display.clear();
    await this.refreshSaveSlots();
    await this.refreshLibrary();
  }

  setFastForward(on) {
    this.fastForward = on;
    this.el.btnFastForward.classList.toggle('is-active', on);
  }

  // ---- Main loop ----

  loop(now) {
    requestAnimationFrame((t) => this.loop(t));

    const elapsed = Math.min(now - this.lastTime, 250);
    this.lastTime = now;

    if (this.paused || !this.nes.loaded) return;

    this.gamepad.poll(now);

    // Nudge the emulated frame duration by up to 1% so the audio queue holds
    // steady; this absorbs the mismatch between the host's refresh rate, its
    // audio clock and the NES's 60.0988Hz.
    this.updateDrift();

    const frameTime = FRAME_MS * this.frameTimeScale;
    this.accumulator += elapsed;

    const maxFrames = this.fastForward ? 8 : 4;
    let frames = 0;

    while (this.accumulator >= frameTime && frames < maxFrames) {
      this.nes.runFrame();
      this.audio.pump(this.nes.apu);
      this.accumulator -= this.fastForward ? frameTime / 3 : frameTime;
      frames++;
    }

    if (frames >= maxFrames) {
      // We could not keep up; drop the backlog instead of spiralling.
      this.accumulator = 0;
      this.slowFrames++;
    }

    if (frames > 0) {
      this.display.render(this.nes.frameBuffer, this.nes.frameEmphasis);
    }

    this.updateFps(now, frames);
  }

  updateDrift() {
    if (!this.audio.ready || this.settings.muted) {
      this.frameTimeScale = 1;
      return;
    }
    const target = this.audio.sampleRate * 0.05;   // aim for ~50ms of buffer
    const queued = this.audio.queuedSamples;

    if (queued < target * 0.6) this.frameTimeScale = 0.99;        // run slightly fast
    else if (queued > target * 1.8) this.frameTimeScale = 1.01;   // run slightly slow
    else this.frameTimeScale = 1;
  }

  updateFps(now, frames) {
    this.fpsFrames += frames;
    if (now - this.fpsTime >= 500) {
      this.fps = Math.round((this.fpsFrames * 1000) / (now - this.fpsTime));
      this.fpsFrames = 0;
      this.fpsTime = now;
      if (this.settings.showFps) {
        this.el.fps.textContent = `${this.fps} fps`;
      }
    }
  }

  handleResize() {
    this.display.resize();
    this.touch.invalidateRects();
    if (this.nes.loaded) this.display.render(this.nes.frameBuffer, this.nes.frameEmphasis);
  }

  handleVisibility() {
    if (document.hidden) {
      if (!this.paused) {
        this.wasPlaying = true;
        this.pause();
      }
    } else if (this.wasPlaying) {
      this.wasPlaying = false;
      this.resume();
    }
  }

  // ---- Chrome ----

  openMenu() {
    this.el.menu.classList.add('is-open');
    this.el.menu.setAttribute('aria-hidden', 'false');
    this.touch.releaseAll();
    this.refreshSaveSlots();
  }

  closeMenu() {
    this.el.menu.classList.remove('is-open');
    this.el.menu.setAttribute('aria-hidden', 'true');
    this.touch.invalidateRects();
  }

  toggleMenu() {
    if (this.el.menu.classList.contains('is-open')) this.closeMenu();
    else this.openMenu();
  }

  async toggleFullscreen() {
    const root = document.documentElement;
    try {
      if (!document.fullscreenElement) {
        if (root.requestFullscreen) await root.requestFullscreen({ navigationUI: 'hide' });
        else if (root.webkitRequestFullscreen) root.webkitRequestFullscreen();
        // Best-effort: not supported everywhere, and rejects outside fullscreen.
        if (screen.orientation && screen.orientation.lock) {
          screen.orientation.lock('landscape').catch(() => {});
        }
      } else {
        await document.exitFullscreen();
      }
    } catch {
      this.toast('Fullscreen is not available here');
    }
    setTimeout(() => this.handleResize(), 150);
  }

  async requestWakeLock() {
    if (!navigator.wakeLock || this.wakeLock) return;
    try {
      this.wakeLock = await navigator.wakeLock.request('screen');
      this.wakeLock.addEventListener('release', () => { this.wakeLock = null; });
    } catch { /* denied or unsupported */ }
  }

  releaseWakeLock() {
    if (this.wakeLock) {
      this.wakeLock.release().catch(() => {});
      this.wakeLock = null;
    }
  }

  setStatus(text) {
    this.el.status.textContent = text;
    this.el.status.classList.toggle('is-hidden', !text);
  }

  toast(message) {
    const el = this.el.toast;
    el.textContent = message;
    el.classList.add('is-visible');
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => el.classList.remove('is-visible'), 2200);
  }

  showError(error) {
    console.error(error);
    const message = error instanceof RomError || error instanceof Error
      ? error.message
      : String(error);
    this.toast(message);
    if (!this.nes.loaded) this.setStatus(message);
  }
}

function cleanName(name) {
  return String(name || 'Untitled').replace(/\.(nes|zip|bin)$/i, '');
}

function formatSize(bytes) {
  if (!bytes) return '';
  const kb = bytes / 1024;
  return kb >= 1024 ? `${(kb / 1024).toFixed(1)} MB` : `${Math.round(kb)} KB`;
}

function formatTime(timestamp) {
  const date = new Date(timestamp);
  return date.toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  });
}

const app = new App();
app.init().catch((error) => {
  console.error('Failed to start:', error);
  const status = document.getElementById('status');
  if (status) status.textContent = `Failed to start: ${error.message}`;
});

// The stage doubles as a big "tap to play" target.
document.getElementById('stage').addEventListener('click', () => {
  if (!app.el) return;   // still starting up
  if (app.nes.loaded && app.paused && !app.el.menu.classList.contains('is-open')) {
    app.resume();
  }
});

window.app = app;
