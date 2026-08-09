// Measures ARM core throughput, which is the gating question for a pure-JS DS
// emulator: the console needs roughly 67M ARM9 cycles plus 33M ARM7 cycles per
// second, so the two cores together have to sustain tens of millions of
// instructions per second before any graphics work is even considered.
//
//   node ds/scripts/bench-arm.mjs [millionsOfInstructions]

import { ARMCore, MODE_SYS } from '../src/arm.js';
import {
  R, COND, FlatBus, dpImm, dpReg, mov, ldr, str, branch, thumb,
} from '../tests/helpers.mjs';

const TARGET_MILLIONS = Number(process.argv[2] || 40);

const BASE = 0x1000;
const DATA = 0x8000;

/**
 * A loop with a representative instruction mix: arithmetic, a shifted
 * operand, a load, a store, a compare and a taken branch. Games are of course
 * more varied, but this exercises the decode paths that dominate.
 */
function buildArmLoop() {
  return [
    mov(R.r0, 0),                                          // counter
    mov(R.r1, DATA),                                       // data pointer
    mov(R.r2, 1),
    // loop:
    dpImm('add', R.r0, R.r0, 1),                           // + 4
    dpReg('add', R.r3, R.r0, R.r2, { shift: 'lsl', amount: 2 }),
    ldr(R.r4, R.r1, 0),
    dpReg('eor', R.r4, R.r4, R.r3),
    str(R.r4, R.r1, 4),
    dpImm('and', R.r5, R.r0, 0xff),
    dpImm('cmp', R.r5, 0, 0, { s: true }),
    branch(-28, { cond: COND.ne }),                        // back to loop
    branch(-32),                                           // outer: repeat
  ];
}

function buildThumbLoop() {
  return [
    thumb.movImm(R.r0, 0),
    thumb.movImm(R.r1, 1),
    // loop:
    thumb.addImm(R.r0, 1),
    thumb.alu('eor', R.r2, R.r0),
    thumb.shift('lsl', R.r3, R.r0, 2),
    thumb.alu('add' in thumb ? 'orr' : 'orr', R.r3, R.r1),
    thumb.cmpImm(R.r0, 0),
    thumb.b(-10),
  ];
}

function benchmark(label, setup, instructions) {
  const { cpu } = setup();

  // Warm up so the JIT has compiled the dispatch paths before measuring.
  for (let i = 0; i < 2_000_000; i++) cpu.step();

  const start = process.hrtime.bigint();
  for (let i = 0; i < instructions; i++) cpu.step();
  const elapsedMs = Number(process.hrtime.bigint() - start) / 1e6;

  const perSecond = instructions / (elapsedMs / 1000);
  console.log(
    `${label.padEnd(18)} ${(perSecond / 1e6).toFixed(1).padStart(6)} M inst/s` +
    `   (${elapsedMs.toFixed(0)} ms for ${(instructions / 1e6).toFixed(0)}M)`
  );
  return perSecond;
}

const instructions = Math.round(TARGET_MILLIONS * 1e6);

const armRate = benchmark('ARM (ARMv5TE)', () => {
  const bus = new FlatBus();
  bus.loadWords(BASE, buildArmLoop());
  const cpu = new ARMCore(bus, { v5: true });
  cpu.reset(BASE + 12, MODE_SYS);
  cpu.regs[1] = DATA;
  cpu.regs[2] = 1;
  return { cpu };
}, instructions);

const thumbRate = benchmark('Thumb', () => {
  const bus = new FlatBus();
  bus.loadHalfwords(BASE, buildThumbLoop());
  const cpu = new ARMCore(bus, { v5: true });
  cpu.reset(BASE + 4, MODE_SYS);
  cpu.thumb = true;
  return { cpu };
}, instructions);

// Games run a mix; Thumb dominates on the ARM9 because it halves code size.
const blended = (armRate * 0.4 + thumbRate * 0.6);

console.log();
console.log(`blended estimate   ${(blended / 1e6).toFixed(1).padStart(6)} M inst/s`);
console.log();

// The DS issues roughly one instruction per 1.5 cycles on average across both
// cores, so ~67M ARM9 cycles + ~33M ARM7 cycles works out near this figure.
const REQUIRED = 60e6;
const ratio = blended / REQUIRED;
console.log(`full speed needs   ${(REQUIRED / 1e6).toFixed(0)} M inst/s (both CPUs combined)`);
console.log(`headroom           ${ratio.toFixed(2)}x on this machine, CPU only`);
console.log();
console.log('Graphics, audio, DMA and bus arithmetic all come out of the same');
console.log('budget, so treat this as a ceiling rather than a prediction.');
