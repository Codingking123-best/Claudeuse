// Cartridge backup memory.
//
// The GBA has no standard save chip. Carts shipped one of three families, and
// software talks to each differently:
//
//   SRAM    a plain 32KB byte-addressable RAM at $0E000000
//   Flash   64KB or 128KB behind a command sequence, with bank switching
//   EEPROM  512 bytes or 8KB, addressed bit-serially through DMA
//
// Which one a game uses is not recorded in the header, so it is detected from
// an ID string the SDK leaves in the ROM.

export const SAVE_NONE = 'none';
export const SAVE_SRAM = 'sram';
export const SAVE_FLASH64 = 'flash64';
export const SAVE_FLASH128 = 'flash128';
export const SAVE_EEPROM512 = 'eeprom512';
export const SAVE_EEPROM8K = 'eeprom8k';

const SAVE_SIZES = {
  [SAVE_NONE]: 0,
  [SAVE_SRAM]: 0x8000,
  [SAVE_FLASH64]: 0x10000,
  [SAVE_FLASH128]: 0x20000,
  [SAVE_EEPROM512]: 512,
  [SAVE_EEPROM8K]: 8192,
};

// Signatures the official SDK embeds, longest first so FLASH1M_ wins over
// FLASH_ and EEPROM_V is not mistaken for something else.
const SIGNATURES = [
  ['FLASH1M_V', SAVE_FLASH128],
  ['FLASH512_V', SAVE_FLASH64],
  ['FLASH_V', SAVE_FLASH64],
  ['EEPROM_V', SAVE_EEPROM512],
  ['SRAM_F_V', SAVE_SRAM],
  ['SRAM_V', SAVE_SRAM],
];

/** Find the backup type by scanning the ROM for the SDK's ID string. */
export function detectSaveType(rom) {
  const text = new TextDecoder('latin1').decode(rom);
  for (const [signature, type] of SIGNATURES) {
    if (text.includes(signature)) return type;
  }
  return SAVE_NONE;
}

// Manufacturer/device IDs. Games check these to decide which erase and write
// sequences to use, so the pair has to match the reported size.
const FLASH_IDS = {
  [SAVE_FLASH64]: [0x32, 0x1b],    // Panasonic 64KB
  [SAVE_FLASH128]: [0x62, 0x13],   // Sanyo 128KB
};

export class SaveMemory {
  constructor(type = SAVE_NONE) {
    this.setType(type);
  }

  setType(type) {
    this.type = type;
    this.size = SAVE_SIZES[type] || 0;
    // Erased flash reads as $FF, and games test for that.
    this.data = new Uint8Array(this.size).fill(0xff);
    this.dirty = false;
    this.reset();
  }

  reset() {
    // Flash command state
    this.flashState = 0;
    this.flashIdMode = false;
    this.flashEraseArmed = false;
    this.flashWritePending = false;
    this.flashBankPending = false;
    this.flashBank = 0;

    // EEPROM state
    this.eepromState = 'idle';
    this.eepromBuffer = [];
    this.eepromAddress = 0;
    this.eepromReadBits = [];
  }

  get isFlash() {
    return this.type === SAVE_FLASH64 || this.type === SAVE_FLASH128;
  }

  get isEeprom() {
    return this.type === SAVE_EEPROM512 || this.type === SAVE_EEPROM8K;
  }

  /** EEPROM address width in bits: 6 for the 512-byte part, 14 for 8KB. */
  get eepromAddressBits() {
    return this.type === SAVE_EEPROM8K ? 14 : 6;
  }

  load(bytes) {
    if (!bytes || this.size === 0) return;
    this.data.fill(0xff);
    this.data.set(bytes.subarray(0, Math.min(bytes.length, this.size)));
    this.dirty = false;
  }

  serialize() {
    return this.size === 0 ? null : this.data.slice();
  }

  // ---- SRAM and flash, mapped at $0E000000 ----

  read(address) {
    if (this.type === SAVE_SRAM) {
      return this.data[address & 0x7fff];
    }

    if (this.isFlash) {
      if (this.flashIdMode) {
        const ids = FLASH_IDS[this.type];
        if ((address & 0xffff) === 0) return ids[0];
        if ((address & 0xffff) === 1) return ids[1];
      }
      return this.data[(this.flashBank << 16) | (address & 0xffff)];
    }

    return 0xff;
  }

  write(address, value) {
    value &= 0xff;

    if (this.type === SAVE_SRAM) {
      this.data[address & 0x7fff] = value;
      this.dirty = true;
      return;
    }

    if (this.isFlash) this.writeFlash(address & 0xffff, value);
  }

  /**
   * Flash is driven by a five-step unlock sequence written to $5555/$2AAA.
   * The state machine below tracks how far through that sequence we are.
   */
  writeFlash(address, value) {
    // A pending single-byte write or bank select consumes the next write.
    if (this.flashWritePending) {
      this.data[(this.flashBank << 16) | address] = value;
      this.flashWritePending = false;
      this.dirty = true;
      return;
    }
    if (this.flashBankPending) {
      if (address === 0x0000 && this.type === SAVE_FLASH128) {
        this.flashBank = value & 1;
      }
      this.flashBankPending = false;
      return;
    }

    switch (this.flashState) {
      case 0:
        if (address === 0x5555 && value === 0xaa) this.flashState = 1;
        break;
      case 1:
        if (address === 0x2aaa && value === 0x55) this.flashState = 2;
        else this.flashState = 0;
        break;
      case 2:
        this.flashState = 0;
        if (address === 0x5555) {
          switch (value) {
            case 0x90: this.flashIdMode = true; break;     // enter ID mode
            case 0xf0: this.flashIdMode = false; break;    // leave ID mode
            case 0x80: this.flashEraseArmed = true; break; // erase prefix
            case 0xa0: this.flashWritePending = true; break;
            case 0xb0: this.flashBankPending = true; break;
            default: break;
          }
        } else if (this.flashEraseArmed && value === 0x30) {
          // Sector erase: 4KB at the written address.
          const start = (this.flashBank << 16) | (address & 0xf000);
          this.data.fill(0xff, start, start + 0x1000);
          this.flashEraseArmed = false;
          this.dirty = true;
        }
        break;
      default:
        this.flashState = 0;
        break;
    }

    // A full-chip erase is $80 followed by $10 at $5555.
    if (this.flashEraseArmed && address === 0x5555 && value === 0x10) {
      this.data.fill(0xff);
      this.flashEraseArmed = false;
      this.dirty = true;
    }
  }

  // ---- EEPROM, addressed one bit at a time through DMA ----

  /**
   * Reads return the queued bits: four dummy zeros, then 64 data bits, most
   * significant first.
   */
  readEeprom() {
    if (this.eepromState !== 'reading') return 1;
    const bit = this.eepromReadBits.shift();
    if (this.eepromReadBits.length === 0) this.eepromState = 'idle';
    return bit === undefined ? 1 : bit;
  }

  /** Each write contributes one bit (bit 0 of the halfword). */
  writeEeprom(value) {
    const bit = value & 1;

    // Requests are terminated by a zero bit. Both valid opcodes start with a
    // one, so a leading zero is that stray terminator and is discarded rather
    // than being taken as the first bit of the next request.
    if (this.eepromBuffer.length === 0 && bit === 0) return;

    this.eepromBuffer.push(bit);

    const addressBits = this.eepromAddressBits;

    // A request is two mode bits, then the address, then (for writes) 64 bits
    // of data, then a terminating zero.
    if (this.eepromBuffer.length === 2) {
      const mode = (this.eepromBuffer[0] << 1) | this.eepromBuffer[1];
      if (mode !== 0b11 && mode !== 0b10) {
        this.eepromBuffer = [];   // not a valid request; resynchronise
      }
      return;
    }

    if (this.eepromBuffer.length < 2 + addressBits) return;

    const mode = (this.eepromBuffer[0] << 1) | this.eepromBuffer[1];

    if (this.eepromBuffer.length === 2 + addressBits) {
      let address = 0;
      for (let i = 0; i < addressBits; i++) {
        address = (address << 1) | this.eepromBuffer[2 + i];
      }
      this.eepromAddress = (address * 8) % Math.max(1, this.size);

      if (mode === 0b11) {
        // Read: queue four dummy bits plus the 64 data bits.
        this.eepromReadBits = [0, 0, 0, 0];
        for (let byte = 0; byte < 8; byte++) {
          const value = this.data[this.eepromAddress + byte];
          for (let bitIndex = 7; bitIndex >= 0; bitIndex--) {
            this.eepromReadBits.push((value >> bitIndex) & 1);
          }
        }
        this.eepromState = 'reading';
        this.eepromBuffer = [];
      }
      return;
    }

    // Write: collect 64 data bits after the address.
    if (mode === 0b10 && this.eepromBuffer.length === 2 + addressBits + 64) {
      for (let byte = 0; byte < 8; byte++) {
        let value = 0;
        for (let bitIndex = 0; bitIndex < 8; bitIndex++) {
          value = (value << 1) | this.eepromBuffer[2 + addressBits + byte * 8 + bitIndex];
        }
        this.data[this.eepromAddress + byte] = value;
      }
      this.dirty = true;
      this.eepromBuffer = [];
      this.eepromState = 'idle';
    }

    // Guard against a desynchronised stream growing without bound.
    if (this.eepromBuffer.length > 2 + addressBits + 80) this.eepromBuffer = [];
  }

  /**
   * A game that uses EEPROM but was detected as the 512-byte part is upgraded
   * to 8KB the first time it issues a 14-bit address. The DMA transfer length
   * is the only reliable clue, so the memory bus reports it here.
   */
  noteEepromTransferLength(bits) {
    if (this.type !== SAVE_EEPROM512) return;
    // 6-bit reads are 9 bits long and writes 73; the 8KB part uses 17 and 81.
    if (bits === 17 || bits === 81) {
      const existing = this.data;
      this.setType(SAVE_EEPROM8K);
      this.data.set(existing.subarray(0, Math.min(existing.length, this.size)));
    }
  }

  saveState() {
    return {
      type: this.type,
      data: this.data.slice(),
      flashState: this.flashState,
      flashIdMode: this.flashIdMode,
      flashEraseArmed: this.flashEraseArmed,
      flashWritePending: this.flashWritePending,
      flashBankPending: this.flashBankPending,
      flashBank: this.flashBank,
      eepromState: this.eepromState,
      eepromBuffer: this.eepromBuffer.slice(),
      eepromAddress: this.eepromAddress,
      eepromReadBits: this.eepromReadBits.slice(),
    };
  }

  loadState(s) {
    if (s.type !== this.type) this.setType(s.type);
    this.data.set(s.data);
    this.flashState = s.flashState;
    this.flashIdMode = s.flashIdMode;
    this.flashEraseArmed = s.flashEraseArmed;
    this.flashWritePending = s.flashWritePending;
    this.flashBankPending = s.flashBankPending;
    this.flashBank = s.flashBank;
    this.eepromState = s.eepromState;
    this.eepromBuffer = s.eepromBuffer.slice();
    this.eepromAddress = s.eepromAddress;
    this.eepromReadBits = s.eepromReadBits.slice();
  }
}
