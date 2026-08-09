# DS emulator — work in progress

A Nintendo DS emulator in plain JavaScript, intended to run from a local
`.html` file with no server, no dependencies and no build step.

**Status: foundation only.** The ARM core is complete and tested. The memory
map, graphics, audio and front end are not written yet. Nothing boots.

## What exists

| File | State |
| --- | --- |
| `src/arm.js` | Complete ARM7TDMI (ARMv4T) and ARM946E-S (ARMv5TE) core: ARM and Thumb, all addressing modes, banked registers, exceptions, the v5 additions (BLX, CLZ, LDRD/STRD, saturating and packed-halfword multiplies) |
| `tests/arm.test.mjs` | 43 tests, all passing |
| `tests/helpers.mjs` | An ARM/Thumb assembler so tests build real programs rather than hard-coded opcode words |
| `scripts/bench-arm.mjs` | Throughput measurement |

Two real bugs were caught by the tests while writing this: the Thumb BL and
BLX suffixes were decoded the wrong way round, and the IRQ return address was
one instruction too high because `interrupt()` runs between instructions,
where the program counter has already advanced.

## The performance finding

This is the number that decides whether the project is worth finishing in pure
JavaScript, which is why it was measured before writing anything else.

```
ARM (ARMv5TE)        42.6 M inst/s
Thumb                66.7 M inst/s
blended estimate     57.1 M inst/s

full speed needs     60 M inst/s (both CPUs combined)
headroom             0.95x
```

The DS runs a 67 MHz ARM9 alongside a 33 MHz ARM7. At roughly one instruction
per one-and-a-half cycles that is about 60M instructions per second to hold
full speed — and the interpreter reaches 57M **with nothing else running**.

That figure is optimistic in three ways. It uses a flat array as memory, where
the real machine needs a region decode, VRAM bank indirection and I/O
dispatch on every access. It excludes the 2D engines, the 3D rasterizer, the
sound mixer, DMA and the timers, all of which draw on the same budget. And it
was taken on a desktop-class core; a phone is typically three to five times
slower.

So a plain interpreter will not run commercial DS games at full speed in a
browser. That is not a reason to stop, but it does change the plan.

## Where this goes next

1. **Memory map, DMA, timers, IPC, CP15** — and re-measure, because the real
   bus is where a large slice of the remaining headroom goes.
2. **A block recompiler.** Decode each basic block once, emit a JavaScript
   function with `new Function`, and cache it by address. This is the standard
   answer to interpreter overhead and typically buys 3–5x. It works from a
   local file, since a page with no CSP may generate code.
3. **2D engines** — both of them, with VRAM banking, then the dual-screen
   front end. This is the point where homebrew and simple 2D titles run.
4. **3D engine** — geometry pipeline and rasterizer. The largest single piece.
5. **Sound** — 16 channels, driven by the ARM7.

Expect 2D titles to be comfortable after step 2 and 3D to remain demanding.

## Running the tests

```sh
node --test ds/tests/*.test.mjs
node ds/scripts/bench-arm.mjs
```
