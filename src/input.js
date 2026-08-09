// Keyboard and gamepad input. Both produce an 8-bit NES button mask that
// main.js ORs together with the on-screen pad.

import {
  BUTTON_A, BUTTON_B, BUTTON_SELECT, BUTTON_START,
  BUTTON_UP, BUTTON_DOWN, BUTTON_LEFT, BUTTON_RIGHT, sanitizeDpad,
} from './controller.js';

const BIT = {
  a: 1 << BUTTON_A,
  b: 1 << BUTTON_B,
  select: 1 << BUTTON_SELECT,
  start: 1 << BUTTON_START,
  up: 1 << BUTTON_UP,
  down: 1 << BUTTON_DOWN,
  left: 1 << BUTTON_LEFT,
  right: 1 << BUTTON_RIGHT,
};

export const DEFAULT_KEYMAP = {
  ArrowUp: 'up',
  ArrowDown: 'down',
  ArrowLeft: 'left',
  ArrowRight: 'right',
  KeyW: 'up',
  KeyS: 'down',
  KeyA: 'left',
  KeyD: 'right',
  KeyX: 'a',
  KeyZ: 'b',
  KeyK: 'a',
  KeyJ: 'b',
  Enter: 'start',
  ShiftRight: 'select',
  ShiftLeft: 'select',
  Backspace: 'select',
  Comma: 'turbo:b',
  Period: 'turbo:a',
};

export class KeyboardInput {
  constructor(options = {}) {
    this.mapping = { ...DEFAULT_KEYMAP, ...(options.mapping || {}) };
    this.onChange = options.onChange || (() => {});
    this.held = new Set();
    this.mask = 0;
    this.turboMask = 0;
    this.turboPhase = false;
    this.turboRate = options.turboRate || 8;
    this.turboTimer = null;
    this.enabled = true;

    window.addEventListener('keydown', (e) => this.handleKey(e, true));
    window.addEventListener('keyup', (e) => this.handleKey(e, false));
    window.addEventListener('blur', () => this.releaseAll());
  }

  setTurboRate(rate) {
    this.turboRate = rate;
    if (this.turboTimer !== null) {
      clearInterval(this.turboTimer);
      this.turboTimer = null;
      this.updateTurbo();
    }
  }

  setMapping(mapping) {
    this.mapping = { ...mapping };
    this.releaseAll();
  }

  handleKey(event, pressed) {
    if (!this.enabled) return;
    // Don't steal keys from the menu's text fields or from browser shortcuts.
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const target = event.target;
    if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' ||
        target.isContentEditable)) {
      return;
    }

    const action = this.mapping[event.code];
    if (!action) return;

    event.preventDefault();
    if (pressed && this.held.has(event.code)) return;   // ignore key repeat

    if (pressed) this.held.add(event.code);
    else this.held.delete(event.code);

    this.recompute();
  }

  recompute() {
    let mask = 0;
    let turbo = 0;
    for (const code of this.held) {
      const action = this.mapping[code];
      if (!action) continue;
      if (action.startsWith('turbo:')) turbo |= BIT[action.slice(6)] || 0;
      else mask |= BIT[action] || 0;
    }
    this.mask = mask;
    this.turboMask = turbo;
    this.updateTurbo();
    this.emit();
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
      this.emit();
    }, Math.max(20, 1000 / (this.turboRate * 2)));
  }

  emit() {
    this.onChange(sanitizeDpad(this.mask | (this.turboPhase ? this.turboMask : 0)));
  }

  releaseAll() {
    this.held.clear();
    this.recompute();
  }
}

// Standard-layout gamepad mapping. The bottom face button is NES A and the
// left face button is NES B, so a thumb roll hits both the way it does on the
// original controller.
const GAMEPAD_BUTTONS = {
  0: 'a',
  2: 'b',
  1: 'a',
  3: 'b',
  4: 'turbo:b',
  5: 'turbo:a',
  6: 'turbo:b',
  7: 'turbo:a',
  8: 'select',
  9: 'start',
  12: 'up',
  13: 'down',
  14: 'left',
  15: 'right',
};

export class GamepadInput {
  constructor(options = {}) {
    this.onChange = options.onChange || (() => {});
    this.onConnectionChange = options.onConnectionChange || (() => {});
    this.deadzone = 0.45;
    this.mask = 0;
    this.turboPhase = false;
    this.turboRate = options.turboRate || 8;
    this.lastTurboFlip = 0;
    this.connected = false;

    window.addEventListener('gamepadconnected', () => this.updateConnection());
    window.addEventListener('gamepaddisconnected', () => this.updateConnection());
  }

  setTurboRate(rate) { this.turboRate = rate; }

  updateConnection() {
    const pads = navigator.getGamepads ? navigator.getGamepads() : [];
    const connected = Array.from(pads).some((p) => p && p.connected);
    if (connected !== this.connected) {
      this.connected = connected;
      this.onConnectionChange(connected);
    }
  }

  /** Polled once per frame; the Gamepad API has no events for button state. */
  poll(now) {
    if (!navigator.getGamepads) return;
    const pads = navigator.getGamepads();

    let mask = 0;
    let turbo = 0;
    let any = false;

    for (const pad of pads) {
      if (!pad || !pad.connected) continue;
      any = true;

      for (const [index, action] of Object.entries(GAMEPAD_BUTTONS)) {
        const button = pad.buttons[index];
        if (!button) continue;
        const pressed = typeof button === 'object' ? button.pressed || button.value > 0.5 : button > 0.5;
        if (!pressed) continue;
        if (action.startsWith('turbo:')) turbo |= BIT[action.slice(6)] || 0;
        else mask |= BIT[action] || 0;
      }

      const [ax, ay] = pad.axes;
      if (typeof ax === 'number' && Math.abs(ax) > this.deadzone) {
        mask |= ax > 0 ? BIT.right : BIT.left;
      }
      if (typeof ay === 'number' && Math.abs(ay) > this.deadzone) {
        mask |= ay > 0 ? BIT.down : BIT.up;
      }
    }

    if (any !== this.connected) {
      this.connected = any;
      this.onConnectionChange(any);
    }

    if (turbo !== 0) {
      const interval = 1000 / (this.turboRate * 2);
      if (now - this.lastTurboFlip >= interval) {
        this.lastTurboFlip = now;
        this.turboPhase = !this.turboPhase;
      }
      if (this.turboPhase) mask |= turbo;
    } else {
      this.turboPhase = false;
    }

    mask = sanitizeDpad(mask);
    if (mask !== this.mask) {
      this.mask = mask;
      this.onChange(mask);
    }
  }
}
