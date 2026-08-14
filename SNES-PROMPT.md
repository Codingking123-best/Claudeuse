# Prompt: build a SNES emulator as a single offline HTML file

Build a Super Nintendo (SNES / Super Famicom) emulator in plain JavaScript. The
deliverable is **one self-contained `.html` file** that runs by double-clicking
it — no server, no install, no network, no dependencies. It must work on a
phone and on desktop.

## Hard constraints

A page opened from `file://` **cannot**:

- load ES modules (`<script type="module">` fails CORS)
- call `fetch()` or `XMLHttpRequest`
- register a service worker
- use IndexedDB (blocked in Chrome on `file://`)

So: write the source as ES modules for testability, then write a small build
script that flattens them into one classic `<script>`, inlines the CSS, and
base64-embeds any bundled ROM. Persist saves in `localStorage` and offer
`.srm` export/import via `Blob` + `<a download>` and `<input type=file>`.
`AudioWorklet` works if you load it from a `blob:` URL rather than a file path.

**Verify by actually opening the built file over `file://` in a headless
browser.** Do not test over `http://` and assume it transfers — the module and
storage restrictions differ, and that is exactly where it breaks.

Do not require a BIOS or any copyrighted file. No ROMs bundled unless you
author them yourself.

## Build order

Each step depends on the ones above it. Get each working before moving on.

**1. 65816 CPU.** All 256 opcodes. The hard part is that register widths are
runtime state — the `M` flag selects an 8- or 16-bit accumulator and `X` does
the same for the index registers, so most instructions have two behaviours.
Also: emulation vs native mode (`XCE`), the stack pinned to page one in
emulation mode, narrowing the index registers clears their high bytes, decimal
mode, `MVN`/`MVP` block moves (MVN increments, MVP decrements — easy to swap),
and separate interrupt vector tables for the two modes.

**2. Memory map and cartridge loading.**
- Strip the 512-byte copier header if `fileSize % 1024 === 512`.
- Detect LoROM vs HiROM by *scoring* both candidate header locations
  (`$7FC0` and `$FFC0`): check the checksum/complement pair, a plausible reset
  vector, and printable title characters. Do not trust the single "map mode"
  byte — plenty of dumps lie.
- LoROM: ROM at `$8000-$FFFF` of each bank. HiROM: ROM across the full bank in
  `$40-$7D` / `$C0-$FF`. Handle ExHiROM if convenient.
- 128KB WRAM at `$7E0000-$7FFFFF`, with its first 8KB mirrored into
  `$0000-$1FFF` of *every* bank. Games rely on this constantly.
- Register windows: `$2100-$213F` PPU, `$2140-$2143` APU ports,
  `$4200-$421F` CPU, `$4300-$437F` DMA.
- Implement open bus; some games read unmapped addresses deliberately.

**3. DMA and HDMA.** Eight channels. General DMA is straightforward. **HDMA is
not optional** — it runs per-scanline and games use it constantly for
gradients, window shapes and mid-frame register changes. Get the line-counter
semantics right (repeat flag in bit 7, `$00` terminates), and support both
direct and indirect modes.

**4. PPU.** The largest piece by far.
- VRAM is **word**-addressed: `$2116/$2117` set an address in 16-bit words,
  `$2118/$2119` write low/high. The increment-on-high-vs-low bit and the
  address-remap bits catch everyone.
- CGRAM: 256 colours of 15 bits, written a byte at a time through a latch.
- OAM: 512 bytes plus a 32-byte high table holding each sprite's ninth X bit
  and size bit. Sprite size is a pair selected globally, not per sprite.
- Background modes 0-7. Mode 1 (BG1/BG2 4bpp, BG3 2bpp) covers most games;
  do that first, then 0/2/3, then Mode 7 (affine) last.
- **Layer priority is where this gets subtly wrong.** Each background has two
  priority levels and sprites have four, and the interleaving order differs per
  mode. Build it from a per-mode priority table rather than ad-hoc comparisons.
  Mode 1 additionally has a bit that lifts BG3's high-priority tiles above
  everything.
- Windows: two window ranges, per-layer inversion, and the logic combinator
  (OR/AND/XOR/XNOR) — plus a separate colour window.
- Colour math (`$2130`/`$2131`): add or subtract the subscreen, optional halve,
  a fixed colour, per-layer enables, and clipping via the colour window.
- Mosaic, offset-per-tile (modes 2/4/6), hi-res (512-wide) and interlace.

**5. APU.** **This is not optional the way GBA audio was.** Games handshake
with the sound chip during boot and *hang forever* if it does not answer.

Sensible staging: first implement a "fake APU" that only speaks the IPL upload
protocol on `$2140-$2143` — reply `$AA`/`$BB` at reset, accept the address and
transfer handshake, discard the payload. Most games then boot silently. After
that, write the real SPC700 (256 opcodes, 8-bit, its own quirks) plus the DSP:
8 voices, BRR sample decoding, ADSR and gain envelopes, pitch modulation,
noise, and the echo buffer with its 8-tap FIR filter.

**6. Front end.** See the layout spec below.

## Timing

Master clock 21.477 MHz. The CPU runs at that ÷6 or ÷8 depending on the memory
region and the FastROM bit in `$420D`. NTSC is 262 scanlines of 341 dots, 224
or 239 visible. NMI fires at V-blank and is acknowledged by reading `$4210`;
IRQ comes from the H/V counters in `$4207-$420A`. Implement auto-joypad read
(`$4218-$421F`) as well as the manual `$4016/$4017` serial path — games use
both.

Instruction-level CPU timing with a cycle-driven PPU and per-scanline HDMA is
accurate enough for the vast majority of the library. Say so in the README
rather than implying cycle accuracy you do not have.

## Front-end layout

Mobile-first, styled like a handheld console shell in a light grey plastic
finish, screen on top and controls below:

- **Screen area**: black rounded bezel with generous corner radius, the picture
  centred inside with `image-rendering: pixelated` and aspect ratio preserved.
- **Utility row** inside the bezel under the picture: four flat monochrome
  icons — save state, load state, mute, fast-forward.
- **Controller body** below, filling the rest of the viewport:
  - `L` and `R` as wide rounded pills along the top edge, left and right.
  - A centred wordmark between them.
  - Dark grey **cross-shaped D-pad** on the left, in a subtle circular recess,
    with a small round hub in the middle.
  - **Diamond XYAB cluster** on the right in a circular recess, split by a
    diagonal band: `X` top, `Y` left, `A` right, `B` bottom, in two shades of
    purple (lighter for X/Y, darker for A/B).
  - `MENU` as a small round button bottom-left; `SELECT` and `START` as flat
    dark angled pills bottom-right.
- Respect `env(safe-area-inset-*)`. Support portrait and landscape. Hide the
  touch pad entirely under `@media (hover: hover) and (pointer: fine)` and use
  the keyboard there.

Touch handling that actually feels right: track pointers on the **container**
and hit-test against cached rectangles, rather than binding listeners to each
button. Per-element listeners fire `pointerleave` and drop the input when a
thumb slides from B to A. Give the D-pad eight 45° wedges plus a centre
deadzone so diagonals work. Filter out Left+Right and Up+Down before they reach
the emulated controller — real hardware cannot report them and some games
misbehave.

## Testing

This is what separates a working emulator from one that looks finished:

- Write a **small assembler in the test file** and build real 65816 programs at
  runtime, then assert on real execution and real rendered output. Do not
  assert against hand-written opcode bytes — a decoding bug and a matching
  typo in the test data cancel out.
- Keep the emulation core free of DOM references so the whole machine can be
  unit-tested under Node.
- Author your own small test ROM to exercise DMA, a background mode, sprites
  and the NMI path end to end, and render it headlessly to a PNG to eyeball it.
- Add a browser test that loads the **built file over `file://`**, boots the
  ROM, checks the canvas is not a flat fill, drives touch input including
  diagonals, and confirms the canvas fits its viewport in both orientations.
  A canvas sized with percentages inside a flow layout will feed its own
  backing store back into the layout and grow without bound — assert against
  it.

## Performance

Budget is ~3.58 MHz for the CPU plus a per-pixel PPU across 224 lines at 60 Hz.
Pure JS can do this, but the PPU compositor is the hot path, not the CPU.
Benchmark the whole system, not just the CPU, and report `ms/frame` and a
multiple of realtime. Aim for at least 3x realtime on desktop so mid-range
phones stay comfortable.

## Reporting

Say plainly what works and what does not. If a subsystem is stubbed, name it.
Do not describe the emulator as complete while games still hang, and do not
claim compatibility you have not observed — if you have only tested your own
test ROM, say exactly that.

## Starting point

A complete, tested 65816 core already exists and can be reused directly:

https://raw.githubusercontent.com/Codingking123-best/Claudeuse/claude/snes-emulator-6xcrd5/src/cpu.js

with its tests at `tests/cpu.test.mjs` in the same branch. A finished GBA
emulator built to exactly this shape — single offline HTML file, flattening
build script, `file://` browser test — is on branch
`claude/gba-emulator-6xcrd5` of the same repository and is worth reading for
the structure before starting.
