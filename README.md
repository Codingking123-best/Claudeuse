# NES Mobile

A Nintendo Entertainment System emulator written from scratch in JavaScript,
built for touchscreens. No dependencies, no build step, no server — open
`index.html` from any static host and it runs.

![Portrait](screenshots/portrait.png)

## Try it

```sh
npm run serve        # http://localhost:8080
```

Then tap **☰ → Demo ROM**. The demo is an original homebrew test pattern that
ships with the app, so you can check everything works without supplying a ROM
of your own. To play your own games, tap **Open ROM** or drop a `.nes` file
anywhere on the page — files are read locally and never uploaded.

ES modules need a real origin, so open it over `http://`, not `file://`.

## What's emulated

| Part | Notes |
| --- | --- |
| CPU | Full 6502 core: all 151 documented opcodes plus the undocumented ones games rely on, correct per-instruction cycle counts including page-crossing and branch penalties, the `JMP (addr)` page-boundary bug, NMI/IRQ/BRK |
| PPU | Dot-accurate scanline timing, the real background fetch pipeline and shift registers, loopy `v`/`t`/`x` scrolling, mid-frame scroll writes, 8x8 and 8x16 sprites, sprite-zero hit, sprite overflow, colour emphasis, greyscale, left-column masking, odd-frame dot skip |
| APU | Two pulse channels with sweep and envelope, triangle with linear counter, noise (both modes), DMC with sample fetch and IRQ, 4- and 5-step frame counters, the non-linear hardware mixer |
| Mappers | 0 NROM · 1 MMC1/SxROM · 2 UxROM · 3 CNROM · 4 MMC3 (with scanline IRQ) · 7 AxROM · 9/10 MMC2/MMC4 · 11 Colour Dreams · 66 GxROM · 71 Camerica · 87 · 184 |
| Formats | iNES and NES 2.0 headers, CHR RAM, four-screen VRAM, battery-backed save RAM |

## The mobile part

- **Touch pad** with an 8-way D-pad, diagonals, A/B, Select/Start and turbo
  buttons. Every pointer is tracked against the whole pad rather than against
  individual elements, so sliding a thumb from B onto A — or rolling around the
  D-pad — behaves the way a real controller does instead of dropping the input.
- **Impossible inputs are filtered.** Touch D-pads produce Left+Right and
  Up+Down constantly; real hardware cannot, and several games misbehave when
  they see it, so those pairs are dropped before they reach the shift register.
- **Portrait and landscape layouts.** Portrait stacks the screen over the pad;
  landscape floats the pad over a full-bleed picture. Controls are sized in
  viewport units so they fit a 320px phone and still look right on a tablet.
- **Adjustable** button size, opacity, D-pad deadzone, turbo rate and haptics.
- **Installable PWA** with offline support, safe-area insets for notched
  displays, a screen wake lock while playing, and `.nes` file-handler support
  so an installed app can open ROMs directly.
- **Save states** in four slots with thumbnails, plus automatic battery-RAM
  saving. Everything lives in IndexedDB on the device.
- **Keyboard and gamepad** work too: arrows/WASD, `X`/`K` for A, `Z`/`J` for B,
  Enter for Start, Shift for Select, Space to fast-forward, `Esc` for the menu,
  F5/F8 for save/load. Any standard gamepad maps automatically.

![Landscape](screenshots/landscape.png)

## Layout

```
index.html            markup and the menu
styles.css            layout, including the touch pad geometry
sw.js                 service worker (app shell caching)
manifest.webmanifest  PWA manifest

src/cpu.js            6502 core
src/ppu.js            2C02 picture unit
src/apu.js            2A03 sound unit
src/mappers.js        cartridge mappers
src/cartridge.js      iNES / NES 2.0 parsing
src/nes.js            system bus and the frame loop
src/controller.js     controller shift register
src/palette.js        NES palette and colour emphasis
src/display.js        canvas renderer and scaling
src/audio.js          AudioWorklet output
src/touch.js          on-screen pad
src/input.js          keyboard and gamepad
src/storage.js        IndexedDB and settings
src/main.js           application shell

tests/                unit tests and a browser smoke test
scripts/              dev server, demo ROM builder, icons, benchmark
```

## Development

```sh
npm test                    # 95 unit tests: CPU, PPU, APU, mappers, save states
node tests/browser.mjs      # drives the real page in Chromium (needs Playwright)
npm run bench               # emulation throughput
npm run serve               # static dev server

node scripts/make-demo-rom.mjs                        # rebuild demo/test-pattern.nes
node scripts/make-icons.mjs                           # rebuild the PWA icons
node scripts/screenshot.mjs demo/test-pattern.nes o.png 120 2   # render a ROM headlessly
```

The core (`cpu`, `ppu`, `apu`, `nes`, `cartridge`, `mappers`, `controller`,
`palette`) has no DOM dependencies, which is what lets the whole machine be
tested under Node. The tests assemble small 6502 programs at runtime and check
real rendered output rather than mocking the hardware — the sprite-Y off-by-one
and the DMC's bit counter were both caught that way.

### Accuracy notes

Where the implementation trades exactness for speed, it does so in places
nothing observable depends on:

- The CPU is instruction-accurate rather than sub-instruction accurate. Bus
  accesses within an instruction are not spread across its cycles; the PPU is
  advanced by the whole instruction's dots afterwards. Nothing in the supported
  mapper set can observe the difference.
- Sprite evaluation happens in one pass at dot 257 rather than being spread
  across dots 65–256. The visible result is identical unless a game corrupts
  OAM mid-scanline, which no commercial game does.
- MMC3's scanline counter is driven from a fixed dot rather than from PPU A12
  transitions. This is stable and matches what the games expect.
- The APU mixes at the APU clock (~894 kHz) and box-filters down to the output
  rate — around 20x oversampling for the audible band.

### Performance

`npm run bench` runs a deliberately hostile synthetic ROM: a full-screen
background, 64 sprites, all five APU channels and an OAM DMA every frame.

```
per frame     7.7 ms
throughput    131 fps
realtime      2.2x
```

Real games are lighter than that. If a device still cannot keep up, the frame
loop drops its backlog instead of spiralling, so playback slows rather than
stuttering unboundedly.

## Licence and ROMs

The emulator and the bundled demo ROM are original work. No commercial ROMs are
included, referenced or downloaded — supply your own.
