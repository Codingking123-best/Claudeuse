// GBA sound.
//
// Six channels: the four Game Boy PSG voices (two squares, a wave table and a
// noise generator), plus the GBA's two additions — Direct Sound A and B, which
// play 8-bit PCM out of a FIFO that DMA refills whenever a timer overflows.
//
// The PSG side keeps the Game Boy's 512Hz frame sequencer driving length,
// envelope and sweep. Everything is mixed at the CPU clock and box-filtered
// down to the host's sample rate.

const SOUND_CLOCK_HZ = 16777216;

// Duty patterns, flattened to (duty << 3) | step.
const DUTY_TABLE = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 1,   // 12.5%
  1, 0, 0, 0, 0, 0, 0, 1,   // 25%
  1, 0, 0, 0, 0, 1, 1, 1,   // 50%
  0, 1, 1, 1, 1, 1, 1, 0,   // 75%
]);

const NOISE_DIVISORS = new Uint16Array([8, 16, 32, 48, 64, 80, 96, 112]);

class Envelope {
  constructor() { this.reset(); }

  reset() {
    this.initialVolume = 0;
    this.increasing = false;
    this.period = 0;
    this.volume = 0;
    this.timer = 0;
  }

  write(value) {
    this.initialVolume = (value >> 4) & 0x0f;
    this.increasing = (value & 0x08) !== 0;
    this.period = value & 0x07;
  }

  trigger() {
    this.volume = this.initialVolume;
    this.timer = this.period;
  }

  clock() {
    if (this.period === 0) return;
    if (this.timer > 0) this.timer--;
    if (this.timer !== 0) return;

    this.timer = this.period;
    if (this.increasing && this.volume < 15) this.volume++;
    else if (!this.increasing && this.volume > 0) this.volume--;
  }
}

class SquareChannel {
  constructor(hasSweep) {
    this.hasSweep = hasSweep;
    this.envelope = new Envelope();
    this.reset();
  }

  reset() {
    this.enabled = false;
    this.duty = 0;
    this.step = 0;
    this.timer = 0;
    this.frequency = 0;
    this.lengthCounter = 0;
    this.lengthEnabled = false;
    this.envelope.reset();

    this.sweepPeriod = 0;
    this.sweepNegate = false;
    this.sweepShift = 0;
    this.sweepTimer = 0;
    this.sweepEnabled = false;
    this.shadowFrequency = 0;
  }

  writeSweep(value) {
    this.sweepPeriod = (value >> 4) & 0x07;
    this.sweepNegate = (value & 0x08) !== 0;
    this.sweepShift = value & 0x07;
  }

  writeDutyLength(value) {
    this.duty = (value >> 6) & 3;
    this.lengthCounter = 64 - (value & 0x3f);
    this.envelope.write(value >> 8);
  }

  writeControl(value) {
    this.frequency = value & 0x07ff;
    this.lengthEnabled = (value & 0x4000) !== 0;
    if (value & 0x8000) this.trigger();
  }

  trigger() {
    this.enabled = true;
    if (this.lengthCounter === 0) this.lengthCounter = 64;
    this.timer = (2048 - this.frequency) * 16;
    this.envelope.trigger();

    if (this.hasSweep) {
      this.shadowFrequency = this.frequency;
      this.sweepTimer = this.sweepPeriod === 0 ? 8 : this.sweepPeriod;
      this.sweepEnabled = this.sweepPeriod !== 0 || this.sweepShift !== 0;
    }
  }

  step2(cycles) {
    this.timer -= cycles;
    while (this.timer <= 0) {
      this.timer += Math.max(1, (2048 - this.frequency) * 16);
      this.step = (this.step + 1) & 7;
    }
  }

  clockLength() {
    if (!this.lengthEnabled || this.lengthCounter === 0) return;
    if (--this.lengthCounter === 0) this.enabled = false;
  }

  clockSweep() {
    if (!this.hasSweep || !this.sweepEnabled) return;
    if (this.sweepTimer > 0) this.sweepTimer--;
    if (this.sweepTimer !== 0) return;

    this.sweepTimer = this.sweepPeriod === 0 ? 8 : this.sweepPeriod;
    if (this.sweepPeriod === 0) return;

    const delta = this.shadowFrequency >> this.sweepShift;
    const next = this.sweepNegate
      ? this.shadowFrequency - delta
      : this.shadowFrequency + delta;

    if (next > 2047) {
      this.enabled = false;
    } else if (this.sweepShift !== 0) {
      this.shadowFrequency = next;
      this.frequency = next;
    }
  }

  get output() {
    if (!this.enabled) return 0;
    if (DUTY_TABLE[(this.duty << 3) | this.step] === 0) return 0;
    return this.envelope.volume;
  }
}

class WaveChannel {
  constructor() {
    // Two banks of sixteen bytes, each holding 32 four-bit samples.
    this.ram = new Uint8Array(32);
    this.reset();
  }

  reset() {
    this.enabled = false;
    this.dacEnabled = false;
    this.bank = 0;
    this.twoBanks = false;
    this.position = 0;
    this.timer = 0;
    this.frequency = 0;
    this.volumeCode = 0;
    this.forceVolume = false;
    this.lengthCounter = 0;
    this.lengthEnabled = false;
    this.ram.fill(0);
  }

  writeControl(value) {
    this.twoBanks = (value & 0x20) !== 0;
    this.bank = (value >> 6) & 1;
    this.dacEnabled = (value & 0x80) !== 0;
    if (!this.dacEnabled) this.enabled = false;
  }

  writeLengthVolume(value) {
    this.lengthCounter = 256 - (value & 0xff);
    this.volumeCode = (value >> 13) & 3;
    this.forceVolume = (value & 0x8000) !== 0;   // 75% regardless of the code
  }

  writeFrequency(value) {
    this.frequency = value & 0x07ff;
    this.lengthEnabled = (value & 0x4000) !== 0;
    if (value & 0x8000) this.trigger();
  }

  trigger() {
    if (this.dacEnabled) this.enabled = true;
    if (this.lengthCounter === 0) this.lengthCounter = 256;
    this.position = 0;
    this.timer = (2048 - this.frequency) * 8;
  }

  step2(cycles) {
    if (!this.enabled) return;
    this.timer -= cycles;
    while (this.timer <= 0) {
      this.timer += Math.max(1, (2048 - this.frequency) * 8);
      this.position = (this.position + 1) % (this.twoBanks ? 64 : 32);
    }
  }

  clockLength() {
    if (!this.lengthEnabled || this.lengthCounter === 0) return;
    if (--this.lengthCounter === 0) this.enabled = false;
  }

  get output() {
    if (!this.enabled || !this.dacEnabled) return 0;

    // In two-bank mode the position runs across both banks; otherwise it
    // stays inside the selected one.
    const index = this.twoBanks ? this.position : (this.bank * 32 + this.position);
    const byte = this.ram[(index >> 1) & 0x1f];
    const sample = (index & 1) ? (byte & 0x0f) : (byte >> 4);

    if (this.forceVolume) return (sample * 3) >> 2;    // 75%
    switch (this.volumeCode) {
      case 0: return 0;
      case 1: return sample;
      case 2: return sample >> 1;
      default: return sample >> 2;
    }
  }
}

class NoiseChannel {
  constructor() {
    this.envelope = new Envelope();
    this.reset();
  }

  reset() {
    this.enabled = false;
    this.shiftRegister = 0x7fff;
    this.timer = 0;
    this.divisorCode = 0;
    this.clockShift = 0;
    this.shortMode = false;
    this.lengthCounter = 0;
    this.lengthEnabled = false;
    this.envelope.reset();
  }

  writeLengthEnvelope(value) {
    this.lengthCounter = 64 - (value & 0x3f);
    this.envelope.write(value >> 8);
  }

  writeControl(value) {
    this.divisorCode = value & 0x07;
    this.shortMode = (value & 0x08) !== 0;
    this.clockShift = (value >> 4) & 0x0f;
    this.lengthEnabled = (value & 0x4000) !== 0;
    if (value & 0x8000) this.trigger();
  }

  get period() {
    return Math.max(1, (NOISE_DIVISORS[this.divisorCode] << this.clockShift) * 4);
  }

  trigger() {
    this.enabled = true;
    if (this.lengthCounter === 0) this.lengthCounter = 64;
    this.timer = this.period;
    this.shiftRegister = 0x7fff;
    this.envelope.trigger();
  }

  step2(cycles) {
    if (!this.enabled) return;
    this.timer -= cycles;
    while (this.timer <= 0) {
      this.timer += this.period;
      const feedback = (this.shiftRegister ^ (this.shiftRegister >> 1)) & 1;
      this.shiftRegister = (this.shiftRegister >> 1) | (feedback << 14);
      if (this.shortMode) {
        this.shiftRegister = (this.shiftRegister & ~0x40) | (feedback << 6);
      }
    }
  }

  clockLength() {
    if (!this.lengthEnabled || this.lengthCounter === 0) return;
    if (--this.lengthCounter === 0) this.enabled = false;
  }

  get output() {
    if (!this.enabled) return 0;
    return (this.shiftRegister & 1) ? 0 : this.envelope.volume;
  }
}

/** Direct Sound: an 8-bit PCM stream fed from a 32-byte FIFO by DMA. */
class DirectSound {
  constructor(index) {
    this.index = index;
    this.reset();
  }

  reset() {
    this.fifo = new Int8Array(32);
    this.head = 0;
    this.count = 0;
    this.current = 0;
    this.timerIndex = 0;
    this.volumeHalf = true;
    this.enableLeft = false;
    this.enableRight = false;
  }

  push(word) {
    for (let i = 0; i < 4; i++) {
      if (this.count >= 32) break;
      this.fifo[(this.head + this.count) & 31] = (word >> (i * 8)) & 0xff;
      this.count++;
    }
  }

  /** A timer overflow advances the stream by one sample. */
  tick() {
    if (this.count > 0) {
      this.current = this.fifo[this.head];
      this.head = (this.head + 1) & 31;
      this.count--;
    }
    return this.count <= 16;   // ask DMA to refill
  }

  clear() {
    this.head = 0;
    this.count = 0;
    this.current = 0;
  }

  get output() {
    return this.volumeHalf ? (this.current >> 1) : this.current;
  }
}

export class APU {
  constructor(gba, sampleRate = 44100) {
    this.gba = gba;
    this.sampleRate = sampleRate;

    this.square1 = new SquareChannel(true);
    this.square2 = new SquareChannel(false);
    this.wave = new WaveChannel();
    this.noise = new NoiseChannel();
    this.directA = new DirectSound(0);
    this.directB = new DirectSound(1);

    this.buffer = new Float32Array(65536);
    this.bufferMask = this.buffer.length - 1;
    this.writeIndex = 0;
    this.readIndex = 0;
    this.masterVolume = 1;

    this.reset();
  }

  reset() {
    this.square1.reset();
    this.square2.reset();
    this.wave.reset();
    this.noise.reset();
    this.directA.reset();
    this.directB.reset();

    this.masterEnable = false;
    this.psgVolumeLeft = 0;
    this.psgVolumeRight = 0;
    this.psgEnableLeft = 0;
    this.psgEnableRight = 0;
    this.psgVolumeCode = 0;   // 0 = 25%, 1 = 50%, 2 = 100%
    this.soundBias = 0x200;

    this.sequencerCounter = 0;
    this.sequencerStep = 0;

    this.sampleTimer = 0;
    this.cyclesPerSample = SOUND_CLOCK_HZ / this.sampleRate;
    this.accumulatorLeft = 0;
    this.accumulatorRight = 0;
    this.sampleCount = 0;

    this.hpPrev = 0;
    this.hpPrevOut = 0;

    this.writeIndex = 0;
    this.readIndex = 0;
    this.buffer.fill(0);
  }

  setSampleRate(rate) {
    this.sampleRate = rate;
    this.cyclesPerSample = SOUND_CLOCK_HZ / rate;
  }

  // ---- Registers ----

  readRegister(offset) {
    switch (offset) {
      case 0x060: return (this.square1.sweepPeriod << 4) |
        (this.square1.sweepNegate ? 8 : 0) | this.square1.sweepShift;
      case 0x084: {
        let value = this.masterEnable ? 0x80 : 0;
        if (this.square1.enabled) value |= 1;
        if (this.square2.enabled) value |= 2;
        if (this.wave.enabled) value |= 4;
        if (this.noise.enabled) value |= 8;
        return value;
      }
      case 0x088: return this.soundBias;
      default:
        if (offset >= 0x090 && offset < 0x0a0) {
          // The register window exposes the bank that is *not* playing.
          const base = this.wave.bank ? 0 : 16;
          const index = base + (offset - 0x090);
          return this.wave.ram[index] | (this.wave.ram[index + 1] << 8);
        }
        return 0;
    }
  }

  writeRegister(offset, value) {
    // With the master disable set, only the enable register responds.
    if (!this.masterEnable && offset !== 0x084 && offset < 0x090) return;

    switch (offset) {
      case 0x060: this.square1.writeSweep(value); return;
      case 0x062: this.square1.writeDutyLength(value); return;
      case 0x064: this.square1.writeControl(value); return;

      case 0x068: this.square2.writeDutyLength(value); return;
      case 0x06c: this.square2.writeControl(value); return;

      case 0x070: this.wave.writeControl(value); return;
      case 0x072: this.wave.writeLengthVolume(value); return;
      case 0x074: this.wave.writeFrequency(value); return;

      case 0x078: this.noise.writeLengthEnvelope(value); return;
      case 0x07c: this.noise.writeControl(value); return;

      case 0x080:
        this.psgVolumeRight = value & 7;
        this.psgVolumeLeft = (value >> 4) & 7;
        this.psgEnableRight = (value >> 8) & 0x0f;
        this.psgEnableLeft = (value >> 12) & 0x0f;
        return;

      case 0x082:
        this.psgVolumeCode = value & 3;
        this.directA.volumeHalf = (value & 0x0004) === 0;
        this.directB.volumeHalf = (value & 0x0008) === 0;
        this.directA.enableRight = (value & 0x0100) !== 0;
        this.directA.enableLeft = (value & 0x0200) !== 0;
        this.directA.timerIndex = (value >> 10) & 1;
        if (value & 0x0800) this.directA.clear();
        this.directB.enableRight = (value & 0x1000) !== 0;
        this.directB.enableLeft = (value & 0x2000) !== 0;
        this.directB.timerIndex = (value >> 14) & 1;
        if (value & 0x8000) this.directB.clear();
        return;

      case 0x084: {
        const enable = (value & 0x80) !== 0;
        if (!enable && this.masterEnable) {
          this.square1.reset();
          this.square2.reset();
          this.wave.reset();
          this.noise.reset();
        }
        this.masterEnable = enable;
        return;
      }

      case 0x088:
        this.soundBias = value;
        return;

      default:
        if (offset >= 0x090 && offset < 0x0a0) {
          const base = this.wave.bank ? 0 : 16;
          const index = base + (offset - 0x090);
          this.wave.ram[index] = value & 0xff;
          this.wave.ram[index + 1] = (value >> 8) & 0xff;
        }
        return;
    }
  }

  writeFifo(channel, value) {
    (channel === 0 ? this.directA : this.directB).push(value);
  }

  /** A timer overflow clocks whichever direct sound channels follow it. */
  onTimerOverflow(index) {
    for (const [channel, address] of [[this.directA, 0x040000a0], [this.directB, 0x040000a4]]) {
      if (channel.timerIndex !== index) continue;
      if (channel.tick()) this.gba.dma.triggerSoundFifo(address);
    }
  }

  // ---- Mixing ----

  step(cycles) {
    this.square1.step2(cycles);
    this.square2.step2(cycles);
    this.wave.step2(cycles);
    this.noise.step2(cycles);

    // The 512Hz frame sequencer drives length, envelope and sweep.
    this.sequencerCounter += cycles;
    const sequencerPeriod = SOUND_CLOCK_HZ / 512;
    while (this.sequencerCounter >= sequencerPeriod) {
      this.sequencerCounter -= sequencerPeriod;
      this.clockSequencer();
    }

    this.sampleTimer += cycles;
    this.mixInto(cycles);

    while (this.sampleTimer >= this.cyclesPerSample) {
      this.sampleTimer -= this.cyclesPerSample;
      this.emitSample();
    }
  }

  clockSequencer() {
    const step = this.sequencerStep;
    this.sequencerStep = (step + 1) & 7;

    if ((step & 1) === 0) {
      this.square1.clockLength();
      this.square2.clockLength();
      this.wave.clockLength();
      this.noise.clockLength();
    }
    if (step === 2 || step === 6) this.square1.clockSweep();
    if (step === 7) {
      this.square1.envelope.clock();
      this.square2.envelope.clock();
      this.noise.envelope.clock();
    }
  }

  mixInto(cycles) {
    if (!this.masterEnable) {
      this.sampleCount += cycles;
      return;
    }

    const psg = [this.square1.output, this.square2.output, this.wave.output, this.noise.output];

    let left = 0;
    let right = 0;
    for (let i = 0; i < 4; i++) {
      if (this.psgEnableLeft & (1 << i)) left += psg[i];
      if (this.psgEnableRight & (1 << i)) right += psg[i];
    }

    // PSG output is scaled by the per-side volume and the global code.
    const psgScale = [0.25, 0.5, 1, 1][this.psgVolumeCode] / 60;
    left = left * (this.psgVolumeLeft + 1) * psgScale;
    right = right * (this.psgVolumeRight + 1) * psgScale;

    const directScale = 1 / 256;
    if (this.directA.enableLeft) left += this.directA.output * directScale;
    if (this.directA.enableRight) right += this.directA.output * directScale;
    if (this.directB.enableLeft) left += this.directB.output * directScale;
    if (this.directB.enableRight) right += this.directB.output * directScale;

    this.accumulatorLeft += left * cycles;
    this.accumulatorRight += right * cycles;
    this.sampleCount += cycles;
  }

  emitSample() {
    if (this.sampleCount === 0) return;

    const left = this.accumulatorLeft / this.sampleCount;
    const right = this.accumulatorRight / this.sampleCount;
    this.accumulatorLeft = 0;
    this.accumulatorRight = 0;
    this.sampleCount = 0;

    // A DC blocker keeps the direct sound channels from drifting the output.
    const mono = (left + right) * 0.5;
    const filtered = mono - this.hpPrev + 0.996 * this.hpPrevOut;
    this.hpPrev = mono;
    this.hpPrevOut = filtered;

    let sample = filtered * this.masterVolume;
    if (sample > 1) sample = 1;
    else if (sample < -1) sample = -1;

    const next = (this.writeIndex + 1) & this.bufferMask;
    if (next !== this.readIndex) {
      this.buffer[this.writeIndex] = sample;
      this.writeIndex = next;
    }
  }

  get available() {
    return (this.writeIndex - this.readIndex) & this.bufferMask;
  }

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

  clearBuffer() { this.readIndex = this.writeIndex; }

  saveState() {
    const channel = (c) => JSON.parse(JSON.stringify(c, (key, value) =>
      (value instanceof Int8Array || value instanceof Uint8Array)
        ? Array.from(value) : value));
    return {
      square1: channel(this.square1),
      square2: channel(this.square2),
      wave: channel(this.wave),
      noise: channel(this.noise),
      directA: channel(this.directA),
      directB: channel(this.directB),
      masterEnable: this.masterEnable,
      psgVolumeLeft: this.psgVolumeLeft, psgVolumeRight: this.psgVolumeRight,
      psgEnableLeft: this.psgEnableLeft, psgEnableRight: this.psgEnableRight,
      psgVolumeCode: this.psgVolumeCode, soundBias: this.soundBias,
      sequencerCounter: this.sequencerCounter, sequencerStep: this.sequencerStep,
    };
  }

  loadState(s) {
    const restore = (target, source) => {
      for (const [key, value] of Object.entries(source)) {
        if (target[key] instanceof Int8Array || target[key] instanceof Uint8Array) {
          target[key].set(value);
        } else if (typeof value === 'object' && value !== null && target[key]) {
          restore(target[key], value);
        } else {
          target[key] = value;
        }
      }
    };

    restore(this.square1, s.square1);
    restore(this.square2, s.square2);
    restore(this.wave, s.wave);
    restore(this.noise, s.noise);
    restore(this.directA, s.directA);
    restore(this.directB, s.directB);

    this.masterEnable = s.masterEnable;
    this.psgVolumeLeft = s.psgVolumeLeft; this.psgVolumeRight = s.psgVolumeRight;
    this.psgEnableLeft = s.psgEnableLeft; this.psgEnableRight = s.psgEnableRight;
    this.psgVolumeCode = s.psgVolumeCode; this.soundBias = s.soundBias;
    this.sequencerCounter = s.sequencerCounter;
    this.sequencerStep = s.sequencerStep;
    this.clearBuffer();
  }
}
