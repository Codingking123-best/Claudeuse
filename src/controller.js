// Standard NES controller (4021 shift register).

export const BUTTON_A = 0;
export const BUTTON_B = 1;
export const BUTTON_SELECT = 2;
export const BUTTON_START = 3;
export const BUTTON_UP = 4;
export const BUTTON_DOWN = 5;
export const BUTTON_LEFT = 6;
export const BUTTON_RIGHT = 7;

export const BUTTON_NAMES = ['a', 'b', 'select', 'start', 'up', 'down', 'left', 'right'];

export class Controller {
  constructor() {
    this.buttons = 0;   // bitmask, bit 0 = A
    this.shift = 0;
    this.strobe = false;
  }

  setButton(index, pressed) {
    const bit = 1 << index;
    if (pressed) this.buttons |= bit;
    else this.buttons &= ~bit;
  }

  /** Replace the whole button state at once (bit 0 = A ... bit 7 = Right). */
  setState(mask) {
    this.buttons = mask & 0xff;
  }

  clear() {
    this.buttons = 0;
  }

  write(value) {
    const strobe = (value & 1) !== 0;
    if (this.strobe && !strobe) {
      // Falling edge latches the current button state into the shift register.
      this.shift = this.buttons;
    }
    this.strobe = strobe;
    if (strobe) this.shift = this.buttons;
  }

  read() {
    if (this.strobe) return this.buttons & 1;
    // After eight reads the register returns 1s on a real controller.
    const value = this.shift & 1;
    this.shift = (this.shift >> 1) | 0x80;
    return value;
  }

  saveState() {
    return { buttons: this.buttons, shift: this.shift, strobe: this.strobe };
  }

  loadState(s) {
    this.buttons = s.buttons;
    this.shift = s.shift;
    this.strobe = s.strobe;
  }
}

/**
 * Real hardware cannot report Left+Right or Up+Down at once, and several games
 * behave badly if they see it. Touch D-pads produce it constantly, so we drop
 * the conflicting pair before it reaches the shift register.
 */
export function sanitizeDpad(mask) {
  if ((mask & 0x30) === 0x30) mask &= ~0x30;   // up + down
  if ((mask & 0xc0) === 0xc0) mask &= ~0xc0;   // left + right
  return mask;
}
