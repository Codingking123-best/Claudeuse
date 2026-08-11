import test from 'node:test';
import assert from 'node:assert/strict';

import { ARMCore, MODE_SYS, MODE_USR, MODE_IRQ, MODE_SVC, MODE_FIQ } from '../src/arm.js';
import {
  R, COND, FlatBus, dpImm, dpReg, mov, movReg, ldr, str, halfword, ldm, stm,
  branch, bx, blx, mul, mla, mullong, clz, saturating, halfMultiply, swp,
  mrs, msrReg, msrImm, swi, thumb,
} from './arm-helpers.mjs';

const BASE = 0x1000;

function makeCPU(words, { v5 = true, mode = MODE_SYS } = {}) {
  const bus = new FlatBus();
  bus.loadWords(BASE, words);
  const cpu = new ARMCore(bus, { v5 });
  cpu.reset(BASE, mode);
  return { cpu, bus };
}

function makeThumbCPU(halfwords, { v5 = true } = {}) {
  const bus = new FlatBus();
  bus.loadHalfwords(BASE, halfwords);
  const cpu = new ARMCore(bus, { v5 });
  cpu.reset(BASE, MODE_SYS);
  cpu.thumb = true;
  return { cpu, bus };
}

function run(cpu, count) {
  for (let i = 0; i < count; i++) cpu.step();
}

// ------------------------------------------------------------ data processing

test('MOV sets N and Z when requested', () => {
  const { cpu } = makeCPU([
    mov(R.r0, 0),
    dpImm('mov', R.r0, 0, 0, { s: true }),
    dpImm('mov', R.r1, 0, 0x80000000 >>> 0, { s: true }),
  ]);

  cpu.step();
  assert.equal(cpu.regs[0], 0);
  assert.equal(cpu.z, false, 'MOV without S must not touch the flags');

  cpu.step();
  assert.equal(cpu.z, true);
  assert.equal(cpu.n, false);

  cpu.step();
  assert.equal(cpu.regs[1] >>> 0, 0x80000000);
  assert.equal(cpu.n, true);
  assert.equal(cpu.z, false);
});

test('ADD and SUB set carry and overflow like the hardware', () => {
  const cases = [
    // a, b, add: [result, c, v]
    [0x7fffffff, 1, [0x80000000, false, true]],   // signed overflow
    [0xffffffff, 1, [0x00000000, true, false]],   // unsigned carry out
    [0x80000000, 0x80000000, [0, true, true]],
    [1, 1, [2, false, false]],
  ];

  for (const [a, b, [result, c, v]] of cases) {
    const { cpu } = makeCPU([dpReg('add', R.r2, R.r0, R.r1, { s: true })]);
    cpu.regs[0] = a | 0;
    cpu.regs[1] = b | 0;
    cpu.step();
    assert.equal(cpu.regs[2] >>> 0, result >>> 0, `${a}+${b}`);
    assert.equal(cpu.c, c, `carry for ${a}+${b}`);
    assert.equal(cpu.v, v, `overflow for ${a}+${b}`);
  }

  // SUB sets carry when there is no borrow.
  const subCases = [
    [5, 3, [2, true, false]],
    [3, 5, [0xfffffffe, false, false]],
    [0x80000000, 1, [0x7fffffff, true, true]],
    [5, 5, [0, true, false]],
  ];

  for (const [a, b, [result, c, v]] of subCases) {
    const { cpu } = makeCPU([dpReg('sub', R.r2, R.r0, R.r1, { s: true })]);
    cpu.regs[0] = a | 0;
    cpu.regs[1] = b | 0;
    cpu.step();
    assert.equal(cpu.regs[2] >>> 0, result >>> 0, `${a}-${b}`);
    assert.equal(cpu.c, c, `carry for ${a}-${b}`);
    assert.equal(cpu.v, v, `overflow for ${a}-${b}`);
  }
});

test('ADC and SBC thread the carry flag through', () => {
  {
    const { cpu } = makeCPU([dpReg('adc', R.r2, R.r0, R.r1, { s: true })]);
    cpu.regs[0] = 1; cpu.regs[1] = 1; cpu.c = true;
    cpu.step();
    assert.equal(cpu.regs[2], 3);
  }
  {
    // SBC subtracts an extra one when carry is clear.
    const { cpu } = makeCPU([dpReg('sbc', R.r2, R.r0, R.r1, { s: true })]);
    cpu.regs[0] = 10; cpu.regs[1] = 3; cpu.c = false;
    cpu.step();
    assert.equal(cpu.regs[2], 6);
  }
  {
    const { cpu } = makeCPU([dpReg('sbc', R.r2, R.r0, R.r1, { s: true })]);
    cpu.regs[0] = 10; cpu.regs[1] = 3; cpu.c = true;
    cpu.step();
    assert.equal(cpu.regs[2], 7);
  }
});

test('the shifter handles the encodings where zero means thirty-two', () => {
  // LSR #0 encodes LSR #32: the result is zero and carry takes bit 31.
  {
    const { cpu } = makeCPU([dpReg('mov', R.r1, 0, R.r0, { s: true, shift: 'lsr', amount: 0 })]);
    cpu.regs[0] = 0x80000000 | 0;
    cpu.step();
    assert.equal(cpu.regs[1], 0);
    assert.equal(cpu.c, true);
  }
  // ASR #0 encodes ASR #32: every bit becomes the sign bit.
  {
    const { cpu } = makeCPU([dpReg('mov', R.r1, 0, R.r0, { s: true, shift: 'asr', amount: 0 })]);
    cpu.regs[0] = 0x80000000 | 0;
    cpu.step();
    assert.equal(cpu.regs[1] >>> 0, 0xffffffff);
    assert.equal(cpu.c, true);
  }
  // ROR #0 encodes RRX: a 33-bit rotate through the carry flag.
  {
    const { cpu } = makeCPU([dpReg('mov', R.r1, 0, R.r0, { s: true, shift: 'ror', amount: 0 })]);
    cpu.regs[0] = 0x00000003;
    cpu.c = true;
    cpu.step();
    assert.equal(cpu.regs[1] >>> 0, 0x80000001);
    assert.equal(cpu.c, true, 'the old bit 0 becomes the new carry');
  }
  // LSL #0 leaves both the value and the carry alone.
  {
    const { cpu } = makeCPU([dpReg('mov', R.r1, 0, R.r0, { s: true, shift: 'lsl', amount: 0 })]);
    cpu.regs[0] = 0x12345678;
    cpu.c = true;
    cpu.step();
    assert.equal(cpu.regs[1] >>> 0, 0x12345678);
    assert.equal(cpu.c, true);
  }
});

test('register-specified shifts of 32 and beyond behave correctly', () => {
  const cases = [
    ['lsl', 32, 0x00000001, 0, true],
    ['lsl', 33, 0x00000001, 0, false],
    ['lsr', 32, 0x80000000, 0, true],
    ['lsr', 33, 0x80000000, 0, false],
    ['asr', 40, 0x80000000, 0xffffffff, true],
    ['ror', 32, 0x80000001, 0x80000001, true],
  ];

  for (const [shift, amount, input, expected, carry] of cases) {
    const { cpu } = makeCPU([
      dpReg('mov', R.r2, 0, R.r0, { s: true, shift, shiftReg: R.r1 }),
    ]);
    cpu.regs[0] = input | 0;
    cpu.regs[1] = amount;
    cpu.step();
    assert.equal(cpu.regs[2] >>> 0, expected >>> 0, `${shift} #${amount}`);
    assert.equal(cpu.c, carry, `carry after ${shift} #${amount}`);
  }

  // A register-specified shift of zero changes nothing at all.
  const { cpu } = makeCPU([
    dpReg('mov', R.r2, 0, R.r0, { s: true, shift: 'lsr', shiftReg: R.r1 }),
  ]);
  cpu.regs[0] = 0x12345678;
  cpu.regs[1] = 0;
  cpu.c = true;
  cpu.step();
  assert.equal(cpu.regs[2] >>> 0, 0x12345678);
  assert.equal(cpu.c, true);
});

test('reading r15 sees two instructions ahead, or three with a register shift', () => {
  {
    const { cpu } = makeCPU([movReg(R.r0, R.pc)]);
    cpu.step();
    assert.equal(cpu.regs[0] >>> 0, BASE + 8);
  }
  {
    const { cpu } = makeCPU([
      dpReg('mov', R.r0, 0, R.pc, { shift: 'lsl', shiftReg: R.r1 }),
    ]);
    cpu.regs[1] = 0;
    cpu.step();
    assert.equal(cpu.regs[0] >>> 0, BASE + 12);
  }
});

test('conditional execution honours every condition code', () => {
  const flagCases = [
    { flags: { z: true }, taken: ['eq', 'ls', 'ge', 'le'], skipped: ['ne', 'hi', 'lt', 'gt'] },
    { flags: { c: true }, taken: ['cs', 'hi', 'ge', 'gt'], skipped: ['cc', 'ls', 'lt', 'le'] },
    { flags: { n: true }, taken: ['mi', 'lt', 'le'], skipped: ['pl', 'ge', 'gt'] },
    { flags: { v: true }, taken: ['vs', 'lt', 'le'], skipped: ['vc', 'ge', 'gt'] },
  ];

  for (const { flags, taken, skipped } of flagCases) {
    for (const [names, shouldRun] of [[taken, true], [skipped, false]]) {
      for (const name of names) {
        const { cpu } = makeCPU([mov(R.r0, 1, { cond: COND[name] })]);
        Object.assign(cpu, { n: false, z: false, c: false, v: false }, flags);
        cpu.step();
        assert.equal(cpu.regs[0] === 1, shouldRun,
          `${name} with ${JSON.stringify(flags)} should ${shouldRun ? 'run' : 'skip'}`);
      }
    }
  }
});

// -------------------------------------------------------------------- memory

test('LDR and STR handle pre- and post-indexing with write-back', () => {
  const { cpu, bus } = makeCPU([
    str(R.r1, R.r0, 4, { pre: true, writeBack: true }),   // [r0+4] = r1, r0 += 4
    str(R.r2, R.r0, 4, { pre: false }),                   // [r0] = r2, r0 += 4
    ldr(R.r3, R.r0, -4, { pre: true }),                   // r3 = [r0-4]
  ]);
  cpu.regs[0] = 0x2000;
  cpu.regs[1] = 0x1111;
  cpu.regs[2] = 0x2222;

  cpu.step();
  assert.equal(bus.read32(0x2004), 0x1111);
  assert.equal(cpu.regs[0], 0x2004, 'pre-indexed write-back updates the base');

  cpu.step();
  assert.equal(bus.read32(0x2004), 0x2222, 'post-indexing stores at the old base');
  assert.equal(cpu.regs[0], 0x2008);

  cpu.step();
  assert.equal(cpu.regs[3], 0x2222);
});

test('an unaligned LDR rotates rather than faulting', () => {
  const { cpu, bus } = makeCPU([ldr(R.r1, R.r0, 0)]);
  bus.write32(0x2000, 0x11223344);
  cpu.regs[0] = 0x2001;
  cpu.step();
  // The word is read aligned and rotated right by the byte offset times eight.
  assert.equal(cpu.regs[1] >>> 0, 0x44112233);
});

test('LDRB, LDRH, LDRSB and LDRSH load the right widths and signs', () => {
  const { cpu, bus } = makeCPU([
    ldr(R.r1, R.r0, 0, { byte: true }),
    halfword(true, 'h', R.r2, R.r0, 0),
    halfword(true, 'sb', R.r3, R.r0, 0),
    halfword(true, 'sh', R.r4, R.r0, 0),
  ]);
  bus.write32(0x2000, 0xfff0f080 | 0);
  cpu.regs[0] = 0x2000;

  run(cpu, 4);
  assert.equal(cpu.regs[1], 0x80, 'LDRB zero-extends');
  assert.equal(cpu.regs[2], 0xf080, 'LDRH zero-extends');
  assert.equal(cpu.regs[3], -128, 'LDRSB sign-extends');
  assert.equal(cpu.regs[4], (0xf080 << 16) >> 16, 'LDRSH sign-extends');
});

test('STM and LDM cover all four addressing modes', () => {
  const modes = [
    // mode, expected addresses of the two stored words, expected final base
    ['ia', [0x2000, 0x2004], 0x2008],
    ['ib', [0x2004, 0x2008], 0x2008],
    ['da', [0x1ffc, 0x2000], 0x1ff8],
    ['db', [0x1ff8, 0x1ffc], 0x1ff8],
  ];

  for (const [mode, addresses, finalBase] of modes) {
    const { cpu, bus } = makeCPU([
      stm(mode, R.r0, [R.r1, R.r2], { writeBack: true }),
    ]);
    cpu.regs[0] = 0x2000;
    cpu.regs[1] = 0xaaaa;
    cpu.regs[2] = 0xbbbb;
    cpu.step();

    assert.equal(bus.read32(addresses[0]) >>> 0, 0xaaaa, `${mode}: low register`);
    assert.equal(bus.read32(addresses[1]) >>> 0, 0xbbbb, `${mode}: high register`);
    assert.equal(cpu.regs[0] >>> 0, finalBase, `${mode}: final base`);
  }
});

test('LDM always fills the lowest register from the lowest address', () => {
  const { cpu, bus } = makeCPU([ldm('ia', R.r0, [R.r1, R.r5, R.r9])]);
  bus.write32(0x2000, 0x11);
  bus.write32(0x2004, 0x55);
  bus.write32(0x2008, 0x99);
  cpu.regs[0] = 0x2000;
  cpu.step();

  assert.equal(cpu.regs[1], 0x11);
  assert.equal(cpu.regs[5], 0x55);
  assert.equal(cpu.regs[9], 0x99);
});

test('LDM with the base in the list does not write back', () => {
  const { cpu, bus } = makeCPU([ldm('ia', R.r0, [R.r0, R.r1], { writeBack: true })]);
  bus.write32(0x2000, 0xdead);
  bus.write32(0x2004, 0xbeef);
  cpu.regs[0] = 0x2000;
  cpu.step();

  assert.equal(cpu.regs[0] >>> 0, 0xdead, 'the loaded value wins over write-back');
  assert.equal(cpu.regs[1] >>> 0, 0xbeef);
});

test('LDM into r15 branches', () => {
  const { cpu, bus } = makeCPU([ldm('ia', R.r0, [R.pc])]);
  bus.write32(0x2000, 0x3000);
  cpu.regs[0] = 0x2000;
  cpu.step();
  assert.equal(cpu.pc, 0x3000);
});

test('SWP exchanges memory and a register atomically', () => {
  const { cpu, bus } = makeCPU([swp(R.r1, R.r2, R.r0)]);
  bus.write32(0x2000, 0x12345678);
  cpu.regs[0] = 0x2000;
  cpu.regs[2] = 0xabcdef01 | 0;
  cpu.step();

  assert.equal(cpu.regs[1] >>> 0, 0x12345678);
  assert.equal(bus.read32(0x2000) >>> 0, 0xabcdef01);
});

// ------------------------------------------------------------------ branches

test('B and BL compute their targets from the instruction address', () => {
  {
    const { cpu } = makeCPU([branch(0x20)]);
    cpu.step();
    assert.equal(cpu.pc, BASE + 0x20);
  }
  {
    const { cpu } = makeCPU([branch(-0x10)]);
    cpu.step();
    assert.equal(cpu.pc, BASE - 0x10);
  }
  {
    const { cpu } = makeCPU([branch(0x40, { link: true })]);
    cpu.step();
    assert.equal(cpu.pc, BASE + 0x40);
    assert.equal(cpu.regs[14] >>> 0, BASE + 4, 'LR points at the next instruction');
  }
});

test('BX switches to Thumb when the target address is odd', () => {
  const { cpu } = makeCPU([bx(R.r0)]);
  cpu.regs[0] = 0x2001;
  cpu.step();
  assert.equal(cpu.thumb, true);
  assert.equal(cpu.pc, 0x2000, 'the low bit selects the state, it is not part of the address');

  cpu.regs[1] = 0x3000;
  cpu.bus.write32(0x2000, bx(R.r1));
  cpu.thumb = false;   // pretend we returned to ARM to reuse the encoding
  cpu.step();
  assert.equal(cpu.thumb, false);
  assert.equal(cpu.pc, 0x3000);
});

test('BLX(2) saves a return address and switches state', () => {
  const { cpu } = makeCPU([blx(R.r0)]);
  cpu.regs[0] = 0x2001;
  cpu.step();
  assert.equal(cpu.thumb, true);
  assert.equal(cpu.pc, 0x2000);
  assert.equal(cpu.regs[14] >>> 0, BASE + 4);
});

// --------------------------------------------------------------- multiplies

test('MUL and MLA produce 32-bit results', () => {
  const { cpu } = makeCPU([
    mul(R.r3, R.r0, R.r1),
    mla(R.r4, R.r0, R.r1, R.r2),
  ]);
  cpu.regs[0] = 7;
  cpu.regs[1] = 13;
  cpu.regs[2] = 100;

  cpu.step();
  assert.equal(cpu.regs[3], 91);
  cpu.step();
  assert.equal(cpu.regs[4], 191);
});

test('the long multiplies differ between signed and unsigned', () => {
  // 0xFFFFFFFF is -1 signed and 4294967295 unsigned.
  {
    const { cpu } = makeCPU([mullong(false, false, R.r2, R.r3, R.r0, R.r1)]);
    cpu.regs[0] = 0xffffffff | 0;
    cpu.regs[1] = 2;
    cpu.step();
    assert.equal(cpu.regs[2] >>> 0, 0xfffffffe, 'unsigned low word');
    assert.equal(cpu.regs[3] >>> 0, 0x00000001, 'unsigned high word');
  }
  {
    const { cpu } = makeCPU([mullong(true, false, R.r2, R.r3, R.r0, R.r1)]);
    cpu.regs[0] = 0xffffffff | 0;
    cpu.regs[1] = 2;
    cpu.step();
    assert.equal(cpu.regs[2] >>> 0, 0xfffffffe, 'signed low word');
    assert.equal(cpu.regs[3] >>> 0, 0xffffffff, 'signed high word (-2)');
  }
  // UMLAL accumulates into the existing pair.
  {
    const { cpu } = makeCPU([mullong(false, true, R.r2, R.r3, R.r0, R.r1)]);
    cpu.regs[0] = 0x10000;
    cpu.regs[1] = 0x10000;
    cpu.regs[2] = 5;
    cpu.regs[3] = 0;
    cpu.step();
    assert.equal(cpu.regs[2] >>> 0, 5);
    assert.equal(cpu.regs[3] >>> 0, 1, '0x10000 * 0x10000 is 2^32');
  }
});

// ------------------------------------------------------------ ARMv5 additions

test('CLZ counts leading zeros', () => {
  const cases = [[0, 32], [1, 31], [0x80000000, 0], [0x00ff0000, 8]];
  for (const [input, expected] of cases) {
    const { cpu } = makeCPU([clz(R.r1, R.r0)]);
    cpu.regs[0] = input | 0;
    cpu.step();
    assert.equal(cpu.regs[1], expected, `CLZ 0x${input.toString(16)}`);
  }
});

test('QADD saturates and sets the sticky Q flag', () => {
  {
    const { cpu } = makeCPU([saturating('qadd', R.r2, R.r0, R.r1)]);
    cpu.regs[0] = 0x7fffffff;
    cpu.regs[1] = 1;
    cpu.step();
    assert.equal(cpu.regs[2], 0x7fffffff, 'clamped at the maximum');
    assert.equal(cpu.q, true);
  }
  {
    const { cpu } = makeCPU([saturating('qadd', R.r2, R.r0, R.r1)]);
    cpu.regs[0] = 100;
    cpu.regs[1] = 23;
    cpu.step();
    assert.equal(cpu.regs[2], 123);
    assert.equal(cpu.q, false, 'no saturation, no sticky flag');
  }
  // QDADD doubles the second operand, saturating that step separately.
  {
    const { cpu } = makeCPU([saturating('qdadd', R.r2, R.r0, R.r1)]);
    cpu.regs[0] = 0;
    cpu.regs[1] = 0x40000000;
    cpu.step();
    assert.equal(cpu.regs[2], 0x7fffffff);
    assert.equal(cpu.q, true);
  }
});

test('SMULxy multiplies selected halves', () => {
  // r0 = 0x00030002, r1 = 0x00050004
  const combinations = [
    [false, false, 2 * 4],    // bottom x bottom
    [true, false, 3 * 4],     // top x bottom
    [false, true, 2 * 5],     // bottom x top
    [true, true, 3 * 5],      // top x top
  ];

  for (const [x, y, expected] of combinations) {
    const { cpu } = makeCPU([halfMultiply('smul', R.r2, R.r0, R.r1, 0, { x, y })]);
    cpu.regs[0] = 0x00030002;
    cpu.regs[1] = 0x00050004;
    cpu.step();
    assert.equal(cpu.regs[2], expected, `SMUL x=${x} y=${y}`);
  }

  // The halves are signed.
  const { cpu } = makeCPU([halfMultiply('smul', R.r2, R.r0, R.r1, 0, { x: false, y: false })]);
  cpu.regs[0] = 0x0000ffff;   // -1
  cpu.regs[1] = 0x00000005;
  cpu.step();
  assert.equal(cpu.regs[2], -5);
});

test('the v5 instructions are not decoded on the ARM7 core', () => {
  const { cpu } = makeCPU([clz(R.r1, R.r0)], { v5: false });
  cpu.regs[0] = 1;
  cpu.step();
  // Falls through to the undefined-instruction vector rather than executing.
  assert.notEqual(cpu.regs[1], 31);
});

// ------------------------------------------------------- modes and exceptions

test('MRS and MSR read and write the status register', () => {
  const { cpu } = makeCPU([
    mrs(R.r0),
    msrImm(0xf0000000, { fields: 0x8 }),
    mrs(R.r1),
  ]);
  cpu.n = false; cpu.z = false; cpu.c = false; cpu.v = false;

  cpu.step();
  assert.equal(cpu.regs[0] & 0x1f, MODE_SYS);
  assert.equal(cpu.regs[0] & 0xf0000000, 0);

  cpu.step();
  assert.equal(cpu.n, true);
  assert.equal(cpu.z, true);
  assert.equal(cpu.c, true);
  assert.equal(cpu.v, true);

  cpu.step();
  assert.equal((cpu.regs[1] >>> 28) & 0xf, 0xf);
});

test('switching modes swaps the banked registers', () => {
  const { cpu } = makeCPU([
    msrImm(MODE_IRQ, { fields: 0x1 }),
    msrImm(MODE_SYS, { fields: 0x1 }),
  ]);
  cpu.regs[13] = 0x1000;   // SYS stack pointer
  cpu.regs[14] = 0x2000;

  cpu.step();
  assert.equal(cpu.mode, MODE_IRQ);
  assert.notEqual(cpu.regs[13], 0x1000, 'IRQ has its own r13');
  cpu.regs[13] = 0x9000;

  cpu.step();
  assert.equal(cpu.mode, MODE_SYS);
  assert.equal(cpu.regs[13], 0x1000, 'the SYS stack pointer came back');
  assert.equal(cpu.regs[14], 0x2000);
});

test('FIQ banks r8 through r12 as well', () => {
  const { cpu } = makeCPU([
    msrImm(MODE_FIQ, { fields: 0x1 }),
    msrImm(MODE_SYS, { fields: 0x1 }),
  ]);
  cpu.regs[8] = 0x88;
  cpu.regs[12] = 0xcc;

  cpu.step();
  assert.equal(cpu.regs[8], 0, 'FIQ r8 is a separate register');
  cpu.regs[8] = 0xff;

  cpu.step();
  assert.equal(cpu.regs[8], 0x88, 'the original r8 is restored');
  assert.equal(cpu.regs[12], 0xcc);
});

test('an IRQ saves the return address and the old status register', () => {
  const { cpu } = makeCPU([mov(R.r0, 1), mov(R.r0, 2)]);
  cpu.irqDisable = false;
  cpu.z = true;

  cpu.step();                        // the first MOV retires
  const taken = cpu.interrupt();

  assert.equal(taken, true);
  assert.equal(cpu.mode, MODE_IRQ);
  assert.equal(cpu.pc, 0x18, 'vectored through the IRQ entry');
  assert.equal(cpu.irqDisable, true, 'interrupts are masked on entry');
  assert.equal(cpu.regs[14] >>> 0, BASE + 4 + 4, 'LR is the next instruction plus one word');
  assert.equal((cpu.currentSpsr & 0x40000000) !== 0, true, 'the Z flag was preserved in SPSR');
});

test('SUBS pc, lr, #4 returns from an interrupt and restores the flags', () => {
  const bus = new FlatBus();
  bus.loadWords(BASE, [mov(R.r0, 1), mov(R.r1, 2)]);
  // A handler at the IRQ vector that returns immediately.
  bus.loadWords(0x18, [dpImm('sub', R.pc, R.lr, 4, { s: true })]);

  const cpu = new ARMCore(bus, { v5: true });
  cpu.reset(BASE, MODE_SYS);
  cpu.irqDisable = false;
  cpu.c = true;

  cpu.step();                        // first MOV
  cpu.interrupt();
  assert.equal(cpu.c, true);
  cpu.c = false;                     // the handler clobbers a flag

  cpu.step();                        // SUBS pc, lr, #4
  assert.equal(cpu.pc >>> 0, BASE + 4, 'resumed at the interrupted instruction');
  assert.equal(cpu.mode, MODE_SYS, 'the original mode came back');
  assert.equal(cpu.c, true, 'the CPSR was restored from the SPSR');
  assert.equal(cpu.irqDisable, false);
});

test('SWI vectors to supervisor mode, or to the HLE handler when present', () => {
  {
    const { cpu } = makeCPU([swi(0x0b)]);
    cpu.step();
    assert.equal(cpu.mode, MODE_SVC);
    assert.equal(cpu.pc, 0x08);
    assert.equal(cpu.regs[14] >>> 0, BASE + 4);
  }
  {
    const { cpu } = makeCPU([swi(0x0b), mov(R.r0, 42)]);
    const seen = [];
    cpu.swiHandler = (core, comment) => { seen.push(comment); return true; };
    cpu.step();
    assert.deepEqual(seen, [0x0b]);
    assert.equal(cpu.mode, MODE_SYS, 'a handled SWI does not change mode');
    assert.equal(cpu.pc >>> 0, BASE + 4, 'execution continues after the SWI');
  }
});

test('user mode cannot change the control bits with MSR', () => {
  const { cpu } = makeCPU([msrReg(R.r0, { fields: 0xf })], { mode: MODE_USR });
  cpu.regs[0] = MODE_SVC | 0x80000000;
  cpu.step();
  assert.equal(cpu.mode, MODE_USR, 'the mode bits were ignored');
  assert.equal(cpu.n, true, 'but the flags still changed');
});

// -------------------------------------------------------------------- Thumb

test('Thumb shift and ALU operations set flags', () => {
  const { cpu } = makeThumbCPU([
    thumb.movImm(R.r0, 0x0f),
    thumb.shift('lsl', R.r1, R.r0, 4),
    thumb.alu('mvn', R.r2, R.r0),
    thumb.alu('neg', R.r3, R.r0),
    thumb.alu('mul', R.r0, R.r0),
  ]);

  run(cpu, 5);
  assert.equal(cpu.regs[1], 0xf0);
  assert.equal(cpu.regs[2] >>> 0, 0xfffffff0);
  assert.equal(cpu.regs[3], -15);
  assert.equal(cpu.regs[0], 0x0f * 0x0f);
});

test('Thumb immediate compare sets flags without writing back', () => {
  const { cpu } = makeThumbCPU([
    thumb.movImm(R.r0, 5),
    thumb.cmpImm(R.r0, 5),
  ]);
  run(cpu, 2);
  assert.equal(cpu.regs[0], 5, 'CMP must not modify the register');
  assert.equal(cpu.z, true);
  assert.equal(cpu.c, true);
});

test('Thumb PUSH and POP move the stack pointer correctly', () => {
  const { cpu } = makeThumbCPU([
    thumb.push([R.r0, R.r1], true),
    thumb.movImm(R.r0, 0),
    thumb.movImm(R.r1, 0),
    thumb.pop([R.r0, R.r1], false),
  ]);
  cpu.regs[13] = 0x3000;
  cpu.regs[0] = 0xaa;
  cpu.regs[1] = 0xbb;
  cpu.regs[14] = 0xcc;

  cpu.step();
  assert.equal(cpu.regs[13], 0x3000 - 12, 'three registers pushed');

  run(cpu, 3);
  assert.equal(cpu.regs[0], 0xaa);
  assert.equal(cpu.regs[1], 0xbb);
  assert.equal(cpu.regs[13], 0x3000 - 4, 'LR is still on the stack');
});

test('POP with PC branches, and on ARMv5 selects the instruction set', () => {
  {
    const { cpu, bus } = makeThumbCPU([thumb.pop([], true)]);
    cpu.regs[13] = 0x3000;
    bus.write32(0x3000, 0x2000);      // an even address means ARM on v5
    cpu.step();
    assert.equal(cpu.pc, 0x2000);
    assert.equal(cpu.thumb, false);
  }
  {
    const { cpu, bus } = makeThumbCPU([thumb.pop([], true)], { v5: false });
    cpu.regs[13] = 0x3000;
    bus.write32(0x3000, 0x2000);
    cpu.step();
    assert.equal(cpu.thumb, true, 'ARMv4 stays in Thumb regardless');
  }
});

test('the Thumb BL pair branches and links', () => {
  const { cpu } = makeThumbCPU([
    thumb.bl(0x100),
  ]);
  cpu.step();                          // prefix
  assert.equal(cpu.pc >>> 0, BASE + 2, 'the prefix is its own instruction');
  cpu.step();                          // suffix
  assert.equal(cpu.pc >>> 0, BASE + 0x100);
  assert.equal(cpu.regs[14] >>> 0, (BASE + 4) | 1, 'LR keeps the Thumb bit');
  assert.equal(cpu.thumb, true);
});

test('the Thumb BLX pair switches to ARM', () => {
  const { cpu } = makeThumbCPU([
    thumb.blx_imm(0x100),
  ]);
  run(cpu, 2);
  assert.equal(cpu.pc >>> 0, BASE + 0x100);
  assert.equal(cpu.thumb, false, 'BLX leaves Thumb state');
  assert.equal(cpu.regs[14] >>> 0, (BASE + 4) | 1);
});

test('Thumb conditional branches respect the flags', () => {
  {
    const { cpu } = makeThumbCPU([
      thumb.movImm(R.r0, 0),
      thumb.cmpImm(R.r0, 0),
      thumb.bcond('eq', 0x20),
    ]);
    run(cpu, 3);
    assert.equal(cpu.pc >>> 0, BASE + 4 + 0x20);
  }
  {
    const { cpu } = makeThumbCPU([
      thumb.movImm(R.r0, 1),
      thumb.cmpImm(R.r0, 0),
      thumb.bcond('eq', 0x20),
      thumb.movImm(R.r1, 7),
    ]);
    run(cpu, 4);
    assert.equal(cpu.regs[1], 7, 'the branch was not taken');
  }
});

test('Thumb high-register operations reach r8 and above', () => {
  const { cpu } = makeThumbCPU([
    thumb.hiReg('mov', R.r8, R.r0),
    thumb.hiReg('add', R.r8, R.r0),
  ]);
  cpu.regs[0] = 100;
  cpu.step();
  assert.equal(cpu.regs[8], 100);
  cpu.step();
  assert.equal(cpu.regs[8], 200);
});

test('Thumb PC-relative loads align the program counter', () => {
  const { cpu, bus } = makeThumbCPU([
    thumb.movImm(R.r0, 0),
    thumb.ldrPC(R.r1, 2),
  ]);
  // The second instruction is at BASE+2; (PC+4) & ~3 is BASE+4, plus 2 words.
  bus.write32(BASE + 4 + 8, 0xcafe);
  run(cpu, 2);
  assert.equal(cpu.regs[1] >>> 0, 0xcafe);
});

test('Thumb block transfers write back the base register', () => {
  const { cpu, bus } = makeThumbCPU([
    thumb.stmia(R.r0, [R.r1, R.r2]),
    thumb.ldmia(R.r3, [R.r4, R.r5]),
  ]);
  cpu.regs[0] = 0x2000;
  cpu.regs[1] = 0x11;
  cpu.regs[2] = 0x22;
  cpu.regs[3] = 0x2000;

  cpu.step();
  assert.equal(bus.read32(0x2000), 0x11);
  assert.equal(bus.read32(0x2004), 0x22);
  assert.equal(cpu.regs[0] >>> 0, 0x2008);

  cpu.step();
  assert.equal(cpu.regs[4], 0x11);
  assert.equal(cpu.regs[5], 0x22);
  assert.equal(cpu.regs[3] >>> 0, 0x2008);
});

test('a round trip from ARM to Thumb and back preserves execution', () => {
  const bus = new FlatBus();
  // ARM: branch into Thumb code, which immediately branches back to ARM.
  // 0x2001 is not encodable as a rotated 8-bit immediate, so build it in two.
  bus.loadWords(BASE, [
    mov(R.r0, 0x2000),
    dpImm('orr', R.r0, R.r0, 1),
    bx(R.r0),
  ]);
  bus.loadHalfwords(0x2000, [
    thumb.movImm(R.r1, 0x42),
    thumb.movImm(R.r2, 0x30),   // r2 = 0x3000 after the shift below
    thumb.shift('lsl', R.r2, R.r2, 8),
    thumb.bx(R.r2),
  ]);
  bus.loadWords(0x3000, [mov(R.r3, 0x99)]);

  const cpu = new ARMCore(bus, { v5: true });
  cpu.reset(BASE, MODE_SYS);

  // Three ARM instructions, four Thumb, then the ARM instruction at 0x3000.
  run(cpu, 8);
  assert.equal(cpu.regs[1], 0x42);
  assert.equal(cpu.thumb, false, 'back in ARM state');
  assert.equal(cpu.regs[3], 0x99, 'the ARM code after the round trip ran');
});

// --------------------------------------------------------------- state save

test('CPU state survives a save and restore', () => {
  const { cpu } = makeCPU([
    mov(R.r0, 1), mov(R.r1, 2), mov(R.r2, 3), mov(R.r3, 4),
  ]);
  run(cpu, 2);

  const state = cpu.saveState();
  run(cpu, 2);
  const expected = { pc: cpu.pc, r2: cpu.regs[2], r3: cpu.regs[3] };

  cpu.loadState(state);
  assert.equal(cpu.regs[2], 0, 'restored to the earlier point');
  run(cpu, 2);

  assert.equal(cpu.pc, expected.pc);
  assert.equal(cpu.regs[2], expected.r2);
  assert.equal(cpu.regs[3], expected.r3);
});
