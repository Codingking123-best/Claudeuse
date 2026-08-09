import test from 'node:test';
import assert from 'node:assert/strict';

import { CPU, FLAG_C, FLAG_Z, FLAG_I, FLAG_V, FLAG_N, FLAG_B, FLAG_U, OP_NAMES, findOpcode } from '../src/cpu.js';
import { Assembler, FlatBus } from './helpers.mjs';

function makeCPU(code, origin = 0x0200) {
  const bus = new FlatBus();
  bus.load(origin, code);
  bus.setResetVector(origin);
  const cpu = new CPU(bus);
  cpu.reset();
  return { cpu, bus };
}

function asm(build, origin = 0x0200) {
  const a = new Assembler(origin);
  build(a);
  return a.assemble();
}

test('opcode table covers all 256 opcodes', () => {
  assert.equal(OP_NAMES.length, 256);
  for (let i = 0; i < 256; i++) {
    assert.ok(OP_NAMES[i], `opcode $${i.toString(16)} has no mnemonic`);
  }
});

test('documented opcodes assemble to their canonical bytes', () => {
  // Spot-check against the published 6502 matrix.
  assert.equal(findOpcode('LDA', 'IMM'), 0xa9);
  assert.equal(findOpcode('LDA', 'ABX'), 0xbd);
  assert.equal(findOpcode('STA', 'IZY'), 0x91);
  assert.equal(findOpcode('JMP', 'IND'), 0x6c);
  assert.equal(findOpcode('BEQ', 'REL'), 0xf0);
  assert.equal(findOpcode('ROR', 'ACC'), 0x6a);
  assert.equal(findOpcode('INC', 'ABX'), 0xfe);
});

test('reset loads PC from $FFFC and sets the interrupt disable flag', () => {
  const bus = new FlatBus();
  bus.setResetVector(0xc123);
  const cpu = new CPU(bus);
  cpu.reset();
  assert.equal(cpu.pc, 0xc123);
  assert.equal(cpu.sp, 0xfd);
  assert.ok(cpu.p & FLAG_I);
});

test('LDA sets zero and negative flags', () => {
  const { cpu } = makeCPU(asm((a) => {
    a.op('LDA', 'IMM', 0x00);
    a.op('LDA', 'IMM', 0x80);
    a.op('LDA', 'IMM', 0x01);
  }));

  cpu.step();
  assert.equal(cpu.a, 0x00);
  assert.ok(cpu.p & FLAG_Z);
  assert.ok(!(cpu.p & FLAG_N));

  cpu.step();
  assert.equal(cpu.a, 0x80);
  assert.ok(!(cpu.p & FLAG_Z));
  assert.ok(cpu.p & FLAG_N);

  cpu.step();
  assert.equal(cpu.a, 0x01);
  assert.ok(!(cpu.p & FLAG_Z));
  assert.ok(!(cpu.p & FLAG_N));
});

test('ADC sets carry and overflow correctly', () => {
  const cases = [
    // a, operand, carryIn, result, carryOut, overflow
    [0x50, 0x10, 0, 0x60, false, false],
    [0x50, 0x50, 0, 0xa0, false, true],   // +80 + +80 = -96
    [0xd0, 0x90, 0, 0x60, true, true],    // -48 + -112 = +96
    [0xd0, 0xf0, 0, 0xc0, true, false],
    [0xff, 0x01, 0, 0x00, true, false],
    [0x00, 0xff, 1, 0x00, true, false],
  ];

  for (const [a, operand, carryIn, result, carryOut, overflow] of cases) {
    const { cpu } = makeCPU(asm((x) => {
      x.op('ADC', 'IMM', operand);
    }));
    cpu.a = a;
    if (carryIn) cpu.p |= FLAG_C; else cpu.p &= ~FLAG_C;
    cpu.step();

    assert.equal(cpu.a, result, `ADC ${a}+${operand}+${carryIn}`);
    assert.equal(Boolean(cpu.p & FLAG_C), carryOut, `carry for ${a}+${operand}`);
    assert.equal(Boolean(cpu.p & FLAG_V), overflow, `overflow for ${a}+${operand}`);
  }
});

test('SBC borrows through the carry flag', () => {
  const cases = [
    [0x50, 0x10, 1, 0x40, true, false],
    [0x50, 0xb0, 1, 0xa0, false, true],   // +80 - -80 overflows
    [0x00, 0x01, 1, 0xff, false, false],
    [0x00, 0x00, 0, 0xff, false, false],  // carry clear borrows one
  ];

  for (const [a, operand, carryIn, result, carryOut, overflow] of cases) {
    const { cpu } = makeCPU(asm((x) => {
      x.op('SBC', 'IMM', operand);
    }));
    cpu.a = a;
    if (carryIn) cpu.p |= FLAG_C; else cpu.p &= ~FLAG_C;
    cpu.step();

    assert.equal(cpu.a, result, `SBC ${a}-${operand}`);
    assert.equal(Boolean(cpu.p & FLAG_C), carryOut);
    assert.equal(Boolean(cpu.p & FLAG_V), overflow);
  }
});

test('absolute,X costs an extra cycle only when it crosses a page', () => {
  const { cpu } = makeCPU(asm((a) => {
    a.op('LDA', 'ABX', 0x1000);   // + X=1  -> $1001, same page
    a.op('LDA', 'ABX', 0x10ff);   // + X=1  -> $1100, crosses
    a.op('STA', 'ABX', 0x10ff);   // stores always pay the fixed 5 cycles
  }));
  cpu.x = 1;

  assert.equal(cpu.step(), 4);
  assert.equal(cpu.step(), 5);
  assert.equal(cpu.step(), 5);
});

test('branches cost +1 when taken and +2 when they cross a page', () => {
  // Not taken.
  {
    const { cpu } = makeCPU(asm((a) => { a.op('BEQ', 'REL', 0x10); }));
    cpu.p &= ~FLAG_Z;
    assert.equal(cpu.step(), 2);
  }
  // Taken, same page.
  {
    const { cpu } = makeCPU(asm((a) => { a.op('BEQ', 'REL', 0x10); }));
    cpu.p |= FLAG_Z;
    assert.equal(cpu.step(), 3);
  }
  // Taken, crossing into the next page.
  {
    const { cpu } = makeCPU(asm((a) => { a.op('BEQ', 'REL', 0x70); }, 0x02f0), 0x02f0);
    cpu.pc = 0x02f0;
    cpu.p |= FLAG_Z;
    assert.equal(cpu.step(), 4);
    assert.equal(cpu.pc, 0x0362);
  }
});

test('JMP (indirect) reproduces the page-boundary hardware bug', () => {
  const { cpu, bus } = makeCPU(asm((a) => { a.op('JMP', 'IND', 0x30ff); }));
  bus.memory[0x30ff] = 0x34;
  bus.memory[0x3100] = 0xab;   // ignored by the bug
  bus.memory[0x3000] = 0x12;   // used as the high byte instead
  cpu.step();
  assert.equal(cpu.pc, 0x1234);
});

test('zero-page indexed addressing wraps inside page zero', () => {
  const { cpu, bus } = makeCPU(asm((a) => { a.op('LDA', 'ZPX', 0xff); }));
  cpu.x = 0x02;
  bus.memory[0x0001] = 0x5a;
  bus.memory[0x0101] = 0xff;   // would be read if the wrap were missing
  cpu.step();
  assert.equal(cpu.a, 0x5a);
});

test('(indirect,X) wraps and (indirect),Y crosses pages', () => {
  {
    const { cpu, bus } = makeCPU(asm((a) => { a.op('LDA', 'IZX', 0xfe); }));
    cpu.x = 0x01;
    bus.memory[0xff] = 0x00;
    bus.memory[0x00] = 0x40;   // pointer high byte wraps to $00
    bus.memory[0x4000] = 0x77;
    cpu.step();
    assert.equal(cpu.a, 0x77);
  }
  {
    const { cpu, bus } = makeCPU(asm((a) => { a.op('LDA', 'IZY', 0x20); }));
    cpu.y = 0x10;
    bus.memory[0x20] = 0xf8;
    bus.memory[0x21] = 0x40;   // base $40F8 + $10 = $4108, crosses
    bus.memory[0x4108] = 0x99;
    assert.equal(cpu.step(), 6);
    assert.equal(cpu.a, 0x99);
  }
});

test('JSR and RTS push and pop the correct return address', () => {
  const code = asm((a) => {
    a.op('JSR', 'ABS', 0x0210);
    a.op('LDA', 'IMM', 0x11);
    a.op('BRK');
  });
  const sub = asm((a) => {
    a.op('LDA', 'IMM', 0x22);
    a.op('RTS');
  }, 0x0210);

  const { cpu, bus } = makeCPU(code);
  bus.load(0x0210, sub);

  cpu.step();                          // JSR
  assert.equal(cpu.pc, 0x0210);
  assert.equal(cpu.sp, 0xfb);
  // JSR pushes the address of its last byte.
  assert.equal(bus.memory[0x01fd], 0x02);
  assert.equal(bus.memory[0x01fc], 0x02);

  cpu.step();                          // LDA #$22
  cpu.step();                          // RTS
  assert.equal(cpu.pc, 0x0203);
  assert.equal(cpu.sp, 0xfd);

  cpu.step();
  assert.equal(cpu.a, 0x11);
});

test('PHP sets the B flag on the stack but PLP ignores it', () => {
  const { cpu, bus } = makeCPU(asm((a) => {
    a.op('PHP');
    a.op('PLP');
  }));
  cpu.p = FLAG_U | FLAG_C;

  cpu.step();
  assert.equal(bus.memory[0x01fd], FLAG_U | FLAG_C | FLAG_B);

  cpu.step();
  assert.equal(cpu.p & FLAG_B, 0);
  assert.equal(cpu.p & FLAG_U, FLAG_U);
  assert.equal(cpu.p & FLAG_C, FLAG_C);
});

test('CMP sets carry when the register is greater or equal', () => {
  const cases = [
    [0x40, 0x30, { c: true, z: false, n: false }],
    [0x40, 0x40, { c: true, z: true, n: false }],
    [0x40, 0x50, { c: false, z: false, n: true }],
    [0x00, 0x01, { c: false, z: false, n: true }],
  ];
  for (const [a, operand, expected] of cases) {
    const { cpu } = makeCPU(asm((x) => { x.op('CMP', 'IMM', operand); }));
    cpu.a = a;
    cpu.step();
    assert.equal(Boolean(cpu.p & FLAG_C), expected.c, `carry ${a} vs ${operand}`);
    assert.equal(Boolean(cpu.p & FLAG_Z), expected.z, `zero ${a} vs ${operand}`);
    assert.equal(Boolean(cpu.p & FLAG_N), expected.n, `negative ${a} vs ${operand}`);
  }
});

test('shifts and rotates move bits through the carry flag', () => {
  const { cpu } = makeCPU(asm((a) => {
    a.op('ASL', 'ACC');
    a.op('LSR', 'ACC');
    a.op('ROL', 'ACC');
    a.op('ROR', 'ACC');
  }));

  cpu.a = 0x81;
  cpu.step();
  assert.equal(cpu.a, 0x02);
  assert.ok(cpu.p & FLAG_C);

  cpu.a = 0x03;
  cpu.step();
  assert.equal(cpu.a, 0x01);
  assert.ok(cpu.p & FLAG_C);

  cpu.a = 0x80;                       // carry is set from the LSR above
  cpu.step();
  assert.equal(cpu.a, 0x01);
  assert.ok(cpu.p & FLAG_C);

  cpu.a = 0x01;
  cpu.step();
  assert.equal(cpu.a, 0x80);
  assert.ok(cpu.p & FLAG_C);
});

test('BIT copies bits 6 and 7 of the operand into V and N', () => {
  const { cpu, bus } = makeCPU(asm((a) => { a.op('BIT', 'ZP0', 0x10); }));
  bus.memory[0x10] = 0xc0;
  cpu.a = 0x01;
  cpu.step();
  assert.ok(cpu.p & FLAG_N);
  assert.ok(cpu.p & FLAG_V);
  assert.ok(cpu.p & FLAG_Z);   // A & operand == 0
});

test('undocumented read-modify-write opcodes combine both halves', () => {
  // LAX loads A and X at once.
  {
    const { cpu, bus } = makeCPU(asm((a) => { a.op('LAX', 'ZP0', 0x40); }));
    bus.memory[0x40] = 0x5c;
    cpu.step();
    assert.equal(cpu.a, 0x5c);
    assert.equal(cpu.x, 0x5c);
  }
  // SAX stores A AND X.
  {
    const { cpu, bus } = makeCPU(asm((a) => { a.op('SAX', 'ZP0', 0x41); }));
    cpu.a = 0xf0; cpu.x = 0x3c;
    cpu.step();
    assert.equal(bus.memory[0x41], 0x30);
  }
  // SLO shifts memory left then ORs into A.
  {
    const { cpu, bus } = makeCPU(asm((a) => { a.op('SLO', 'ZP0', 0x42); }));
    bus.memory[0x42] = 0x81;
    cpu.a = 0x10;
    cpu.step();
    assert.equal(bus.memory[0x42], 0x02);
    assert.equal(cpu.a, 0x12);
    assert.ok(cpu.p & FLAG_C);
  }
  // ISC increments then subtracts.
  {
    const { cpu, bus } = makeCPU(asm((a) => { a.op('ISC', 'ZP0', 0x43); }));
    bus.memory[0x43] = 0x0f;
    cpu.a = 0x30;
    cpu.p |= FLAG_C;
    cpu.step();
    assert.equal(bus.memory[0x43], 0x10);
    assert.equal(cpu.a, 0x20);
  }
  // DCP decrements then compares.
  {
    const { cpu, bus } = makeCPU(asm((a) => { a.op('DCP', 'ZP0', 0x44); }));
    bus.memory[0x44] = 0x21;
    cpu.a = 0x20;
    cpu.step();
    assert.equal(bus.memory[0x44], 0x20);
    assert.ok(cpu.p & FLAG_Z);
    assert.ok(cpu.p & FLAG_C);
  }
});

test('BRK pushes PC+2 with the B flag set and vectors through $FFFE', () => {
  const bus = new FlatBus();
  bus.load(0x0200, Uint8Array.from([0x00]));   // BRK
  bus.setResetVector(0x0200);
  bus.memory[0xfffe] = 0x00;
  bus.memory[0xffff] = 0x90;

  const cpu = new CPU(bus);
  cpu.reset();
  cpu.p &= ~FLAG_I;
  cpu.step();

  assert.equal(cpu.pc, 0x9000);
  assert.ok(cpu.p & FLAG_I);
  assert.equal(bus.memory[0x01fd], 0x02);
  assert.equal(bus.memory[0x01fc], 0x02);      // return address is BRK + 2
  assert.ok(bus.memory[0x01fb] & FLAG_B);
});

test('NMI is taken at the next instruction boundary regardless of the I flag', () => {
  const bus = new FlatBus();
  bus.load(0x0200, asm((a) => {
    a.op('LDA', 'IMM', 0x01);
    a.op('LDA', 'IMM', 0x02);
  }));
  bus.setResetVector(0x0200);
  bus.memory[0xfffa] = 0x00;
  bus.memory[0xfffb] = 0xa0;

  const cpu = new CPU(bus);
  cpu.reset();
  assert.ok(cpu.p & FLAG_I);       // set, and NMI must ignore it

  cpu.step();
  cpu.triggerNMI();
  const cycles = cpu.step();

  assert.equal(cycles, 7);
  assert.equal(cpu.pc, 0xa000);
  assert.equal(cpu.a, 0x01);       // the second LDA has not run yet
});

test('IRQ is blocked while the I flag is set', () => {
  const bus = new FlatBus();
  bus.load(0x0200, asm((a) => { a.op('NOP'); a.op('NOP'); }));
  bus.setResetVector(0x0200);
  bus.memory[0xfffe] = 0x00;
  bus.memory[0xffff] = 0xb0;

  const cpu = new CPU(bus);
  cpu.reset();
  cpu.setIRQ(0x01, true);

  cpu.step();
  assert.notEqual(cpu.pc, 0xb000);   // still masked

  cpu.p &= ~FLAG_I;
  cpu.step();
  assert.equal(cpu.pc, 0xb000);
});

test('RTI restores flags and the return address', () => {
  const { cpu, bus } = makeCPU(asm((a) => { a.op('RTI'); }));
  cpu.sp = 0xfa;
  bus.memory[0x01fb] = FLAG_C | FLAG_U;
  bus.memory[0x01fc] = 0x34;
  bus.memory[0x01fd] = 0x12;

  cpu.step();
  assert.equal(cpu.pc, 0x1234);
  assert.ok(cpu.p & FLAG_C);
  assert.equal(cpu.sp, 0xfd);
});

test('the stack pointer wraps around page one', () => {
  const { cpu, bus } = makeCPU(asm((a) => {
    a.op('PHA');
    a.op('PHA');
  }));
  cpu.sp = 0x00;
  cpu.a = 0xaa;

  cpu.step();
  assert.equal(bus.memory[0x0100], 0xaa);
  assert.equal(cpu.sp, 0xff);

  cpu.step();
  assert.equal(bus.memory[0x01ff], 0xaa);
  assert.equal(cpu.sp, 0xfe);
});

test('runs a multiply-by-repeated-addition program to completion', () => {
  // Compute 7 * 13 into $0010 with an add loop, then spin.
  const code = asm((a) => {
    a.op('LDA', 'IMM', 0x00);
    a.op('LDX', 'IMM', 13);
    a.label('loop');
    a.op('CLC');
    a.op('ADC', 'IMM', 7);
    a.op('DEX');
    a.op('BNE', 'REL', 'loop');
    a.op('STA', 'ZP0', 0x10);
    a.label('done');
    a.op('JMP', 'ABS', 'done');
  });

  const { cpu, bus } = makeCPU(code);
  for (let i = 0; i < 200; i++) cpu.step();

  assert.equal(bus.memory[0x10], 91);
});
