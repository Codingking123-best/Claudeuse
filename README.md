# GBA

A Game Boy Advance emulator written from scratch in JavaScript, built to run
from a single local HTML file. No server, no install, no network, no
dependencies.

![Portrait](screenshots/portrait.png)

## Running it

Open **`gba.html`** in a browser. That is the whole thing — double-click the
file, or drag it into a tab. It works from `file://`, offline, on a phone or a
desktop.

Tap **☰ → Demo ROM** to see it working straight away; the demo is an original
homebrew test pattern built into the file. For your own games, tap **Open ROM**
or drop a `.gba` file on the page. Files are read locally and never uploaded.

No BIOS file is needed — the BIOS calls are implemented directly, and the
replacement boot code is original.

## What's emulated

| Part | Notes |
| --- | --- |
| CPU | Full ARM7TDMI: ARM and Thumb, every addressing mode, banked registers and mode switching, exceptions, the awkward shifter corners (`LSR #0` meaning 32, `RRX`, register shifts past 32) |
| Display | All six video modes — four scrolling and affine tile layers, and the three bitmap modes — plus 128 sprites (regular and affine, 4bpp and 8bpp, 1D and 2D mapping), two windows and the object window, mosaic, alpha blending and the brightness effects |
| Sound | Two square channels with sweep and envelope, wave table with its two banks, noise, and both Direct Sound FIFOs fed by DMA off the timers |
| System | Four DMA channels with all four trigger modes, four timers with prescalers and cascading, the full interrupt controller, and the keypad |
| BIOS | Division, square root, arctangent, `CpuSet`/`CpuFastSet`, the LZ77, Huffman, run-length and delta decompressors, `BitUnPack`, the affine helpers, `Halt` and the interrupt waits |
| Saves | SRAM, 64KB and 128KB flash (with the command sequences, device IDs and bank switching), and both EEPROM sizes over their bit-serial protocol — detected automatically from the ROM |

Plus save states, battery-save persistence and export, a touch pad, keyboard
and gamepad input.

## Why a single file

`file://` pages cannot load ES modules, call `fetch()`, register a service
worker, or use IndexedDB. So the build flattens the modules into one classic
script, inlines the stylesheet, and embeds the demo ROM as base64. Battery
saves go to `localStorage`, which is the one storage a local page can rely on,
and can also be exported to a `.sav` file.

The source stays as ES modules so the emulator can be unit-tested under Node,
which is what caught most of the bugs listed below.

## Layout

```
gba.html              the build output — this is the deliverable
web/                  page template and stylesheet
src/arm.js            ARM7TDMI core
src/memory.js         memory map, mirroring, and the replacement BIOS
src/io.js             I/O registers and the interrupt controller
src/ppu.js            display controller
src/apu.js            sound
src/dma.js            DMA channels
src/timers.js         timers
src/bios.js           BIOS calls
src/save.js           cartridge backup chips
src/gba.js            system, frame loop and save states
src/main.js           application shell
tests/                unit tests and a file:// browser test
scripts/              build, demo ROM, screenshot and benchmark tools
```

## Development

```sh
npm run build             # rebuild gba.html
npm test                  # 83 unit tests: ARM core, memory, PPU, DMA, saves, BIOS
node tests/browser.mjs    # drives the built file over file:// (needs Playwright)
npm run bench             # throughput

node scripts/make-demo-rom.mjs                                 # rebuild the demo ROM
node scripts/screenshot.mjs demo/test-pattern.gba out.png 60 2  # render headlessly
```

The tests assemble real ARM programs at runtime and check real execution and
real rendered output rather than mocking the hardware. Bugs that found their
way out that way: the Thumb `BL` and `BLX` suffixes were decoded the wrong way
round; the IRQ return address was one instruction too high, because interrupts
are taken between instructions where the program counter has already advanced;
an EEPROM request's trailing stop bit was being read as the first bit of the
next request; `CpuFastSet` computed its length with `&` binding looser than
`+`; and the wave channel indexed its two banks as though they were one.

## Performance

`npm run bench` runs the whole machine — CPU, display, sound, DMA and timers:

```
demo ROM                 2.26 ms/frame     442 fps   7.4x realtime
128 sprites              2.33 ms/frame     428 fps   7.2x realtime
sprites + blending       2.40 ms/frame     417 fps   7.0x realtime
```

Seven times the speed it needs, with every sprite slot in use and blending on.
A phone is typically three to five times slower than this machine, which still
leaves comfortable headroom. If a device ever cannot keep up, the frame loop
drops its backlog rather than spiralling.

## Accuracy notes

Where the implementation trades exactness for speed, it does so where nothing
observable depends on it:

- The CPU is instruction-accurate rather than sub-instruction accurate. Bus
  accesses inside an instruction are not spread across its cycles, and the
  cartridge waitstates in `WAITCNT` are stored but not charged.
- Sprite evaluation happens once per scanline rather than being spread across
  the line, which is equivalent unless a game rewrites OAM mid-scanline.
- `IntrWait` wakes on the specific interrupt it was asked for, but a game that
  changes `IE` while waiting could still be woken early.

## Licence and ROMs

The emulator, the replacement BIOS and the bundled demo ROM are original work.
No commercial ROMs are included, referenced or downloaded — supply your own.
