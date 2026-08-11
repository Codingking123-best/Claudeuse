// The four hardware timers.
//
// Each counts up from a reload value to $FFFF and then wraps, raising an
// interrupt if enabled. A timer either ticks off the system clock through a
// prescaler, or counts overflows of the timer below it — which is how games
// build counters wider than sixteen bits.

const PRESCALERS = [1, 64, 256, 1024];

export class Timer {
  constructor(controller, index) {
    this.controller = controller;
    this.index = index;
    this.reset();
  }

  reset() {
    this.counter = 0;
    this.reload = 0;
    this.control = 0;
    this.enabled = false;
    this.countUp = false;
    this.prescaler = 1;
    this.irqEnabled = false;
    this.remainder = 0;
  }

  writeControl(value) {
    const wasEnabled = this.enabled;
    this.control = value & 0xffff;

    this.prescaler = PRESCALERS[value & 3];
    // Timer 0 has nothing below it, so its count-up bit does nothing.
    this.countUp = this.index > 0 && (value & 0x04) !== 0;
    this.irqEnabled = (value & 0x40) !== 0;
    this.enabled = (value & 0x80) !== 0;

    // The counter reloads on the rising edge of the enable bit, not on writes
    // to the reload register.
    if (this.enabled && !wasEnabled) {
      this.counter = this.reload;
      this.remainder = 0;
    }
  }

  /** Advance by `cycles` system clocks. Returns true if the timer overflowed. */
  tick(cycles) {
    if (!this.enabled || this.countUp) return false;

    this.remainder += cycles;
    const steps = (this.remainder / this.prescaler) | 0;
    if (steps === 0) return false;
    this.remainder -= steps * this.prescaler;

    return this.advance(steps);
  }

  /** Add `steps` to the counter, handling wrap. Returns true on overflow. */
  advance(steps) {
    let overflowed = false;
    let counter = this.counter + steps;

    while (counter > 0xffff) {
      counter -= 0x10000 - this.reload;
      overflowed = true;
      this.controller.onOverflow(this.index);
    }

    this.counter = counter & 0xffff;
    return overflowed;
  }

  saveState() {
    return {
      counter: this.counter, reload: this.reload, control: this.control,
      enabled: this.enabled, countUp: this.countUp, prescaler: this.prescaler,
      irqEnabled: this.irqEnabled, remainder: this.remainder,
    };
  }

  loadState(s) { Object.assign(this, s); }
}

export class TimerController {
  constructor(gba) {
    this.gba = gba;
    this.timers = [0, 1, 2, 3].map((index) => new Timer(this, index));
  }

  reset() {
    for (const timer of this.timers) timer.reset();
  }

  tick(cycles) {
    for (const timer of this.timers) timer.tick(cycles);
  }

  /** Called by a timer when it wraps: raise its IRQ and cascade upwards. */
  onOverflow(index) {
    const timer = this.timers[index];
    if (timer.irqEnabled) this.gba.io.raiseInterrupt(3 + index);

    // The sound FIFOs are refilled by whichever timer drives them.
    this.gba.apu.onTimerOverflow(index);

    const next = this.timers[index + 1];
    if (next && next.enabled && next.countUp) next.advance(1);
  }

  saveState() {
    return { timers: this.timers.map((timer) => timer.saveState()) };
  }

  loadState(s) {
    s.timers.forEach((state, i) => this.timers[i].loadState(state));
  }
}
