# SNES emulator — work in progress

Target: a Super Nintendo emulator in a single offline HTML file, same shape as
the GBA one on `claude/gba-emulator-6xcrd5`.

**Status: CPU only. Nothing runs yet.**

## Done

| File | State |
| --- | --- |
| `src/cpu.js` | Complete 65816. All 256 opcodes, every addressing mode, 8/16-bit accumulator and index widths, emulation and native modes, decimal arithmetic, block moves, interrupts and vectors. |
| `tests/cpu.test.mjs` | 35 tests, all passing. |

Two bugs the tests caught: MVN and MVP had their index directions swapped, and
the emulation-mode stack wrap was checked against the wrong register.

## Remaining

Rough order, since each depends on the ones above it:

1. **Memory map** — LoROM / HiROM / ExHiROM, WRAM, SRAM, the $2100-$21FF and
   $4200-$43FF register windows, open bus.
2. **DMA and HDMA** — eight channels. HDMA is per-scanline and most games use
   it for gradients and window effects, so it is not optional.
3. **PPU** — the big one. Eight background modes including Mode 7, four layers,
   128 sprites, windows, colour math, mosaic, offset-per-tile, hi-res and
   interlace.
4. **APU** — SPC700 plus the DSP. Not optional in the way GBA audio was: games
   handshake with the sound chip during boot and hang if it does not answer.
   A "fake APU" that only answers the handshake gets most games booting without
   sound, and is the sensible first step.
5. **Front end** — the console-shell layout, adapted from the GBA build.

## Running the tests

```sh
npm test
```
