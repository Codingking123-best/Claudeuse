import test from 'node:test';
import assert from 'node:assert/strict';

import { CPU, FLAG_C, FLAG_Z, FLAG_V, FLAG_N, FLAG_M, FLAG_X, FLAG_D, FLAG_I } from '../src/cpu.js';

/** A flat 16MB address space, so the CPU can be exercised on its own. */
class FlatBus {
  constructor() { this.data = new Uint8Array(0x1000000); }
  read(address) { return this.data[address & 0xffffff]; }
  write(address, value) { this.data[address & 0xffffff] = value & 0xff; }
  load(address, bytes) { this.data.set(bytes, address); return this; }
}

const ORIGIN = 0x8000;

/**
 * Assemble a program at $008000 and start the CPU there. By default the CPU
 * is put in native mode with 16-bit registers, since that is how games run.
 */
function makeCPU(bytes, { native = true, memory8 = false, index8 = false } = {}) {
  const bus = new FlatBus();
  bus.load(ORIGIN, Uint8Array.from(bytes));
  bus.data[0xfffc] = ORIGIN & 0xff;
  bus.data[0xfffd] = (ORIGIN >> 8) & 0xff;

  const cpu = new CPU(bus);
  if (native) {
    cpu.emulation = false;
    cpu.p &= ~(FLAG_M | FLAG_X);
    if (memory8) cpu.p |= FLAG_M;
    if (index8) cpu.p |= FLAG_X;
    cpu.sp = 0x1fff;
    cpu.applyWidths();
  }
  return { cpu, bus };
}

const run = (cpu, count) => { for (let i = 0; i < count; i++) cpu.step(); };

// ------------------------------------------------------------------- basics

test('reset reads the vector and starts in emulation mode', () => {
  const bus = new FlatBus();
  bus.data[0xfffc] = 0x34;
  bus.data[0xfffd] = 0x12;
  const cpu = new CPU(bus);
  cpu.reset();

  assert.equal(cpu.pc, 0x1234);
  assert.equal(cpu.emulation, true);
  assert.equal(cpu.memory8, true, 'emulation mode forces 8-bit registers');
  assert.equal(cpu.index8, true);
});

test('XCE swaps the carry and emulation flags', () => {
  const { cpu } = makeCPU([0x18, 0xfb], { native: false });   // CLC, XCE
  cpu.emulation = true;

  run(cpu, 2);
  assert.equal(cpu.emulation, false, 'clearing carry enters native mode');
  assert.equal(cpu.p & FLAG_C, FLAG_C, 'and the old emulation bit lands in carry');
});

test('REP and SEP change the register widths', () => {
  const { cpu } = makeCPU([0xc2, 0x30, 0xe2, 0x20], { native: false });
  cpu.emulation = false;
  cpu.p |= FLAG_M | FLAG_X;

  cpu.step();                       // REP #$30
  assert.equal(cpu.memory8, false);
  assert.equal(cpu.index8, false);

  cpu.step();                       // SEP #$20
  assert.equal(cpu.memory8, true);
  assert.equal(cpu.index8, false);
});

test('narrowing the index registers clears their high bytes', () => {
  const { cpu } = makeCPU([0xe2, 0x10]);   // SEP #$10
  cpu.x = 0x1234;
  cpu.y = 0x5678;

  cpu.step();
  assert.equal(cpu.x, 0x34);
  assert.equal(cpu.y, 0x78);
});

// ------------------------------------------------------------ loads/stores

test('LDA and STA move eight or sixteen bits depending on M', () => {
  {
    const { cpu, bus } = makeCPU([0xa9, 0x34, 0x12, 0x8f, 0x00, 0x20, 0x7e]);
    cpu.step();                     // LDA #$1234
    assert.equal(cpu.a, 0x1234);
    cpu.step();                     // STA $7E2000
    assert.equal(bus.read(0x7e2000), 0x34);
    assert.equal(bus.read(0x7e2001), 0x12);
  }
  {
    const { cpu, bus } = makeCPU([0xa9, 0x56, 0x8f, 0x00, 0x20, 0x7e], { memory8: true });
    cpu.a = 0xff00;
    cpu.step();                     // LDA #$56
    assert.equal(cpu.a, 0xff56, 'the high byte of A is preserved in 8-bit mode');
    cpu.step();
    assert.equal(bus.read(0x7e2000), 0x56);
    assert.equal(bus.read(0x7e2001), 0x00, 'only one byte was written');
  }
});

test('direct page addressing follows the D register', () => {
  const { cpu, bus } = makeCPU([0xa5, 0x10]);   // LDA $10
  cpu.dp = 0x0200;
  bus.write(0x0210, 0xcd);
  bus.write(0x0211, 0xab);

  cpu.step();
  assert.equal(cpu.a, 0xabcd);
});

test('the long and long,X modes reach any bank', () => {
  {
    const { cpu, bus } = makeCPU([0xaf, 0x00, 0x30, 0x7f], { memory8: true });
    bus.write(0x7f3000, 0x99);
    cpu.step();
    assert.equal(cpu.a & 0xff, 0x99);
  }
  {
    const { cpu, bus } = makeCPU([0xbf, 0x00, 0x30, 0x7f], { memory8: true });
    cpu.x = 0x10;
    bus.write(0x7f3010, 0x77);
    cpu.step();
    assert.equal(cpu.a & 0xff, 0x77);
  }
});

test('indirect long addressing reads a 24-bit pointer from the direct page', () => {
  const { cpu, bus } = makeCPU([0xa7, 0x20], { memory8: true });   // LDA [$20]
  bus.write(0x0020, 0x00);
  bus.write(0x0021, 0x40);
  bus.write(0x0022, 0x7e);
  bus.write(0x7e4000, 0x42);

  cpu.step();
  assert.equal(cpu.a & 0xff, 0x42);
});

test('stack relative addressing indexes off the stack pointer', () => {
  const { cpu, bus } = makeCPU([0xa3, 0x03], { memory8: true });   // LDA $03,S
  cpu.sp = 0x1f00;
  bus.write(0x1f03, 0x5a);

  cpu.step();
  assert.equal(cpu.a & 0xff, 0x5a);
});

test('absolute indexed reads use the data bank', () => {
  const { cpu, bus } = makeCPU([0xbd, 0x00, 0x20], { memory8: true });   // LDA $2000,X
  cpu.dbr = 0x7e;
  cpu.x = 0x05;
  bus.write(0x7e2005, 0x63);

  cpu.step();
  assert.equal(cpu.a & 0xff, 0x63);
});

// --------------------------------------------------------------- arithmetic

test('ADC sets carry and overflow at both widths', () => {
  const cases = [
    // memory8, a, operand, result, carry, overflow
    [true, 0x7f, 0x01, 0x80, false, true],
    [true, 0xff, 0x01, 0x00, true, false],
    [false, 0x7fff, 0x0001, 0x8000, false, true],
    [false, 0xffff, 0x0001, 0x0000, true, false],
    [false, 0x1000, 0x2000, 0x3000, false, false],
  ];

  for (const [memory8, a, operand, result, carry, overflow] of cases) {
    const bytes = memory8 ? [0x69, operand] : [0x69, operand & 0xff, operand >> 8];
    const { cpu } = makeCPU(bytes, { memory8 });
    cpu.a = a;
    cpu.p &= ~FLAG_C;
    cpu.step();

    const got = memory8 ? (cpu.a & 0xff) : cpu.a;
    assert.equal(got, result, `${a}+${operand}`);
    assert.equal(Boolean(cpu.p & FLAG_C), carry, `carry for ${a}+${operand}`);
    assert.equal(Boolean(cpu.p & FLAG_V), overflow, `overflow for ${a}+${operand}`);
  }
});

test('SBC borrows through carry', () => {
  const { cpu } = makeCPU([0xe9, 0x01, 0x00]);
  cpu.a = 0x0005;
  cpu.p |= FLAG_C;
  cpu.step();
  assert.equal(cpu.a, 0x0004);
  assert.equal(Boolean(cpu.p & FLAG_C), true);

  const second = makeCPU([0xe9, 0x01, 0x00]);
  second.cpu.a = 0x0000;
  second.cpu.p |= FLAG_C;
  second.cpu.step();
  assert.equal(second.cpu.a, 0xffff);
  assert.equal(Boolean(second.cpu.p & FLAG_C), false, 'a borrow clears carry');
});

test('decimal mode adjusts the result', () => {
  const { cpu } = makeCPU([0x69, 0x05], { memory8: true });
  cpu.a = 0x09;
  cpu.p |= FLAG_D;
  cpu.p &= ~FLAG_C;
  cpu.step();
  assert.equal(cpu.a & 0xff, 0x14, '9 + 5 is 14 in BCD');
});

test('compare sets carry when the register is greater or equal', () => {
  const cases = [
    [0x30, 0x20, { c: true, z: false }],
    [0x30, 0x30, { c: true, z: true }],
    [0x20, 0x30, { c: false, z: false }],
  ];
  for (const [a, operand, expected] of cases) {
    const { cpu } = makeCPU([0xc9, operand], { memory8: true });
    cpu.a = a;
    cpu.step();
    assert.equal(Boolean(cpu.p & FLAG_C), expected.c, `carry ${a} vs ${operand}`);
    assert.equal(Boolean(cpu.p & FLAG_Z), expected.z, `zero ${a} vs ${operand}`);
  }
});

test('the shifts move bits through carry at the active width', () => {
  {
    const { cpu } = makeCPU([0x0a]);           // ASL A
    cpu.a = 0x8001;
    cpu.step();
    assert.equal(cpu.a, 0x0002);
    assert.equal(Boolean(cpu.p & FLAG_C), true);
  }
  {
    const { cpu } = makeCPU([0x4a], { memory8: true });   // LSR A
    cpu.a = 0xff03;
    cpu.step();
    assert.equal(cpu.a, 0xff01, 'the high byte is untouched at 8 bits');
    assert.equal(Boolean(cpu.p & FLAG_C), true);
  }
  {
    const { cpu } = makeCPU([0x6a]);           // ROR A
    cpu.a = 0x0001;
    cpu.p |= FLAG_C;
    cpu.step();
    assert.equal(cpu.a, 0x8000);
    assert.equal(Boolean(cpu.p & FLAG_C), true);
  }
});

test('read-modify-write instructions update memory', () => {
  const { cpu, bus } = makeCPU([0xee, 0x00, 0x20]);   // INC $2000
  cpu.dbr = 0x00;
  bus.write(0x2000, 0xff);
  bus.write(0x2001, 0x00);

  cpu.step();
  assert.equal(bus.read(0x2000), 0x00);
  assert.equal(bus.read(0x2001), 0x01, 'the increment carried into the high byte');
});

test('TSB and TRB set and clear bits, reporting the AND in Z', () => {
  {
    const { cpu, bus } = makeCPU([0x0c, 0x00, 0x20], { memory8: true });
    cpu.a = 0x0f;
    bus.write(0x2000, 0xf0);
    cpu.step();
    assert.equal(bus.read(0x2000), 0xff);
    assert.equal(Boolean(cpu.p & FLAG_Z), true, 'no bits were already set');
  }
  {
    const { cpu, bus } = makeCPU([0x1c, 0x00, 0x20], { memory8: true });
    cpu.a = 0x0f;
    bus.write(0x2000, 0xff);
    cpu.step();
    assert.equal(bus.read(0x2000), 0xf0);
    assert.equal(Boolean(cpu.p & FLAG_Z), false);
  }
});

// -------------------------------------------------------------------- stack

test('pushes and pulls follow the register width', () => {
  {
    const { cpu } = makeCPU([0x48, 0xa9, 0x00, 0x00, 0x68]);   // PHA, LDA #0, PLA
    cpu.a = 0xbeef;
    run(cpu, 3);
    assert.equal(cpu.a, 0xbeef);
  }
  {
    const { cpu } = makeCPU([0x48, 0x68], { memory8: true });
    cpu.a = 0x12cd;
    const before = cpu.sp;
    cpu.step();
    assert.equal(cpu.sp, before - 1, 'only one byte was pushed');
    cpu.step();
    assert.equal(cpu.a, 0x12cd);
  }
});

test('PHP and PLP round-trip the status register', () => {
  const { cpu } = makeCPU([0x08, 0x28]);
  cpu.p |= FLAG_V | FLAG_C;
  cpu.step();
  cpu.p = 0;
  cpu.step();
  assert.equal(Boolean(cpu.p & FLAG_V), true);
  assert.equal(Boolean(cpu.p & FLAG_C), true);
});

test('the stack stays in page one in emulation mode', () => {
  const { cpu } = makeCPU([0x48, 0x48], { native: false });
  cpu.emulation = true;
  cpu.sp = 0x0100;
  cpu.a = 0x42;

  cpu.step();
  assert.equal(cpu.sp, 0x01ff, 'the pointer wrapped inside page one');
});

test('PEA, PEI and PER push computed addresses', () => {
  {
    const { cpu } = makeCPU([0xf4, 0x34, 0x12]);
    cpu.step();
    assert.equal(cpu.pull16(), 0x1234);
  }
  {
    const { cpu, bus } = makeCPU([0xd4, 0x10]);
    bus.write(0x0010, 0x78);
    bus.write(0x0011, 0x56);
    cpu.step();
    assert.equal(cpu.pull16(), 0x5678);
  }
});

// ------------------------------------------------------ branches and jumps

test('branches are taken on the right conditions', () => {
  {
    const { cpu } = makeCPU([0xf0, 0x10]);     // BEQ +16
    cpu.p |= FLAG_Z;
    cpu.step();
    assert.equal(cpu.pc, ORIGIN + 2 + 0x10);
  }
  {
    const { cpu } = makeCPU([0xf0, 0x10]);
    cpu.p &= ~FLAG_Z;
    cpu.step();
    assert.equal(cpu.pc, ORIGIN + 2);
  }
  {
    const { cpu } = makeCPU([0x80, 0xfe]);     // BRA -2, an infinite loop
    cpu.step();
    assert.equal(cpu.pc, ORIGIN);
  }
});

test('BRL takes a sixteen-bit displacement', () => {
  const { cpu } = makeCPU([0x82, 0x00, 0x01]);
  cpu.step();
  assert.equal(cpu.pc, ORIGIN + 3 + 0x100);
});

test('JSR and RTS return to the following instruction', () => {
  const { cpu, bus } = makeCPU([0x20, 0x00, 0x90]);   // JSR $9000
  bus.load(0x9000, Uint8Array.from([0x60]));          // RTS

  cpu.step();
  assert.equal(cpu.pc, 0x9000);
  cpu.step();
  assert.equal(cpu.pc, ORIGIN + 3);
});

test('JSL and RTL cross banks', () => {
  const { cpu, bus } = makeCPU([0x22, 0x00, 0x00, 0x7e]);   // JSL $7E0000
  bus.load(0x7e0000, Uint8Array.from([0x6b]));              // RTL

  cpu.step();
  assert.equal(cpu.pc, 0x0000);
  assert.equal(cpu.pbr, 0x7e);
  cpu.step();
  assert.equal(cpu.pc, ORIGIN + 4);
  assert.equal(cpu.pbr, 0x00);
});

test('JMP (a,X) reads its pointer from the program bank', () => {
  const { cpu, bus } = makeCPU([0x7c, 0x00, 0x90]);
  cpu.x = 4;
  bus.write(0x9004, 0x00);
  bus.write(0x9005, 0xa0);

  cpu.step();
  assert.equal(cpu.pc, 0xa000);
});

// --------------------------------------------------------------- transfers

test('transfers respect the destination width', () => {
  {
    const { cpu } = makeCPU([0xaa]);           // TAX, 16-bit index
    cpu.a = 0x1234;
    cpu.step();
    assert.equal(cpu.x, 0x1234);
  }
  {
    const { cpu } = makeCPU([0xaa], { index8: true });
    cpu.a = 0x1234;
    cpu.step();
    assert.equal(cpu.x, 0x34);
  }
  {
    const { cpu } = makeCPU([0xeb]);           // XBA
    cpu.a = 0x1234;
    cpu.step();
    assert.equal(cpu.a, 0x3412);
  }
});

test('TCS keeps the stack in page one only in emulation mode', () => {
  {
    const { cpu } = makeCPU([0x1b]);
    cpu.a = 0x1fff;
    cpu.step();
    assert.equal(cpu.sp, 0x1fff);
  }
  {
    const { cpu } = makeCPU([0x1b], { native: false });
    cpu.emulation = true;
    cpu.a = 0x1f80;
    cpu.step();
    assert.equal(cpu.sp, 0x0180);
  }
});

// -------------------------------------------------------------- block move

test('MVN copies a block forwards', () => {
  const { cpu, bus } = makeCPU([0x54, 0x7e, 0x00]);   // MVN $00 -> $7E
  for (let i = 0; i < 4; i++) bus.write(0x1000 + i, 0x10 + i);

  cpu.a = 3;            // count is C+1
  cpu.x = 0x1000;
  cpu.y = 0x2000;
  cpu.step();

  for (let i = 0; i < 4; i++) {
    assert.equal(bus.read(0x7e2000 + i), 0x10 + i, `byte ${i}`);
  }
  assert.equal(cpu.a, 0xffff, 'the counter ends at $FFFF');
  assert.equal(cpu.dbr, 0x7e, 'the data bank is left at the destination');
});

// -------------------------------------------------------------- interrupts

test('an NMI vectors through the native table and saves the bank', () => {
  const { cpu, bus } = makeCPU([0xea, 0xea]);
  bus.data[0xffea] = 0x00;
  bus.data[0xffeb] = 0xa0;

  cpu.pbr = 0x12;
  cpu.step();
  cpu.triggerNMI();
  cpu.step();

  assert.equal(cpu.pc, 0xa000);
  assert.equal(cpu.pbr, 0x00);
  assert.equal(Boolean(cpu.p & FLAG_I), true);
  assert.equal(cpu.pull8(), cpu.p & 0xff | 0, 'the status register was pushed');
});

test('an IRQ is blocked while I is set', () => {
  const { cpu, bus } = makeCPU([0xea, 0xea, 0xea]);
  bus.data[0xffee] = 0x00;
  bus.data[0xffef] = 0xb0;

  cpu.p |= FLAG_I;
  cpu.setIRQ(1, true);
  cpu.step();
  assert.notEqual(cpu.pc, 0xb000);

  cpu.p &= ~FLAG_I;
  cpu.step();
  assert.equal(cpu.pc, 0xb000);
});

test('RTI restores the status register, PC and bank', () => {
  const { cpu, bus } = makeCPU([0x40]);
  cpu.push8(0x12);              // program bank
  cpu.push16(0x3456);           // return address
  cpu.push8(FLAG_C);            // status

  cpu.step();
  assert.equal(cpu.pc, 0x3456);
  assert.equal(cpu.pbr, 0x12);
  assert.equal(Boolean(cpu.p & FLAG_C), true);
});

test('WAI parks the CPU until an interrupt arrives', () => {
  const { cpu } = makeCPU([0xcb, 0xea]);
  cpu.step();
  assert.equal(cpu.waiting, true);

  const before = cpu.pc;
  cpu.step();
  assert.equal(cpu.pc, before, 'no progress while waiting');

  cpu.setIRQ(1, true);
  assert.equal(cpu.waiting, false, 'an interrupt wakes it');
});

// ------------------------------------------------------------------ program

test('runs a sixteen-bit sum loop to completion', () => {
  // Add 1..10 into $7E0000 using a 16-bit accumulator.
  const program = [
    0xa9, 0x00, 0x00,        // LDA #$0000
    0xa2, 0x01, 0x00,        // LDX #$0001
    // loop:
    0x18,                    // CLC
    0x65, 0x10,              // ADC $10   (X is mirrored there each pass)
    0xe8,                    // INX
    0xe0, 0x0b, 0x00,        // CPX #$000B
    0xd0, 0xf7,              // BNE loop
    0x8f, 0x00, 0x00, 0x7e,  // STA $7E0000
    0x80, 0xfe,              // BRA .
  ];
  const { cpu, bus } = makeCPU(program);

  // Feed the loop by keeping $10 equal to X before each add.
  let sum = 0;
  cpu.step();                                  // LDA
  cpu.step();                                  // LDX
  for (let i = 1; i <= 10; i++) {
    bus.write(0x0010, i & 0xff);
    bus.write(0x0011, (i >> 8) & 0xff);
    sum += i;
    cpu.step();                                // CLC
    cpu.step();                                // ADC
    cpu.step();                                // INX
    cpu.step();                                // CPX
    cpu.step();                                // BNE
  }

  assert.equal(cpu.a, sum);
  cpu.step();                                  // STA
  assert.equal(bus.read(0x7e0000) | (bus.read(0x7e0001) << 8), 55);
});

test('state survives a save and restore', () => {
  const { cpu } = makeCPU([0xa9, 0x11, 0x11, 0xa9, 0x22, 0x22]);
  cpu.step();
  const state = cpu.saveState();
  cpu.step();
  assert.equal(cpu.a, 0x2222);

  cpu.loadState(state);
  assert.equal(cpu.a, 0x1111);
  cpu.step();
  assert.equal(cpu.a, 0x2222);
});
