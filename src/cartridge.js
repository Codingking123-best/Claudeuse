// iNES / NES 2.0 ROM container.

import { createMapper, SUPPORTED_MAPPERS } from './mappers.js';
import { MIRROR_HORIZONTAL, MIRROR_VERTICAL, MIRROR_FOUR_SCREEN } from './ppu.js';

export class RomError extends Error {}

export class Cartridge {
  constructor(nes, rom) {
    this.nes = nes;

    const data = rom instanceof Uint8Array ? rom : new Uint8Array(rom);
    if (data.length < 16) throw new RomError('File is too small to be a ROM.');
    if (data[0] !== 0x4e || data[1] !== 0x45 || data[2] !== 0x53 || data[3] !== 0x1a) {
      throw new RomError('Not an iNES ROM (missing "NES\\x1A" header).');
    }

    const flags6 = data[6];
    const flags7 = data[7];
    const isNes2 = (flags7 & 0x0c) === 0x08;

    let mapperNumber = ((flags7 & 0xf0) | (flags6 >> 4)) & 0xff;
    let prgBanks = data[4];
    let chrBanks = data[5];

    if (isNes2) {
      mapperNumber |= (data[8] & 0x0f) << 8;
      this.submapper = (data[8] >> 4) & 0x0f;
      // Bits 8-11 of each size field live in byte 9. A high nibble of $F marks
      // the exponent-multiplier form instead of a plain bank count.
      const prgHigh = data[9] & 0x0f;
      const chrHigh = (data[9] >> 4) & 0x0f;
      prgBanks = prgHigh === 0x0f ? exponentSize(data[4]) / 0x4000 : ((prgHigh << 8) | prgBanks);
      chrBanks = chrHigh === 0x0f ? exponentSize(data[5]) / 0x2000 : ((chrHigh << 8) | chrBanks);
    } else {
      this.submapper = 0;
    }

    this.mapperNumber = mapperNumber;
    this.hasBattery = (flags6 & 0x02) !== 0;
    this.hasTrainer = (flags6 & 0x04) !== 0;

    if (flags6 & 0x08) {
      this.mirroring = MIRROR_FOUR_SCREEN;
    } else {
      this.mirroring = (flags6 & 0x01) ? MIRROR_VERTICAL : MIRROR_HORIZONTAL;
    }

    let offset = 16;
    if (this.hasTrainer) {
      this.trainer = data.slice(offset, offset + 512);
      offset += 512;
    }

    const prgSize = Math.max(0x4000, prgBanks * 0x4000);
    const chrSize = chrBanks * 0x2000;

    if (offset + prgSize > data.length) {
      throw new RomError('ROM is truncated: PRG data extends past end of file.');
    }

    this.prgRom = new Uint8Array(prgSize);
    this.prgRom.set(data.subarray(offset, Math.min(offset + prgSize, data.length)));
    offset += prgSize;

    this.usesChrRam = chrSize === 0;
    if (this.usesChrRam) {
      this.chr = new Uint8Array(0x2000);
    } else {
      this.chr = new Uint8Array(chrSize);
      this.chr.set(data.subarray(offset, Math.min(offset + chrSize, data.length)));
    }

    // Work/save RAM at $6000-$7FFF. NES 2.0 encodes the real size; 8KB covers
    // every mapper we support.
    this.prgRam = new Uint8Array(0x2000);
    this.prgRamEnabled = true;
    this.prgRamWritable = true;
    this.prgRamDirty = false;

    if (!SUPPORTED_MAPPERS.includes(mapperNumber)) {
      throw new RomError(
        `Mapper ${mapperNumber} is not supported yet. ` +
        `Supported: ${SUPPORTED_MAPPERS.join(', ')}.`
      );
    }

    this.mapper = createMapper(mapperNumber, this);
    this.mapper.reset();

    // A stable identity for save files, derived from the ROM contents.
    this.hash = hashBytes(data);
  }

  reset() {
    this.mapper.reset();
  }

  cpuRead(addr) { return this.mapper.cpuRead(addr); }

  cpuWrite(addr, value) {
    if (addr >= 0x6000 && addr < 0x8000 && !this.prgRamWritable) return;
    this.mapper.cpuWrite(addr, value);
  }

  ppuRead(addr) { return this.mapper.ppuRead(addr); }
  ppuWrite(addr, value) { this.mapper.ppuWrite(addr, value); }

  /** Battery-backed save RAM, or null if this cart has none. */
  getSaveRam() {
    return this.hasBattery ? this.prgRam.slice() : null;
  }

  setSaveRam(data) {
    if (!data) return;
    this.prgRam.set(data.subarray(0, Math.min(data.length, this.prgRam.length)));
  }

  saveState() {
    return {
      prgRam: this.prgRam.slice(),
      chr: this.usesChrRam ? this.chr.slice() : null,
      mirroring: this.mirroring,
      prgRamEnabled: this.prgRamEnabled,
      prgRamWritable: this.prgRamWritable,
      mapper: this.mapper.saveState(),
    };
  }

  loadState(s) {
    this.prgRam.set(s.prgRam);
    if (s.chr && this.usesChrRam) this.chr.set(s.chr);
    this.mirroring = s.mirroring;
    this.prgRamEnabled = s.prgRamEnabled;
    this.prgRamWritable = s.prgRamWritable;
    this.mapper.loadState(s.mapper);
  }
}

function exponentSize(byte) {
  const multiplier = (byte & 0x03) * 2 + 1;
  const exponent = byte >> 2;
  return multiplier * Math.pow(2, exponent);
}

/** FNV-1a over the ROM, used to key save RAM and save states. */
function hashBytes(data) {
  let h = 0x811c9dc5;
  for (let i = 0; i < data.length; i++) {
    h ^= data[i];
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, '0') + '-' + data.length.toString(16);
}
