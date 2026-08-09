import test from 'node:test';
import assert from 'node:assert/strict';

import { NES } from '../src/nes.js';
import {
  MIRROR_HORIZONTAL, MIRROR_VERTICAL, MIRROR_SINGLE_LOW, MIRROR_SINGLE_HIGH,
} from '../src/ppu.js';
import { RomError } from '../src/cartridge.js';
import { Assembler, buildRom } from './helpers.mjs';

/** PRG image where the first byte of every 8KB bank is that bank's number. */
function makePrg(banks8) {
  const prg = new Uint8Array(banks8 * 0x2000);
  for (let bank = 0; bank < banks8; bank++) {
    prg[bank * 0x2000] = bank;
    prg[bank * 0x2000 + 1] = 0xa0 | bank;
  }
  // Spin forever wherever execution lands.
  return prg;
}

/** CHR image where the first byte of every 1KB bank is that bank's number. */
function makeChr(banks1) {
  const chr = new Uint8Array(banks1 * 0x400);
  for (let bank = 0; bank < banks1; bank++) chr[bank * 0x400] = bank;
  return chr;
}

function load(options) {
  const nes = new NES();
  nes.loadROM(buildRom(options));
  return nes;
}

/** Which 8KB PRG bank is currently visible in each CPU window? */
function prgBanks(nes) {
  return [0x8000, 0xa000, 0xc000, 0xe000].map((addr) => nes.cpuRead(addr));
}

/** Which 1KB CHR bank is currently visible in each PPU window? */
function chrBanks(nes) {
  return [0, 1, 2, 3, 4, 5, 6, 7].map((slot) => nes.cartridge.ppuRead(slot * 0x400));
}

// -------------------------------------------------------------------- NROM

test('NROM mirrors a 16KB PRG into both halves of the address space', () => {
  const nes = load({ mapper: 0, prgBanks: 1, prg: makePrg(2) });
  assert.deepEqual(prgBanks(nes), [0, 1, 0, 1]);
});

test('NROM maps a 32KB PRG linearly', () => {
  const nes = load({ mapper: 0, prgBanks: 2, prg: makePrg(4) });
  assert.deepEqual(prgBanks(nes), [0, 1, 2, 3]);
});

test('an unsupported mapper is reported rather than silently misbehaving', () => {
  assert.throws(
    () => load({ mapper: 5, prgBanks: 1 }),
    (error) => error instanceof RomError && /Mapper 5/.test(error.message)
  );
});

test('a truncated file is rejected', () => {
  const rom = buildRom({ mapper: 0, prgBanks: 2, prg: makePrg(4) });
  assert.throws(() => {
    const nes = new NES();
    nes.loadROM(rom.subarray(0, 1000));
  }, RomError);
});

// ------------------------------------------------------------------ UxROM

test('UxROM switches $8000 and keeps the last bank at $C000', () => {
  const nes = load({ mapper: 2, prgBanks: 8, prg: makePrg(16) });

  assert.deepEqual(prgBanks(nes), [0, 1, 14, 15]);

  nes.cpuWrite(0x8000, 3);
  assert.deepEqual(prgBanks(nes), [6, 7, 14, 15]);

  nes.cpuWrite(0xffff, 5);   // any address in $8000-$FFFF selects the bank
  assert.deepEqual(prgBanks(nes), [10, 11, 14, 15]);
});

// ------------------------------------------------------------------ CNROM

test('CNROM switches the whole 8KB CHR window', () => {
  const nes = load({ mapper: 3, prgBanks: 1, chrBanks: 4, chr: makeChr(32) });

  assert.deepEqual(chrBanks(nes), [0, 1, 2, 3, 4, 5, 6, 7]);

  nes.cpuWrite(0x8000, 2);
  assert.deepEqual(chrBanks(nes), [16, 17, 18, 19, 20, 21, 22, 23]);
});

// -------------------------------------------------------------------- MMC1

/** MMC1 registers are loaded one bit at a time over five writes. */
function mmc1Write(nes, addr, value) {
  for (let i = 0; i < 5; i++) {
    // The mapper ignores writes on consecutive CPU cycles, so space them out.
    nes.cpu.cycles += 10;
    nes.cpuWrite(addr, (value >> i) & 1);
  }
}

test('MMC1 loads registers serially and honours the reset bit', () => {
  const nes = load({ mapper: 1, prgBanks: 8, chrBanks: 4, prg: makePrg(16), chr: makeChr(32) });

  // Power-on state is PRG mode 3: switchable at $8000, last bank at $C000.
  assert.deepEqual(prgBanks(nes), [0, 1, 14, 15]);

  mmc1Write(nes, 0xe000, 3);           // PRG bank 3
  assert.deepEqual(prgBanks(nes), [6, 7, 14, 15]);

  // Control = %01110: CHR 4KB mode, PRG mode 3, horizontal mirroring.
  mmc1Write(nes, 0x8000, 0x1f);
  assert.equal(nes.cartridge.mirroring, MIRROR_HORIZONTAL);

  mmc1Write(nes, 0xa000, 2);           // CHR bank 0 = 4KB bank 2
  mmc1Write(nes, 0xc000, 5);           // CHR bank 1 = 4KB bank 5
  assert.deepEqual(chrBanks(nes), [8, 9, 10, 11, 20, 21, 22, 23]);

  // Writing with bit 7 set resets the shift register and forces PRG mode 3.
  nes.cpu.cycles += 10;
  nes.cpuWrite(0x8000, 0x80);
  assert.deepEqual(prgBanks(nes), [6, 7, 14, 15]);
});

test('MMC1 PRG mode 0 selects a 32KB bank', () => {
  const nes = load({ mapper: 1, prgBanks: 8, prg: makePrg(16) });

  mmc1Write(nes, 0x8000, 0x00);   // control: 32KB PRG, 8KB CHR, single-screen
  assert.equal(nes.cartridge.mirroring, MIRROR_SINGLE_LOW);

  mmc1Write(nes, 0xe000, 0x06);   // bank 6 -> 32KB bank 3
  assert.deepEqual(prgBanks(nes), [12, 13, 14, 15]);
});

test('MMC1 PRG mode 2 fixes the first bank at $8000', () => {
  const nes = load({ mapper: 1, prgBanks: 8, prg: makePrg(16) });

  mmc1Write(nes, 0x8000, 0x08);   // control: PRG mode 2
  mmc1Write(nes, 0xe000, 0x05);
  assert.deepEqual(prgBanks(nes), [0, 1, 10, 11]);
});

test('MMC1 mirroring control covers all four modes', () => {
  const nes = load({ mapper: 1, prgBanks: 2, prg: makePrg(4) });
  const expected = [MIRROR_SINGLE_LOW, MIRROR_SINGLE_HIGH, MIRROR_VERTICAL, MIRROR_HORIZONTAL];

  for (let mode = 0; mode < 4; mode++) {
    mmc1Write(nes, 0x8000, 0x0c | mode);
    assert.equal(nes.cartridge.mirroring, expected[mode], `mirroring mode ${mode}`);
  }
});

// -------------------------------------------------------------------- MMC3

test('MMC3 PRG modes swap the fixed and switchable windows', () => {
  const nes = load({ mapper: 4, prgBanks: 8, chrBanks: 4, prg: makePrg(16), chr: makeChr(32) });

  // Mode 0: R6 at $8000, R7 at $A000, second-to-last fixed at $C000.
  nes.cpuWrite(0x8000, 6); nes.cpuWrite(0x8001, 3);
  nes.cpuWrite(0x8000, 7); nes.cpuWrite(0x8001, 5);
  assert.deepEqual(prgBanks(nes), [3, 5, 14, 15]);

  // Mode 1: the fixed bank moves to $8000 and R6 to $C000.
  nes.cpuWrite(0x8000, 0x46);   // PRG mode 1, target R6
  nes.cpuWrite(0x8001, 3);
  assert.deepEqual(prgBanks(nes), [14, 5, 3, 15]);
});

test('MMC3 CHR modes swap the 2KB and 1KB halves', () => {
  const nes = load({ mapper: 4, prgBanks: 8, chrBanks: 8, prg: makePrg(16), chr: makeChr(64) });

  for (const [register, value] of [[0, 0], [1, 2], [2, 4], [3, 5], [4, 6], [5, 7]]) {
    nes.cpuWrite(0x8000, register);
    nes.cpuWrite(0x8001, value);
  }
  assert.deepEqual(chrBanks(nes), [0, 1, 2, 3, 4, 5, 6, 7]);

  nes.cpuWrite(0x8000, 0x80);   // CHR mode 1
  assert.deepEqual(chrBanks(nes), [4, 5, 6, 7, 0, 1, 2, 3]);
});

test('MMC3 mirroring register switches between horizontal and vertical', () => {
  const nes = load({ mapper: 4, prgBanks: 2, prg: makePrg(4) });

  nes.cpuWrite(0xa000, 0);
  assert.equal(nes.cartridge.mirroring, MIRROR_VERTICAL);
  nes.cpuWrite(0xa000, 1);
  assert.equal(nes.cartridge.mirroring, MIRROR_HORIZONTAL);
});

test('MMC3 counts scanlines and raises an IRQ when the counter reaches zero', () => {
  const nes = load({ mapper: 4, prgBanks: 2, prg: makePrg(4) });
  const mapper = nes.cartridge.mapper;

  nes.cpuWrite(0xc000, 4);      // latch
  nes.cpuWrite(0xc001, 0);      // request reload
  nes.cpuWrite(0xe001, 0);      // enable IRQs

  // First scanline reloads the counter to 4, then it counts 3, 2, 1, 0.
  for (let i = 0; i < 5; i++) {
    assert.equal(mapper.irqPending, false, `IRQ fired early at scanline ${i}`);
    mapper.onScanline();
  }
  assert.equal(mapper.irqPending, true);
  assert.notEqual(nes.cpu.irqLine, 0);

  // Writing $E000 acknowledges and disables.
  nes.cpuWrite(0xe000, 0);
  assert.equal(mapper.irqPending, false);
  assert.equal(nes.cpu.irqLine, 0);
});

// ------------------------------------------------------------------- AxROM

test('AxROM switches 32KB banks and single-screen mirroring', () => {
  const nes = load({ mapper: 7, prgBanks: 8, prg: makePrg(16) });

  assert.deepEqual(prgBanks(nes), [0, 1, 2, 3]);
  assert.equal(nes.cartridge.mirroring, MIRROR_SINGLE_LOW);

  nes.cpuWrite(0x8000, 0x02);
  assert.deepEqual(prgBanks(nes), [8, 9, 10, 11]);
  assert.equal(nes.cartridge.mirroring, MIRROR_SINGLE_LOW);

  nes.cpuWrite(0x8000, 0x12);
  assert.equal(nes.cartridge.mirroring, MIRROR_SINGLE_HIGH);
});

// ------------------------------------------------------------------- GxROM

test('GxROM splits one register between PRG and CHR', () => {
  const nes = load({ mapper: 66, prgBanks: 8, chrBanks: 4, prg: makePrg(16), chr: makeChr(32) });

  nes.cpuWrite(0x8000, 0x21);   // PRG bank 2, CHR bank 1
  assert.deepEqual(prgBanks(nes), [8, 9, 10, 11]);
  assert.deepEqual(chrBanks(nes), [8, 9, 10, 11, 12, 13, 14, 15]);
});

// ------------------------------------------------------------ MMC2 latches

test('MMC2 flips CHR banks when the PPU fetches tile $FD or $FE', () => {
  const nes = load({ mapper: 9, prgBanks: 4, chrBanks: 4, prg: makePrg(8), chr: makeChr(32) });
  const cart = nes.cartridge;

  // Latch 0 selects between the $B000 ($FD) and $C000 ($FE) registers.
  nes.cpuWrite(0xb000, 1);   // FD -> 4KB bank 1
  nes.cpuWrite(0xc000, 3);   // FE -> 4KB bank 3

  // The latch powers up in the FE state.
  assert.equal(cart.ppuRead(0x0000), 12);

  cart.ppuRead(0x0fd8);      // fetching tile $FD flips the latch
  assert.equal(cart.ppuRead(0x0000), 4);

  cart.ppuRead(0x0fe8);      // and $FE flips it back
  assert.equal(cart.ppuRead(0x0000), 12);
});

// --------------------------------------------------------------- PRG RAM

test('battery-backed save RAM survives a round trip', () => {
  const nes = load({ mapper: 1, prgBanks: 2, prg: makePrg(4), battery: true });
  assert.equal(nes.cartridge.hasBattery, true);

  nes.cpuWrite(0x6000, 0x5a);
  nes.cpuWrite(0x7fff, 0xa5);
  assert.equal(nes.cpuRead(0x6000), 0x5a);
  assert.equal(nes.cartridge.prgRamDirty, true);

  const saved = nes.cartridge.getSaveRam();
  assert.equal(saved.length, 0x2000);

  const other = load({ mapper: 1, prgBanks: 2, prg: makePrg(4), battery: true });
  other.cartridge.setSaveRam(saved);
  assert.equal(other.cpuRead(0x6000), 0x5a);
  assert.equal(other.cpuRead(0x7fff), 0xa5);
});

test('identical ROMs hash the same and different ROMs do not', () => {
  const a = load({ mapper: 0, prgBanks: 1, prg: makePrg(2) });
  const b = load({ mapper: 0, prgBanks: 1, prg: makePrg(2) });

  const differentCode = new Assembler(0xc000);
  differentCode.op('NOP');
  const c = load({ mapper: 0, prgBanks: 1, code: differentCode.assemble(), origin: 0xc000 });

  assert.equal(a.cartridge.hash, b.cartridge.hash);
  assert.notEqual(a.cartridge.hash, c.cartridge.hash);
});
