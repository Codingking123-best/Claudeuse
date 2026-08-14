import sys; sys.path.insert(0,'.')
import numpy as np
from lz2c import compress

def to555(c):
    r,g,b=[min(31,max(0,int(round(v/8)))) for v in c]
    return r|(g<<5)|(b<<10)

def build(out_path, force_luigi=False):
    rom=bytearray(open('../rom/Super Mario World (USA).sfc','rb').read())
    assert len(rom)==0x80000
    rom.extend(b'\xFF'*0x80000)                 # expand 512K -> 1MB

    GFX_PC, GFX_BANK, GFX_OFF = 0x88000, 0x11, 0x8000     # SNES $11:8000
    HOOK_PC, HOOK_SNES        = 0x80000, 0x108000         # SNES $10:8000

    comp=open('GFX32_new.lz2','rb').read()
    assert GFX_OFF+len(comp) <= 0x10000, "stream crosses bank"
    rom[GFX_PC:GFX_PC+len(comp)]=comp

    # ---- hook routine (bank $10) ----
    def blk(bank):
        return bytes([0xA9,bank,0x85,0x8C,          # LDA #bank : STA $8C
                      0xC2,0x20,                    # REP #$20
                      0xA9,GFX_OFF&0xFF,GFX_OFF>>8, # LDA #offset
                      0x85,0x8A,                    # STA $8A
                      0x28,0x6B])                   # PLP : RTL
    luigi=blk(GFX_BANK); mario=blk(0x08)
    if force_luigi: mario=luigi
    code=bytes([0x08,0xE2,0x20,0xAF,0xB3,0x0D,0x7E,0xF0,len(luigi)])+luigi+mario
    #            PHP  SEP #$20   LDA $7E0DB3        BEQ mario
    rom[HOOK_PC:HOOK_PC+len(code)]=code

    # ---- patch the GFX32 pointer site: A9 00 80 85 8A -> JSL hook : NOP ----
    site=0x38D7
    assert bytes(rom[site:site+5])==bytes([0xA9,0x00,0x80,0x85,0x8A]), rom[site:site+5].hex()
    rom[site:site+5]=bytes([0x22,HOOK_SNES&0xFF,(HOOK_SNES>>8)&0xFF,(HOOK_SNES>>16)&0xFF,0xEA])

    # ---- palettes: Luigi (0x32DC) and Fire Luigi (0x3304) ----
    PAL10=[tuple(int(v) for v in c) for c in np.load('char_pal.npy')]
    for base in (0x32DC, 0x3304):
        for i,c in enumerate(PAL10):
            w=to555(c); rom[base+i*2]=w&0xFF; rom[base+i*2+1]=w>>8
    if force_luigi:                      # also paint Mario's slot for the visual test
        for i,c in enumerate(PAL10):
            w=to555(c); rom[0x32C8+i*2]=w&0xFF; rom[0x32C8+i*2+1]=w>>8

    # ---- internal header: size + checksum ----
    rom[0x7FD7]=0x0A                                   # 1 MB
    rom[0x7FDC:0x7FDE]=b'\x00\x00'; rom[0x7FDE:0x7FE0]=b'\x00\x00'
    s=sum(rom)&0xFFFF
    rom[0x7FDE]=s&0xFF; rom[0x7FDF]=s>>8
    c=s^0xFFFF
    rom[0x7FDC]=c&0xFF; rom[0x7FDD]=c>>8
    open(out_path,'wb').write(bytes(rom))
    print(f"{out_path}: {len(rom)} bytes, gfx 0x{len(comp):X} @ PC 0x{GFX_PC:05X}, checksum {s:04X}")

build('smw_luigi_test.sfc', force_luigi=True)
build('smw_luigi.sfc',      force_luigi=False)
