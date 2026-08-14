# Separate Luigi Graphics for Super Mario World (SNES)

Replaces **Luigi only** in *Super Mario World (USA)* with a custom character,
leaving Mario completely untouched.

In vanilla SMW, Luigi has no graphics of his own — he is a pure palette swap of
Mario, and both share the single player tile set (`GFX32`). This patch adds a
genuinely separate tile set for Luigi plus a custom ASM hook that selects it at
level-load time.

The ROM itself is **not** included here. Apply `out/smw_luigi.ips` to a clean
`Super Mario World (USA)` dump.

Target ROM:

| | |
|---|---|
| CRC32 | `b19ed489` |
| MD5 | `cdd3c8c37322978ca8669b34bc89c804` |
| SHA-1 | `6b47bb75d16514b6a476aa0c73a683a2a4c18765` |
| Size | 524288 bytes, headerless (LoROM) |

## What the patch does

1. **Expands the ROM** from 512 KB to 1 MB (header size byte at `$00:FFD7` → `$0A`,
   checksum/complement at `$00:FFDE`/`$00:FFDC` recomputed).
2. **Inserts** the new player tile set, LC_LZ2-compressed, at `$11:8000` (PC `0x88000`).
3. **Installs a hook** at `$10:8000` (PC `0x80000`) that picks the graphics source
   based on the current character.
4. **Patches the GFX32 pointer site** at `$00:B8D7`, replacing
   `LDA #$8000 : STA $8A` (5 bytes) with `JSL $108000 : NOP`.
5. **Rewrites Luigi's palettes** at `0x32DC` (Luigi) and `0x3304` (Fire Luigi).

Mario's pointer (`$08:8000`), Mario's tiles, and Mario's palette are unchanged.

### The hook

```asm
                    ; entry with 16-bit A/X/Y
    PHP
    SEP #$20
    LDA $7E0DB3     ; character: 00 = Mario, 01 = Luigi
    BEQ .mario
    LDA #$11        ; Luigi: source bank $11
    STA $8C
    REP #$20
    LDA #$8000
    STA $8A
    PLP
    RTL
.mario:
    LDA #$08        ; Mario: vanilla source bank $08
    STA $8C
    REP #$20
    LDA #$8000
    STA $8A
    PLP
    RTL
```

Execution then falls through to the stock decompressor at `$00:B8DE`, which
unpacks the selected stream to `$7E:2000` — the buffer the player sprite is
DMA'd from each frame.

## ROM facts established while building this

These were derived from the ROM itself (see `tools/`), and are worth recording:

- The GFX pointer table is at `$00:B992` — three parallel tables of `$32` (50)
  entries: low bytes, high bytes, bank bytes. That covers `GFX00`–`GFX31` only.
- `GFX32` (the player) is **not** in that table. Its pointer is the immediate
  operand at `$00:B8D8`, with the bank byte at `$00:B890` — i.e. `$08:8000`.
- All GFX files are 3bpp **except** `GFX32`, which is 4bpp: `0x5D00` bytes = 744 tiles.
- Compression is LC_LZ2. The back-reference command (4) stores its address
  **big-endian** — the single most common thing to get wrong when writing a
  decoder for this format.
- Player palettes live at `$00:B2C8 + $14 * player`
  (Mario 0, Luigi 1, Fire Mario 2, Fire Luigi 3), 10 colours each.
  Those 10 colours populate palette **indices 6–15**; indices 1–5 are shared
  sprite colours common to both characters, so custom player art should use
  only index 0 (transparent) and 6–15 to avoid affecting Mario.
- The player sprite is a 16×32 allocation built from two 16×16 halves whose
  source tiles live in different regions of the sheet. Small player uses tiles
  `226,227,242,243`; big player's upper half is always `224,225,240,241` with
  the lower half varying per animation frame. See `out/framemap.json`.

## Tools

| File | Purpose |
|---|---|
| `snesgfx.py` | SNES 3bpp/4bpp tile encode/decode |
| `lz2.py` / `lz2c.py` | LC_LZ2 decompressor / compressor (roundtrip-verified against stock game data) |
| `seg.py` | Segments the source sprite sheet into individual poses |
| `build_gfx.py` | Builds the 10-colour palette and classifies GFX32 blocks |
| `gen.py` | Generates replacement tiles for every block |
| `override.py` | Writes hand-composed frames into the exact tiles the game uses |
| `build_rom.py` | Assembles the patched ROM |
| `ips.py` | Emits the IPS patch |
| `libretro.py` | Minimal ctypes libretro frontend (headless snes9x) |
| `tilemap3.py` | Extracts the real tile→frame map from the running game |
| `verify.py` | Boots the patched ROM and screenshots gameplay |

### How the frame map was extracted

Rather than guess the sheet layout, `tilemap3.py` sets the player palette to 10
distinct colours, then pokes the player's WRAM buffer so that tile *i* renders
as a solid colour encoding one base-10 digit of *i*. Three passes over the same
frame read back the full index. Player pixels are isolated by taking the pixels
that *change* between passes, which cleanly rejects the background. The result
is an exact map of which source tile is drawn at which position, per state.

## Verification

Verified with a headless snes9x libretro core driven from Python:

- Patched ROM boots and reaches gameplay.
- With `$0DB3 = 0`, `$7E:2000` contains the **stock** Mario tiles.
- With `$0DB3 = 1`, `$7E:2000` contains the **custom** tiles.
- The character renders correctly in-level (`out/ingame.png`).

## Known limitations

- Frames were authored precisely for the states the extractor could reach:
  small player, and big player idle/walk/turn. Cape, fire, swimming, climbing,
  Yoshi-riding and death frames are filled by the automatic per-block pass, so
  they are on-model in colour and broadly in shape but are not hand-tuned.
- The source art is a 3D-rendered character with proportions unlike Mario's;
  some frames are necessarily approximations.
