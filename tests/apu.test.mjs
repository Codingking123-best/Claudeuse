import test from 'node:test';
import assert from 'node:assert/strict';

import { NES } from '../src/nes.js';
import { Assembler, buildRom } from './helpers.mjs';

function idleNES() {
  const a = new Assembler(0xc000);
  a.label('forever');
  a.op('JMP', 'ABS', 'forever');
  const nes = new NES();
  nes.loadROM(buildRom({ code: a.assemble(), origin: 0xc000 }));
  return nes;
}

function tick(apu, cycles) {
  for (let i = 0; i < cycles; i++) apu.tick();
}

test('$4003 loads the length counter from the lookup table', () => {
  const nes = idleNES();
  const apu = nes.apu;

  nes.cpuWrite(0x4015, 0x01);        // enable pulse 1
  nes.cpuWrite(0x4003, 0x08);        // length index 1 -> 254
  assert.equal(apu.pulse1.lengthCounter, 254);

  nes.cpuWrite(0x4003, 0x00);        // length index 0 -> 10
  assert.equal(apu.pulse1.lengthCounter, 10);
});

test('a disabled channel cannot load a length counter and is silenced', () => {
  const nes = idleNES();
  const apu = nes.apu;

  nes.cpuWrite(0x4015, 0x00);
  nes.cpuWrite(0x4003, 0x08);
  assert.equal(apu.pulse1.lengthCounter, 0);

  nes.cpuWrite(0x4015, 0x01);
  nes.cpuWrite(0x4003, 0x08);
  assert.equal(apu.pulse1.lengthCounter, 254);

  nes.cpuWrite(0x4015, 0x00);        // disabling clears it again
  assert.equal(apu.pulse1.lengthCounter, 0);
});

test('$4015 reports which channels still have length remaining', () => {
  const nes = idleNES();

  nes.cpuWrite(0x4015, 0x0f);
  nes.cpuWrite(0x4003, 0x08);        // pulse 1
  nes.cpuWrite(0x400b, 0x08);        // triangle
  assert.equal(nes.cpuRead(0x4015) & 0x0f, 0x05);

  nes.cpuWrite(0x4007, 0x08);        // pulse 2
  nes.cpuWrite(0x400f, 0x08);        // noise
  assert.equal(nes.cpuRead(0x4015) & 0x0f, 0x0f);
});

test('the half-frame clock decrements length counters', () => {
  const nes = idleNES();
  const apu = nes.apu;

  nes.cpuWrite(0x4015, 0x01);
  nes.cpuWrite(0x4000, 0x00);        // length halt clear
  nes.cpuWrite(0x4003, 0x08);        // 254

  apu.clockHalfFrame();
  assert.equal(apu.pulse1.lengthCounter, 253);

  nes.cpuWrite(0x4000, 0x20);        // set the halt bit
  apu.clockHalfFrame();
  assert.equal(apu.pulse1.lengthCounter, 253, 'a halted counter should freeze');
});

test('the envelope decays and loops', () => {
  const nes = idleNES();
  const envelope = nes.apu.pulse1.envelope;

  nes.cpuWrite(0x4000, 0x00);        // volume/period 0, no loop, not constant
  nes.cpuWrite(0x4003, 0x08);        // sets the start flag

  envelope.clock();
  assert.equal(envelope.decay, 15);

  for (let i = 0; i < 15; i++) envelope.clock();
  assert.equal(envelope.decay, 0);

  envelope.clock();
  assert.equal(envelope.decay, 0, 'without loop the envelope stays at zero');

  envelope.loop = true;
  envelope.clock();
  assert.equal(envelope.decay, 15, 'with loop it wraps back to full');
});

test('constant-volume mode bypasses the envelope', () => {
  const nes = idleNES();
  const envelope = nes.apu.pulse1.envelope;

  nes.cpuWrite(0x4000, 0x1a);        // constant volume, level 10
  assert.equal(envelope.output, 10);
});

test('a pulse channel is muted below period 8 and above $7FF', () => {
  const nes = idleNES();
  const pulse = nes.apu.pulse1;

  nes.cpuWrite(0x4015, 0x01);
  nes.cpuWrite(0x4000, 0x9f);        // duty 2, halt, constant volume 15
  nes.cpuWrite(0x4003, 0x08);

  nes.cpuWrite(0x4002, 0x07);        // period 7
  nes.cpuWrite(0x4003, 0x08);
  assert.equal(pulse.muted, true);

  nes.cpuWrite(0x4002, 0x40);        // period 64
  nes.cpuWrite(0x4003, 0x08);
  assert.equal(pulse.muted, false);
});

test('the pulse duty sequencer produces a square wave', () => {
  const nes = idleNES();
  const apu = nes.apu;
  const pulse = apu.pulse1;

  nes.cpuWrite(0x4015, 0x01);
  nes.cpuWrite(0x4000, 0xbf);        // duty 2 (50%), halt, constant volume 15
  nes.cpuWrite(0x4002, 0x20);
  nes.cpuWrite(0x4003, 0x08);

  const seen = new Set();
  for (let i = 0; i < 4000; i++) {
    apu.tick();
    seen.add(pulse.output);
  }

  assert.deepEqual([...seen].sort((a, b) => a - b), [0, 15],
    'a 50% duty cycle should alternate between silence and full volume');
});

test('the noise shift register produces a long non-repeating sequence', () => {
  const nes = idleNES();
  const noise = nes.apu.noise;

  nes.cpuWrite(0x4015, 0x08);
  nes.cpuWrite(0x400c, 0x3f);        // halt, constant volume 15
  nes.cpuWrite(0x400e, 0x00);        // shortest period
  nes.cpuWrite(0x400f, 0x08);

  noise.timerPeriod = 0;             // shift on every clock, not every 4th
  const first = [];
  for (let i = 0; i < 64; i++) {
    noise.clockTimer();
    first.push(noise.shiftRegister);
  }

  assert.equal(new Set(first).size, first.length, 'the LFSR should not repeat this quickly');
  assert.ok(first.every((value) => value !== 0), 'the LFSR must never reach zero');
});

test('noise mode 1 has a much shorter period than mode 0', () => {
  const nes = idleNES();
  const noise = nes.apu.noise;

  nes.cpuWrite(0x400e, 0x80);        // mode 1
  noise.timerPeriod = 0;
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    noise.clockTimer();
    seen.add(noise.shiftRegister);
  }
  assert.ok(seen.size < 100, `mode 1 should cycle in 93 steps, saw ${seen.size} states`);
});

test('the triangle needs both its length and linear counters to run', () => {
  const nes = idleNES();
  const apu = nes.apu;
  const triangle = apu.triangle;

  nes.cpuWrite(0x4015, 0x04);
  nes.cpuWrite(0x4008, 0xff);        // control flag set, reload 127
  nes.cpuWrite(0x400a, 0x40);
  nes.cpuWrite(0x400b, 0x08);        // loads length and sets the reload flag

  assert.equal(triangle.output, 0, 'the linear counter has not been reloaded yet');

  apu.clockQuarterFrame();
  assert.ok(triangle.linearCounter > 0);

  const values = new Set();
  for (let i = 0; i < 5000; i++) {
    apu.tick();
    values.add(triangle.output);
  }
  assert.ok(values.size > 8, `the triangle should sweep its ramp, saw ${values.size} levels`);
});

test('the frame counter raises an IRQ in 4-step mode', () => {
  const nes = idleNES();
  const apu = nes.apu;

  nes.cpuWrite(0x4017, 0x00);        // 4-step, IRQ enabled
  assert.equal(apu.frameInterrupt, false);

  tick(apu, 29829);
  assert.equal(apu.frameInterrupt, true);
  assert.notEqual(nes.cpu.irqLine, 0);

  // Reading the status register acknowledges it.
  const status = nes.cpuRead(0x4015);
  assert.ok(status & 0x40);
  assert.equal(apu.frameInterrupt, false);
  assert.equal(nes.cpu.irqLine, 0);
});

test('5-step mode never raises the frame IRQ', () => {
  const nes = idleNES();
  const apu = nes.apu;

  nes.cpuWrite(0x4017, 0x80);
  tick(apu, 40000);
  assert.equal(apu.frameInterrupt, false);
});

test('setting the inhibit bit clears a pending frame IRQ', () => {
  const nes = idleNES();
  const apu = nes.apu;

  nes.cpuWrite(0x4017, 0x00);
  tick(apu, 29829);
  assert.equal(apu.frameInterrupt, true);

  nes.cpuWrite(0x4017, 0x40);
  assert.equal(apu.frameInterrupt, false);
  assert.equal(nes.cpu.irqLine, 0);
});

test('switching to 5-step mode immediately clocks the sequencer', () => {
  const nes = idleNES();
  const apu = nes.apu;

  nes.cpuWrite(0x4015, 0x01);
  nes.cpuWrite(0x4000, 0x00);
  nes.cpuWrite(0x4003, 0x08);        // length 254

  nes.cpuWrite(0x4017, 0x80);
  assert.equal(apu.pulse1.lengthCounter, 253, 'the half-frame clock should have fired');
});

test('the DMC fetches samples, stalls the CPU and can raise an IRQ', () => {
  const nes = idleNES();
  const apu = nes.apu;

  nes.cpuWrite(0x4010, 0x80);        // IRQ enabled, rate 0, no loop
  nes.cpuWrite(0x4012, 0x00);        // sample at $C000
  nes.cpuWrite(0x4013, 0x00);        // length 1 byte

  const stallBefore = nes.cpu.stallCycles;
  nes.cpuWrite(0x4015, 0x10);        // enable the DMC

  assert.ok(nes.cpu.stallCycles > stallBefore, 'a sample fetch should steal CPU cycles');
  assert.equal(apu.dmc.sampleBufferFilled, true);
  assert.equal(apu.dmc.interrupt, true, 'the last byte of a non-looping sample raises the IRQ');
  assert.notEqual(nes.cpu.irqLine, 0);

  assert.ok(nes.cpuRead(0x4015) & 0x80);

  nes.cpuWrite(0x4010, 0x00);        // clearing the enable bit acknowledges
  assert.equal(apu.dmc.interrupt, false);
});

test('the DMC delta modulates its output level', () => {
  const nes = idleNES();
  const apu = nes.apu;
  const dmc = apu.dmc;

  nes.cpuWrite(0x4011, 0x40);        // start at level 64
  assert.equal(dmc.output, 64);

  dmc.enabled = true;
  dmc.silence = false;
  dmc.shiftRegister = 0xff;          // all ones: climb
  dmc.bitsRemaining = 8;
  dmc.timer = 0;
  dmc.timerPeriod = 1;

  const start = dmc.output;
  for (let i = 0; i < 8; i++) {
    dmc.timer = 0;
    dmc.clockTimer();
  }
  assert.ok(dmc.output > start, `output should rise, went ${start} -> ${dmc.output}`);
});

test('the mixer is non-linear and stays inside the unit range', () => {
  const nes = idleNES();
  const apu = nes.apu;

  apu.pulse1.enabled = true;
  apu.pulse1.lengthCounter = 10;
  apu.pulse1.timerPeriod = 100;
  apu.pulse1.envelope.constant = true;
  apu.pulse1.envelope.volume = 15;
  apu.pulse1.duty = 2;
  apu.pulse1.dutyStep = 1;
  apu.pulse1.updateTarget();

  const one = apu.mix();

  apu.pulse2.enabled = true;
  apu.pulse2.lengthCounter = 10;
  apu.pulse2.timerPeriod = 100;
  apu.pulse2.envelope.constant = true;
  apu.pulse2.envelope.volume = 15;
  apu.pulse2.duty = 2;
  apu.pulse2.dutyStep = 1;
  apu.pulse2.updateTarget();

  const two = apu.mix();

  assert.ok(two > one, 'two channels should be louder than one');
  assert.ok(two < one * 2, 'but not twice as loud — the mixer is non-linear');
  assert.ok(two <= 1);
});

test('running a frame fills the output ring buffer with audible samples', () => {
  const nes = idleNES();

  nes.apu.setSampleRate(44100);
  nes.cpuWrite(0x4015, 0x01);
  nes.cpuWrite(0x4000, 0xbf);        // duty 2, halt, constant volume 15
  nes.cpuWrite(0x4002, 0x40);
  nes.cpuWrite(0x4003, 0x08);

  nes.runFrame();

  const available = nes.apu.available;
  assert.ok(available > 600 && available < 900,
    `expected ~735 samples for one frame at 44.1kHz, got ${available}`);

  const out = new Float32Array(available);
  nes.apu.readSamples(out);

  assert.ok(out.some((s) => Math.abs(s) > 0.01), 'the tone should be audible');
  assert.ok(out.every((s) => s >= -1 && s <= 1), 'samples must stay in range');
  assert.equal(nes.apu.available, 0);
});

test('the sweep unit shifts the pulse period', () => {
  const nes = idleNES();
  const pulse = nes.apu.pulse2;

  nes.cpuWrite(0x4015, 0x02);
  nes.cpuWrite(0x4004, 0x9f);
  nes.cpuWrite(0x4006, 0x00);
  nes.cpuWrite(0x4007, 0x09);        // period $100
  assert.equal(pulse.timerPeriod, 0x100);

  nes.cpuWrite(0x4005, 0x81);        // sweep enabled, period 0, shift 1, up
  pulse.clockSweep();                // divider is already zero, so this applies
  assert.equal(pulse.timerPeriod, 0x180);

  pulse.clockSweep();                // and again: 0x180 + 0xC0
  assert.equal(pulse.timerPeriod, 0x240);

  // Sweeping past $7FF mutes the channel instead of wrapping.
  nes.cpuWrite(0x4002, 0xff);
  nes.cpuWrite(0x4007, 0x0f);        // period $7FF
  assert.equal(pulse.muted, true);
});
