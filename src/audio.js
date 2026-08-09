// Audio output.
//
// The APU produces samples into a ring buffer at the AudioContext's sample
// rate. Each emulated frame we hand the accumulated samples to an
// AudioWorklet, which keeps its own queue and drains it in the audio thread.
// The worklet reports its queue depth back so the main loop can pace itself
// (see main.js) instead of relying on requestAnimationFrame timing alone.

const WORKLET_SOURCE = `
class NESProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.capacity = 32768;
    this.buffer = new Float32Array(this.capacity);
    this.read = 0;
    this.write = 0;
    this.lastSample = 0;
    this.reportCounter = 0;
    this.underruns = 0;

    this.port.onmessage = (event) => {
      const data = event.data;
      if (data.type === 'samples') {
        this.enqueue(data.samples);
      } else if (data.type === 'flush') {
        this.read = this.write = 0;
        this.lastSample = 0;
      }
    };
  }

  get queued() {
    return (this.write - this.read + this.capacity) % this.capacity;
  }

  enqueue(samples) {
    for (let i = 0; i < samples.length; i++) {
      const next = (this.write + 1) % this.capacity;
      if (next === this.read) break;   // full: drop the rest
      this.buffer[this.write] = samples[i];
      this.write = next;
    }
  }

  process(inputs, outputs) {
    const channel = outputs[0][0];
    if (!channel) return true;

    for (let i = 0; i < channel.length; i++) {
      if (this.read !== this.write) {
        this.lastSample = this.buffer[this.read];
        this.read = (this.read + 1) % this.capacity;
      } else {
        // Underrun: decay toward silence rather than clicking.
        this.lastSample *= 0.98;
        this.underruns++;
      }
      channel[i] = this.lastSample;
    }

    // Mirror to any additional output channels.
    for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(channel);

    if (++this.reportCounter >= 16) {
      this.reportCounter = 0;
      this.port.postMessage({ queued: this.queued, underruns: this.underruns });
    }
    return true;
  }
}
registerProcessor('nes-audio', NESProcessor);
`;

export class AudioBackend {
  constructor() {
    this.context = null;
    this.node = null;
    this.gain = null;
    this.scratch = new Float32Array(4096);
    this.queued = 0;
    this.underruns = 0;
    this.ready = false;
    this.usingFallback = false;
    this.muted = false;
    this.volume = 0.7;
  }

  get sampleRate() {
    return this.context ? this.context.sampleRate : 44100;
  }

  /** Latency in samples currently sitting in the worklet's queue. */
  get queuedSamples() { return this.queued; }

  async init() {
    if (this.context) return;

    const Ctor = window.AudioContext || window.webkitAudioContext;
    if (!Ctor) throw new Error('Web Audio is not available in this browser.');

    this.context = new Ctor({ latencyHint: 'interactive' });

    this.gain = this.context.createGain();
    this.gain.gain.value = this.muted ? 0 : this.volume;
    this.gain.connect(this.context.destination);

    if (this.context.audioWorklet) {
      const blob = new Blob([WORKLET_SOURCE], { type: 'application/javascript' });
      const url = URL.createObjectURL(blob);
      try {
        await this.context.audioWorklet.addModule(url);
        this.node = new AudioWorkletNode(this.context, 'nes-audio', {
          numberOfInputs: 0,
          numberOfOutputs: 1,
          outputChannelCount: [1],
        });
        this.node.port.onmessage = (event) => {
          this.queued = event.data.queued;
          this.underruns = event.data.underruns;
        };
        this.node.connect(this.gain);
      } finally {
        URL.revokeObjectURL(url);
      }
    }

    if (!this.node) this.initFallback();

    this.ready = true;
  }

  // ScriptProcessorNode is deprecated but remains the only option in a few
  // older mobile browsers.
  initFallback() {
    this.usingFallback = true;
    this.fallbackBuffer = new Float32Array(32768);
    this.fallbackRead = 0;
    this.fallbackWrite = 0;
    this.lastSample = 0;

    const node = this.context.createScriptProcessor(2048, 0, 1);
    node.onaudioprocess = (event) => {
      const out = event.outputBuffer.getChannelData(0);
      for (let i = 0; i < out.length; i++) {
        if (this.fallbackRead !== this.fallbackWrite) {
          this.lastSample = this.fallbackBuffer[this.fallbackRead];
          this.fallbackRead = (this.fallbackRead + 1) % this.fallbackBuffer.length;
        } else {
          this.lastSample *= 0.98;
        }
        out[i] = this.lastSample;
      }
      this.queued = (this.fallbackWrite - this.fallbackRead + this.fallbackBuffer.length)
        % this.fallbackBuffer.length;
    };
    node.connect(this.gain);
    this.node = node;
  }

  /** Browsers start contexts suspended until a user gesture. */
  async resume() {
    if (!this.context) await this.init();
    if (this.context.state === 'suspended') {
      try { await this.context.resume(); } catch { /* user gesture required */ }
    }
    return this.context.state === 'running';
  }

  async suspend() {
    if (this.context && this.context.state === 'running') {
      try { await this.context.suspend(); } catch { /* ignore */ }
    }
  }

  setVolume(value) {
    this.volume = Math.max(0, Math.min(1, value));
    if (this.gain) this.gain.gain.value = this.muted ? 0 : this.volume;
  }

  setMuted(muted) {
    this.muted = muted;
    if (this.gain) this.gain.gain.value = muted ? 0 : this.volume;
  }

  /** Move everything the APU has produced into the audio thread. */
  pump(apu) {
    if (!this.ready) return;

    let available = apu.available;
    while (available > 0) {
      const count = Math.min(available, this.scratch.length);
      const view = count === this.scratch.length
        ? this.scratch
        : this.scratch.subarray(0, count);
      apu.readSamples(view);

      if (this.usingFallback) {
        for (let i = 0; i < count; i++) {
          const next = (this.fallbackWrite + 1) % this.fallbackBuffer.length;
          if (next === this.fallbackRead) break;
          this.fallbackBuffer[this.fallbackWrite] = view[i];
          this.fallbackWrite = next;
        }
      } else {
        // The worklet needs its own copy; the scratch buffer is reused.
        this.node.port.postMessage({ type: 'samples', samples: view.slice() });
      }

      available -= count;
    }
  }

  flush(apu) {
    if (apu) apu.clearBuffer();
    this.queued = 0;
    if (this.usingFallback) {
      this.fallbackRead = this.fallbackWrite = 0;
    } else if (this.node) {
      this.node.port.postMessage({ type: 'flush' });
    }
  }
}
