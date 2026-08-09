// 2A03 APU: two pulse channels, triangle, noise and DMC.
//
// Clocked once per CPU cycle. The channel timers that run at half the CPU rate
// are stepped on even cycles; the triangle steps every cycle. Mixed output is
// box-filtered down to the host sample rate and passed through a high-pass /
// low-pass pair that approximates the NES's analogue output stage.

import { IRQ_APU } from './mappers.js';

const CPU_HZ = 1789773;

const LENGTH_TABLE = new Uint8Array([
  10, 254, 20, 2, 40, 4, 80, 6, 160, 8, 60, 10, 14, 12, 26, 14,
  12, 16, 24, 18, 48, 20, 96, 22, 192, 24, 72, 26, 16, 28, 32, 30,
]);

// Duty sequences flattened to (duty << 3) | step.
const DUTY_TABLE = new Uint8Array([
  0, 1, 0, 0, 0, 0, 0, 0,   // 12.5%
  0, 1, 1, 0, 0, 0, 0, 0,   // 25%
  0, 1, 1, 1, 1, 0, 0, 0,   // 50%
  1, 0, 0, 1, 1, 1, 1, 1,   // 25% inverted
]);

const TRIANGLE_TABLE = new Uint8Array([
  15, 14, 13, 12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0,
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
]);

const NOISE_PERIODS = new Uint16Array([
  4, 8, 16, 32, 64, 96, 128, 160, 202, 254, 380, 508, 762, 1016, 2034, 4068,
]);

const DMC_RATES = new Uint16Array([
  428, 380, 340, 320, 286, 254, 226, 214, 190, 160, 142, 128, 106, 84, 72, 54,
]);

// Non-linear mixer lookup tables from the NESdev reference formulas.
const PULSE_MIX = new Float32Array(31);
for (let i = 0; i < 31; i++) {
  PULSE_MIX[i] = i === 0 ? 0 : 95.52 / (8128.0 / i + 100);
}
const TND_MIX = new Float32Array(203);
for (let i = 0; i < 203; i++) {
  TND_MIX[i] = i === 0 ? 0 : 163.67 / (24329.0 / i + 100);
}

class Envelope {
  constructor() { this.reset(); }

  reset() {
    this.start = false;
    this.loop = false;
    this.constant = false;
    this.volume = 0;
    this.divider = 0;
    this.decay = 0;
  }

  clock() {
    if (this.start) {
      this.start = false;
      this.decay = 15;
      this.divider = this.volume;
    } else if (this.divider > 0) {
      this.divider--;
    } else {
      this.divider = this.volume;
      if (this.decay > 0) this.decay--;
      else if (this.loop) this.decay = 15;
    }
  }

  get output() { return this.constant ? this.volume : this.decay; }

  saveState() {
    return {
      start: this.start, loop: this.loop, constant: this.constant,
      volume: this.volume, divider: this.divider, decay: this.decay,
    };
  }

  loadState(s) { Object.assign(this, s); }
}

class Pulse {
  constructor(channel) {
    this.channel = channel;   // 1 or 2; affects the sweep's negate behaviour
    this.envelope = new Envelope();
    this.reset();
  }

  reset() {
    this.enabled = false;
    this.duty = 0;
    this.dutyStep = 0;
    this.timer = 0;
    this.timerPeriod = 0;
    this.lengthCounter = 0;
    this.lengthHalt = false;
    this.envelope.reset();

    this.sweepEnabled = false;
    this.sweepPeriod = 0;
    this.sweepNegate = false;
    this.sweepShift = 0;
    this.sweepReload = false;
    this.sweepDivider = 0;
    this.targetPeriod = 0;
    this.updateTarget();
  }

  writeControl(value) {
    this.duty = (value >> 6) & 3;
    this.lengthHalt = (value & 0x20) !== 0;
    this.envelope.loop = this.lengthHalt;
    this.envelope.constant = (value & 0x10) !== 0;
    this.envelope.volume = value & 0x0f;
  }

  writeSweep(value) {
    this.sweepEnabled = (value & 0x80) !== 0;
    this.sweepPeriod = (value >> 4) & 0x07;
    this.sweepNegate = (value & 0x08) !== 0;
    this.sweepShift = value & 0x07;
    this.sweepReload = true;
    this.updateTarget();
  }

  writeTimerLow(value) {
    this.timerPeriod = (this.timerPeriod & 0x0700) | value;
    this.updateTarget();
  }

  writeTimerHigh(value) {
    this.timerPeriod = (this.timerPeriod & 0x00ff) | ((value & 0x07) << 8);
    if (this.enabled) this.lengthCounter = LENGTH_TABLE[(value >> 3) & 0x1f];
    this.dutyStep = 0;
    this.envelope.start = true;
    this.updateTarget();
  }

  updateTarget() {
    const change = this.timerPeriod >> this.sweepShift;
    if (this.sweepNegate) {
      // Pulse 1 uses one's complement, pulse 2 two's complement.
      this.targetPeriod = this.timerPeriod - change - (this.channel === 1 ? 1 : 0);
    } else {
      this.targetPeriod = this.timerPeriod + change;
    }
  }

  get muted() {
    return this.timerPeriod < 8 || this.targetPeriod > 0x7ff;
  }

  clockTimer() {
    if (this.timer > 0) {
      this.timer--;
    } else {
      this.timer = this.timerPeriod;
      this.dutyStep = (this.dutyStep + 1) & 7;
    }
  }

  clockSweep() {
    if (this.sweepDivider === 0 && this.sweepEnabled && this.sweepShift > 0 && !this.muted) {
      this.timerPeriod = this.targetPeriod & 0x7ff;
      this.updateTarget();
    }
    if (this.sweepDivider === 0 || this.sweepReload) {
      this.sweepDivider = this.sweepPeriod;
      this.sweepReload = false;
    } else {
      this.sweepDivider--;
    }
  }

  clockLength() {
    if (!this.lengthHalt && this.lengthCounter > 0) this.lengthCounter--;
  }

  get output() {
    if (!this.enabled || this.lengthCounter === 0 || this.muted) return 0;
    if (DUTY_TABLE[(this.duty << 3) | this.dutyStep] === 0) return 0;
    const envelope = this.envelope;
    return envelope.constant ? envelope.volume : envelope.decay;
  }

  saveState() {
    return {
      enabled: this.enabled, duty: this.duty, dutyStep: this.dutyStep,
      timer: this.timer, timerPeriod: this.timerPeriod,
      lengthCounter: this.lengthCounter, lengthHalt: this.lengthHalt,
      sweepEnabled: this.sweepEnabled, sweepPeriod: this.sweepPeriod,
      sweepNegate: this.sweepNegate, sweepShift: this.sweepShift,
      sweepReload: this.sweepReload, sweepDivider: this.sweepDivider,
      targetPeriod: this.targetPeriod,
      envelope: this.envelope.saveState(),
    };
  }

  loadState(s) {
    const { envelope, ...rest } = s;
    Object.assign(this, rest);
    this.envelope.loadState(envelope);
  }
}

class Triangle {
  constructor() { this.reset(); }

  reset() {
    this.enabled = false;
    this.timer = 0;
    this.timerPeriod = 0;
    this.step = 0;
    this.lengthCounter = 0;
    this.lengthHalt = false;
    this.linearCounter = 0;
    this.linearReload = 0;
    this.linearReloadFlag = false;
  }

  writeLinear(value) {
    this.lengthHalt = (value & 0x80) !== 0;
    this.linearReload = value & 0x7f;
  }

  writeTimerLow(value) {
    this.timerPeriod = (this.timerPeriod & 0x0700) | value;
  }

  writeTimerHigh(value) {
    this.timerPeriod = (this.timerPeriod & 0x00ff) | ((value & 0x07) << 8);
    if (this.enabled) this.lengthCounter = LENGTH_TABLE[(value >> 3) & 0x1f];
    this.linearReloadFlag = true;
  }

  clockTimer() {
    if (this.timer > 0) {
      this.timer--;
    } else {
      this.timer = this.timerPeriod;
      if (this.lengthCounter > 0 && this.linearCounter > 0) {
        this.step = (this.step + 1) & 31;
      }
    }
  }

  clockLinear() {
    if (this.linearReloadFlag) this.linearCounter = this.linearReload;
    else if (this.linearCounter > 0) this.linearCounter--;
    if (!this.lengthHalt) this.linearReloadFlag = false;
  }

  clockLength() {
    if (!this.lengthHalt && this.lengthCounter > 0) this.lengthCounter--;
  }

  get output() {
    if (!this.enabled || this.lengthCounter === 0 || this.linearCounter === 0) return 0;
    // Periods below 2 produce an inaudible ultrasonic tone; silencing them
    // avoids aliasing noise in the resampler.
    if (this.timerPeriod < 2) return 0;
    return TRIANGLE_TABLE[this.step];
  }

  saveState() {
    return {
      enabled: this.enabled, timer: this.timer, timerPeriod: this.timerPeriod,
      step: this.step, lengthCounter: this.lengthCounter,
      lengthHalt: this.lengthHalt, linearCounter: this.linearCounter,
      linearReload: this.linearReload, linearReloadFlag: this.linearReloadFlag,
    };
  }

  loadState(s) { Object.assign(this, s); }
}

class Noise {
  constructor() {
    this.envelope = new Envelope();
    this.reset();
  }

  reset() {
    this.enabled = false;
    this.mode = false;
    this.shiftRegister = 1;
    this.timer = 0;
    this.timerPeriod = NOISE_PERIODS[0];
    this.lengthCounter = 0;
    this.lengthHalt = false;
    this.envelope.reset();
  }

  writeControl(value) {
    this.lengthHalt = (value & 0x20) !== 0;
    this.envelope.loop = this.lengthHalt;
    this.envelope.constant = (value & 0x10) !== 0;
    this.envelope.volume = value & 0x0f;
  }

  writePeriod(value) {
    this.mode = (value & 0x80) !== 0;
    this.timerPeriod = NOISE_PERIODS[value & 0x0f];
  }

  writeLength(value) {
    if (this.enabled) this.lengthCounter = LENGTH_TABLE[(value >> 3) & 0x1f];
    this.envelope.start = true;
  }

  clockTimer() {
    if (this.timer > 0) {
      this.timer--;
    } else {
      this.timer = this.timerPeriod;
      const bit = this.mode ? 6 : 1;
      const feedback = (this.shiftRegister & 1) ^ ((this.shiftRegister >> bit) & 1);
      this.shiftRegister = (this.shiftRegister >> 1) | (feedback << 14);
    }
  }

  clockLength() {
    if (!this.lengthHalt && this.lengthCounter > 0) this.lengthCounter--;
  }

  get output() {
    if (!this.enabled || this.lengthCounter === 0) return 0;
    if (this.shiftRegister & 1) return 0;
    const envelope = this.envelope;
    return envelope.constant ? envelope.volume : envelope.decay;
  }

  saveState() {
    return {
      enabled: this.enabled, mode: this.mode,
      shiftRegister: this.shiftRegister, timer: this.timer,
      timerPeriod: this.timerPeriod, lengthCounter: this.lengthCounter,
      lengthHalt: this.lengthHalt, envelope: this.envelope.saveState(),
    };
  }

  loadState(s) {
    const { envelope, ...rest } = s;
    Object.assign(this, rest);
    this.envelope.loadState(envelope);
  }
}

class DMC {
  constructor(apu) {
    this.apu = apu;
    this.reset();
  }

  reset() {
    this.enabled = false;
    this.irqEnabled = false;
    this.loop = false;
    this.timer = 0;
    this.timerPeriod = DMC_RATES[0];
    this.output = 0;
    this.sampleAddress = 0xc000;
    this.sampleLength = 0;
    this.currentAddress = 0xc000;
    this.bytesRemaining = 0;
    this.shiftRegister = 0;
    this.bitsRemaining = 8;   // must start at 8, or the reload check never fires
    this.sampleBuffer = 0;
    this.sampleBufferFilled = false;
    this.silence = true;
    this.interrupt = false;
  }

  writeControl(value) {
    this.irqEnabled = (value & 0x80) !== 0;
    this.loop = (value & 0x40) !== 0;
    this.timerPeriod = DMC_RATES[value & 0x0f];
    if (!this.irqEnabled) {
      this.interrupt = false;
      this.apu.updateIRQ();
    }
  }

  writeOutput(value) { this.output = value & 0x7f; }
  writeAddress(value) { this.sampleAddress = 0xc000 | (value << 6); }
  writeLength(value) { this.sampleLength = (value << 4) | 1; }

  restart() {
    this.currentAddress = this.sampleAddress;
    this.bytesRemaining = this.sampleLength;
  }

  fillBuffer() {
    if (this.sampleBufferFilled || this.bytesRemaining === 0) return;

    // Sample fetches steal cycles from the CPU.
    this.apu.nes.cpu.stall(4);
    this.sampleBuffer = this.apu.nes.cpuRead(this.currentAddress);
    this.sampleBufferFilled = true;

    this.currentAddress = this.currentAddress === 0xffff ? 0x8000 : this.currentAddress + 1;
    this.bytesRemaining--;

    if (this.bytesRemaining === 0) {
      if (this.loop) {
        this.restart();
      } else if (this.irqEnabled) {
        this.interrupt = true;
        this.apu.updateIRQ();
      }
    }
  }

  clockTimer() {
    if (!this.enabled) return;

    if (this.timer > 0) {
      this.timer--;
      return;
    }
    this.timer = this.timerPeriod;

    if (!this.silence) {
      if (this.shiftRegister & 1) {
        if (this.output <= 125) this.output += 2;
      } else if (this.output >= 2) {
        this.output -= 2;
      }
    }
    this.shiftRegister >>= 1;

    if (--this.bitsRemaining === 0) {
      this.bitsRemaining = 8;
      if (this.sampleBufferFilled) {
        this.silence = false;
        this.shiftRegister = this.sampleBuffer;
        this.sampleBufferFilled = false;
        this.fillBuffer();
      } else {
        this.silence = true;
      }
    }
  }

  saveState() {
    return {
      enabled: this.enabled, irqEnabled: this.irqEnabled, loop: this.loop,
      timer: this.timer, timerPeriod: this.timerPeriod, output: this.output,
      sampleAddress: this.sampleAddress, sampleLength: this.sampleLength,
      currentAddress: this.currentAddress, bytesRemaining: this.bytesRemaining,
      shiftRegister: this.shiftRegister, bitsRemaining: this.bitsRemaining,
      sampleBuffer: this.sampleBuffer, sampleBufferFilled: this.sampleBufferFilled,
      silence: this.silence, interrupt: this.interrupt,
    };
  }

  loadState(s) { Object.assign(this, s); }
}

export class APU {
  constructor(nes, sampleRate = 44100) {
    this.nes = nes;
    this.sampleRate = sampleRate;

    this.pulse1 = new Pulse(1);
    this.pulse2 = new Pulse(2);
    this.triangle = new Triangle();
    this.noise = new Noise();
    this.dmc = new DMC(this);

    // Output ring buffer, drained by the audio backend.
    this.buffer = new Float32Array(65536);
    this.bufferMask = this.buffer.length - 1;
    this.writeIndex = 0;
    this.readIndex = 0;

    this.masterVolume = 1;
    this.reset();
  }

  reset() {
    this.pulse1.reset();
    this.pulse2.reset();
    this.triangle.reset();
    this.noise.reset();
    this.dmc.reset();

    this.frameCounter = 0;
    this.frameMode = 0;
    this.frameIRQInhibit = false;
    this.frameInterrupt = false;
    this.evenCycle = false;

    this.sampleAccumulator = 0;
    this.sampleCount = 0;
    this.cyclesPerSample = CPU_HZ / this.sampleRate;
    this.sampleTimer = 0;

    this.hpPrevIn = 0;
    this.hpPrevOut = 0;
    this.lpPrev = 0;

    this.writeIndex = 0;
    this.readIndex = 0;
    this.buffer.fill(0);
  }

  setSampleRate(rate) {
    this.sampleRate = rate;
    this.cyclesPerSample = CPU_HZ / rate;
  }

  updateIRQ() {
    const asserted = this.frameInterrupt || this.dmc.interrupt;
    this.nes.cpu.setIRQ(IRQ_APU, asserted);
  }

  // ---- Register interface ($4000-$4017) ----

  writeRegister(addr, value) {
    switch (addr) {
      case 0x4000: this.pulse1.writeControl(value); break;
      case 0x4001: this.pulse1.writeSweep(value); break;
      case 0x4002: this.pulse1.writeTimerLow(value); break;
      case 0x4003: this.pulse1.writeTimerHigh(value); break;

      case 0x4004: this.pulse2.writeControl(value); break;
      case 0x4005: this.pulse2.writeSweep(value); break;
      case 0x4006: this.pulse2.writeTimerLow(value); break;
      case 0x4007: this.pulse2.writeTimerHigh(value); break;

      case 0x4008: this.triangle.writeLinear(value); break;
      case 0x400a: this.triangle.writeTimerLow(value); break;
      case 0x400b: this.triangle.writeTimerHigh(value); break;

      case 0x400c: this.noise.writeControl(value); break;
      case 0x400e: this.noise.writePeriod(value); break;
      case 0x400f: this.noise.writeLength(value); break;

      case 0x4010: this.dmc.writeControl(value); break;
      case 0x4011: this.dmc.writeOutput(value); break;
      case 0x4012: this.dmc.writeAddress(value); break;
      case 0x4013: this.dmc.writeLength(value); break;

      case 0x4015: {
        this.pulse1.enabled = (value & 0x01) !== 0;
        this.pulse2.enabled = (value & 0x02) !== 0;
        this.triangle.enabled = (value & 0x04) !== 0;
        this.noise.enabled = (value & 0x08) !== 0;

        if (!this.pulse1.enabled) this.pulse1.lengthCounter = 0;
        if (!this.pulse2.enabled) this.pulse2.lengthCounter = 0;
        if (!this.triangle.enabled) this.triangle.lengthCounter = 0;
        if (!this.noise.enabled) this.noise.lengthCounter = 0;

        // The write acknowledges any pending DMC interrupt before the sample
        // is (re)started, so a restart that immediately exhausts a one-byte
        // sample can raise a fresh one.
        this.dmc.interrupt = false;

        const dmcOn = (value & 0x10) !== 0;
        this.dmc.enabled = dmcOn;
        if (!dmcOn) {
          this.dmc.bytesRemaining = 0;
        } else if (this.dmc.bytesRemaining === 0) {
          this.dmc.restart();
          this.dmc.fillBuffer();
        }
        this.updateIRQ();
        break;
      }

      case 0x4017: {
        this.frameMode = (value >> 7) & 1;
        this.frameIRQInhibit = (value & 0x40) !== 0;
        if (this.frameIRQInhibit) {
          this.frameInterrupt = false;
          this.updateIRQ();
        }
        this.frameCounter = 0;
        // Switching to 5-step mode clocks everything immediately.
        if (this.frameMode === 1) {
          this.clockQuarterFrame();
          this.clockHalfFrame();
        }
        break;
      }
    }
  }

  readStatus() {
    let value = 0;
    if (this.pulse1.lengthCounter > 0) value |= 0x01;
    if (this.pulse2.lengthCounter > 0) value |= 0x02;
    if (this.triangle.lengthCounter > 0) value |= 0x04;
    if (this.noise.lengthCounter > 0) value |= 0x08;
    if (this.dmc.bytesRemaining > 0) value |= 0x10;
    if (this.frameInterrupt) value |= 0x40;
    if (this.dmc.interrupt) value |= 0x80;

    // Reading $4015 acknowledges the frame interrupt.
    this.frameInterrupt = false;
    this.updateIRQ();
    return value;
  }

  clockQuarterFrame() {
    this.pulse1.envelope.clock();
    this.pulse2.envelope.clock();
    this.noise.envelope.clock();
    this.triangle.clockLinear();
  }

  clockHalfFrame() {
    this.pulse1.clockLength();
    this.pulse2.clockLength();
    this.triangle.clockLength();
    this.noise.clockLength();
    this.pulse1.clockSweep();
    this.pulse2.clockSweep();
  }

  clockFrameCounter() {
    this.frameCounter++;

    if (this.frameMode === 0) {
      switch (this.frameCounter) {
        case 7457: this.clockQuarterFrame(); break;
        case 14913: this.clockQuarterFrame(); this.clockHalfFrame(); break;
        case 22371: this.clockQuarterFrame(); break;
        case 29829:
          this.clockQuarterFrame();
          this.clockHalfFrame();
          if (!this.frameIRQInhibit) {
            this.frameInterrupt = true;
            this.updateIRQ();
          }
          break;
        case 29830: this.frameCounter = 0; break;
      }
    } else {
      switch (this.frameCounter) {
        case 7457: this.clockQuarterFrame(); break;
        case 14913: this.clockQuarterFrame(); this.clockHalfFrame(); break;
        case 22371: this.clockQuarterFrame(); break;
        case 37281: this.clockQuarterFrame(); this.clockHalfFrame(); break;
        case 37282: this.frameCounter = 0; break;
      }
    }
  }

  /** Advance the APU by one CPU cycle. */
  tick() {
    this.clockFrameCounter();

    this.triangle.clockTimer();

    this.evenCycle = !this.evenCycle;
    if (this.evenCycle) {
      this.pulse1.clockTimer();
      this.pulse2.clockTimer();
      this.noise.clockTimer();

      // Mixing on APU cycles leaves ~894kHz of oversampling, far more than
      // the box filter below needs, at half the cost of mixing every cycle.
      this.sampleAccumulator += this.mix();
      this.sampleCount++;
    }
    this.dmc.clockTimer();

    this.sampleTimer++;

    if (this.sampleTimer >= this.cyclesPerSample) {
      this.sampleTimer -= this.cyclesPerSample;
      if (this.sampleCount > 0) {
        this.emitSample(this.sampleAccumulator / this.sampleCount);
        this.sampleAccumulator = 0;
        this.sampleCount = 0;
      }
    }
  }

  mix() {
    const pulse = PULSE_MIX[this.pulse1.output + this.pulse2.output];
    const tnd = TND_MIX[3 * this.triangle.output + 2 * this.noise.output + this.dmc.output];
    return pulse + tnd;
  }

  emitSample(raw) {
    // DC blocker (~90Hz) then a gentle one-pole low-pass (~14kHz).
    const hp = raw - this.hpPrevIn + 0.9926 * this.hpPrevOut;
    this.hpPrevIn = raw;
    this.hpPrevOut = hp;

    const lp = this.lpPrev + 0.815686 * (hp - this.lpPrev);
    this.lpPrev = lp;

    let sample = lp * 2.2 * this.masterVolume;
    if (sample > 1) sample = 1;
    else if (sample < -1) sample = -1;

    const next = (this.writeIndex + 1) & this.bufferMask;
    if (next !== this.readIndex) {
      this.buffer[this.writeIndex] = sample;
      this.writeIndex = next;
    }
    // If the ring is full the consumer is behind; dropping the newest sample
    // is preferable to overwriting unplayed audio.
  }

  get available() {
    return (this.writeIndex - this.readIndex) & this.bufferMask;
  }

  /** Drain up to `out.length` samples; pads with the last value on underrun. */
  readSamples(out) {
    const count = out.length;
    let last = 0;
    let i = 0;
    for (; i < count && this.readIndex !== this.writeIndex; i++) {
      last = this.buffer[this.readIndex];
      out[i] = last;
      this.readIndex = (this.readIndex + 1) & this.bufferMask;
    }
    for (; i < count; i++) out[i] = last;
    return i;
  }

  clearBuffer() {
    this.readIndex = this.writeIndex;
  }

  saveState() {
    return {
      pulse1: this.pulse1.saveState(),
      pulse2: this.pulse2.saveState(),
      triangle: this.triangle.saveState(),
      noise: this.noise.saveState(),
      dmc: this.dmc.saveState(),
      frameCounter: this.frameCounter, frameMode: this.frameMode,
      frameIRQInhibit: this.frameIRQInhibit, frameInterrupt: this.frameInterrupt,
      evenCycle: this.evenCycle,
    };
  }

  loadState(s) {
    this.pulse1.loadState(s.pulse1);
    this.pulse2.loadState(s.pulse2);
    this.triangle.loadState(s.triangle);
    this.noise.loadState(s.noise);
    this.dmc.loadState(s.dmc);
    this.frameCounter = s.frameCounter;
    this.frameMode = s.frameMode;
    this.frameIRQInhibit = s.frameIRQInhibit;
    this.frameInterrupt = s.frameInterrupt;
    this.evenCycle = s.evenCycle;
    this.clearBuffer();
  }
}
