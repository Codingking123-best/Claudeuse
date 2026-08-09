// On-screen touch controls.
//
// All pointers are tracked on the overlay container rather than on individual
// buttons, and hit-testing is done against cached rectangles. That is what
// makes sliding a thumb from B onto A (or rolling around the D-pad) work the
// way it does on a real pad — per-element listeners would fire pointerleave
// and drop the input instead.

import {
  BUTTON_A, BUTTON_B, BUTTON_SELECT, BUTTON_START,
  BUTTON_UP, BUTTON_DOWN, BUTTON_LEFT, BUTTON_RIGHT, sanitizeDpad,
} from './controller.js';

const BUTTON_BITS = {
  a: 1 << BUTTON_A,
  b: 1 << BUTTON_B,
  select: 1 << BUTTON_SELECT,
  start: 1 << BUTTON_START,
  up: 1 << BUTTON_UP,
  down: 1 << BUTTON_DOWN,
  left: 1 << BUTTON_LEFT,
  right: 1 << BUTTON_RIGHT,
};

export class TouchControls {
  constructor(root, options = {}) {
    this.root = root;
    this.onChange = options.onChange || (() => {});
    this.onMenu = options.onMenu || (() => {});

    this.enabled = true;
    this.haptics = true;
    this.deadzone = 0.28;
    this.turboRate = 8;

    this.pointers = new Map();     // pointerId -> Set of button names
    this.mask = 0;
    this.turboMask = 0;            // buttons currently held via a turbo pad
    this.turboPhase = false;
    this.turboTimer = null;

    this.zones = [];               // { element, name, rect, type }
    this.rectsValid = false;

    this.bindEvents();
    this.refreshZones();
  }

  bindEvents() {
    const opts = { passive: false };

    this.root.addEventListener('pointerdown', (e) => this.handleDown(e), opts);
    this.root.addEventListener('pointermove', (e) => this.handleMove(e), opts);
    this.root.addEventListener('pointerup', (e) => this.handleUp(e), opts);
    this.root.addEventListener('pointercancel', (e) => this.handleUp(e), opts);

    // Suppress the browser's own gesture handling over the pad area.
    this.root.addEventListener('touchstart', (e) => e.preventDefault(), opts);
    this.root.addEventListener('touchmove', (e) => e.preventDefault(), opts);
    this.root.addEventListener('contextmenu', (e) => e.preventDefault());

    window.addEventListener('resize', () => this.invalidateRects());
    window.addEventListener('orientationchange', () => this.invalidateRects());
    // Layout shifts (menu open/close) also move the pad.
    if ('ResizeObserver' in window) {
      new ResizeObserver(() => this.invalidateRects()).observe(this.root);
    }
  }

  refreshZones() {
    this.zones = Array.from(this.root.querySelectorAll('[data-button]')).map((element) => ({
      element,
      name: element.dataset.button,
      type: element.dataset.zone || 'button',
      turbo: element.dataset.turbo === 'true',
      rect: null,
    }));
    this.invalidateRects();
  }

  invalidateRects() {
    this.rectsValid = false;
  }

  measure() {
    for (const zone of this.zones) {
      zone.rect = zone.element.getBoundingClientRect();
    }
    this.rectsValid = true;
  }

  setOptions({ haptics, deadzone, turboRate, opacity, scale }) {
    if (haptics !== undefined) this.haptics = haptics;
    if (deadzone !== undefined) this.deadzone = deadzone;
    if (turboRate !== undefined) {
      this.turboRate = turboRate;
      this.restartTurbo();
    }
    if (opacity !== undefined) {
      this.root.style.setProperty('--control-opacity', String(opacity));
    }
    if (scale !== undefined) {
      this.root.style.setProperty('--control-scale', String(scale));
      this.invalidateRects();
    }
  }

  setEnabled(enabled) {
    this.enabled = enabled;
    this.root.classList.toggle('is-hidden', !enabled);
    if (!enabled) this.releaseAll();
  }

  // ---- Pointer handling ----

  handleDown(event) {
    if (!this.enabled) return;
    event.preventDefault();
    if (!this.rectsValid) this.measure();

    const buttons = this.hitTest(event.clientX, event.clientY);
    this.pointers.set(event.pointerId, buttons);
    if (buttons.size > 0) this.vibrate(8);
    this.recompute();
  }

  handleMove(event) {
    if (!this.enabled || !this.pointers.has(event.pointerId)) return;
    event.preventDefault();

    const previous = this.pointers.get(event.pointerId);
    const buttons = this.hitTest(event.clientX, event.clientY);

    // Only buzz when the set actually changes, or rolling the D-pad would
    // vibrate continuously.
    if (buttons.size > 0 && !sameSet(previous, buttons)) this.vibrate(5);

    this.pointers.set(event.pointerId, buttons);
    this.recompute();
  }

  handleUp(event) {
    if (!this.pointers.has(event.pointerId)) return;
    event.preventDefault();
    this.pointers.delete(event.pointerId);
    this.recompute();
  }

  /** Which buttons does this screen position activate? */
  hitTest(x, y) {
    const result = new Set();

    for (const zone of this.zones) {
      const rect = zone.rect;
      if (!rect || rect.width === 0) continue;
      if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) continue;

      if (zone.type === 'dpad') {
        for (const name of this.dpadDirections(x, y, rect)) result.add(name);
      } else {
        result.add(zone.turbo ? `turbo:${zone.name}` : zone.name);
      }
    }

    return result;
  }

  /**
   * Map a touch inside the D-pad to up to two directions. The centre deadzone
   * keeps a thumb resting in the middle from registering, and the 8-way split
   * gives each diagonal a 45-degree wedge.
   */
  dpadDirections(x, y, rect) {
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = (x - cx) / (rect.width / 2);
    const dy = (y - cy) / (rect.height / 2);

    const distance = Math.hypot(dx, dy);
    if (distance < this.deadzone) return [];

    const angle = Math.atan2(dy, dx);
    // Sector 0 = right, increasing clockwise in 45-degree steps.
    const sector = (Math.round(angle / (Math.PI / 4)) + 8) % 8;

    switch (sector) {
      case 0: return ['right'];
      case 1: return ['right', 'down'];
      case 2: return ['down'];
      case 3: return ['left', 'down'];
      case 4: return ['left'];
      case 5: return ['left', 'up'];
      case 6: return ['up'];
      case 7: return ['right', 'up'];
      default: return [];
    }
  }

  recompute() {
    let mask = 0;
    let turbo = 0;
    const active = new Set();

    for (const buttons of this.pointers.values()) {
      for (const name of buttons) {
        if (name.startsWith('turbo:')) {
          const plain = name.slice(6);
          turbo |= BUTTON_BITS[plain] || 0;
          active.add(name);
        } else {
          mask |= BUTTON_BITS[name] || 0;
          active.add(name);
        }
      }
    }

    this.mask = sanitizeDpad(mask);
    this.turboMask = turbo;
    this.updateVisuals(active);
    this.restartTurbo();
    this.emit();
  }

  emit() {
    // A turbo button contributes its bit only on alternating frames.
    const combined = this.mask | (this.turboPhase ? this.turboMask : 0);
    this.onChange(sanitizeDpad(combined));
  }

  restartTurbo() {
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
      this.emit();
    }, Math.max(20, 1000 / (this.turboRate * 2)));
  }

  updateVisuals(active) {
    for (const zone of this.zones) {
      if (zone.type === 'dpad') {
        for (const dir of ['up', 'down', 'left', 'right']) {
          const el = zone.element.querySelector(`[data-dir="${dir}"]`);
          if (el) el.classList.toggle('is-pressed', active.has(dir));
        }
      } else {
        const key = zone.turbo ? `turbo:${zone.name}` : zone.name;
        zone.element.classList.toggle('is-pressed', active.has(key));
      }
    }
  }

  vibrate(ms) {
    if (!this.haptics || !navigator.vibrate) return;
    try { navigator.vibrate(ms); } catch { /* unsupported */ }
  }

  releaseAll() {
    this.pointers.clear();
    this.mask = 0;
    this.turboMask = 0;
    this.restartTurbo();
    this.updateVisuals(new Set());
    this.onChange(0);
  }
}

function sameSet(a, b) {
  if (a.size !== b.size) return false;
  for (const value of a) if (!b.has(value)) return false;
  return true;
}
