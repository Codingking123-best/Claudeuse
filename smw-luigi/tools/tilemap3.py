import sys; sys.path.insert(0,'.')
from libretro import Emu,B
import numpy as np, json, collections
exec(open('tilemap2.py').read().split("e=to_level()")[0].split("import sys")[1].replace("; sys.path.insert(0,'.')","",1)) if False else None
TEST=[0x001F,0x03E0,0x7C00,0x03FF,0x7C1F,0x7FE0,0x7FFF,0x2108,0x021F,0x4010]
def rgb(w): return (((w)&31)*255//31,((w>>5)&31)*255//31,((w>>10)&31)*255//31)
COLS=[rgb(w) for w in TEST]
def solid_buf(p):
    buf=bytearray()
    for i in range(744):
        c=6+((i//(10**p))%10); t=bytearray(32)
        for b in range(4):
            v=0xFF if (c>>b)&1 else 0x00; base=0 if b<2 else 16
            for y in range(8): t[base+y*2+(b&1)]=v
        buf+=t
    return bytes(buf)
BUFS=[solid_buf(p) for p in range(3)]
def idxmap(f):
    idx=np.full(f.shape[:2],-1)
    for ci,c in enumerate(COLS): idx[np.abs(f.astype(int)-np.array(c)).sum(2)<20]=ci
    return idx
def decode(e,hold=None,powerup=None,frames_settle=6):
    fr=[]
    for p in range(3):
        for _ in range(frames_settle):
            if powerup is not None: e.poke(0x0019,bytes([powerup]))
            e.poke(0x2000,BUFS[p]); e.run(1,hold)
        fr.append(e.frame.copy())
    I=[idxmap(f) for f in fr]
    valid=(I[0]>=0)&(I[1]>=0)&(I[2]>=0); changed=(I[0]!=I[1])|(I[1]!=I[2])
    m=valid&changed
    if m.sum()<16: return None
    ys,xs=np.nonzero(m); y0,y1,x0,x1=ys.min(),ys.max()+1,xs.min(),xs.max()+1
    gh,gw=(y1-y0+7)//8,(x1-x0+7)//8
    out=np.full((gh,gw),-1,int)
    for r in range(gh):
        for c in range(gw):
            sl=(slice(y0+r*8,y0+r*8+8),slice(x0+c*8,x0+c*8+8)); sub=m[sl]
            if sub.sum()<20: continue
            d=0
            for p in range(3):
                v=I[p][sl][sub]; vals,cnt=np.unique(v,return_counts=True); d+=int(vals[cnt.argmax()])*(10**p)
            out[r,c]=d
    return out
e=Emu('tm.sfc'); e.run(250); e.run(5,{B['START']:1}); e.run(90)
e.run(5,{B['START']:1}); e.run(90); e.run(5,{B['A']:1}); e.run(400)
for k in range(3):
    for _ in range(18): e.run(2,{B['RIGHT']:1}); e.run(2)
    e.run(8,{B['A']:1}); e.run(150)
e.run(60)
seen=collections.OrderedDict()
ACTS=[('idle',None,0),('walk1',{B['RIGHT']:1},6),('walk2',{B['RIGHT']:1},6),('walk3',{B['RIGHT']:1},6),
      ('run',{B['RIGHT']:1,B['Y']:1},18),('jump',{B['B']:1},5),('duck',{B['DOWN']:1},5),
      ('up',{B['UP']:1},5),('turn',{B['LEFT']:1},6)]
for pu,puname in ((0,'small'),(1,'big'),(2,'cape'),(3,'fire')):
    for name,hold,pre in ACTS:
        for _ in range(max(pre,1)):
            e.poke(0x0019,bytes([pu])); e.run(3,hold)
        g=decode(e,hold,pu)
        if g is None: continue
        key=f"{puname}/{name}"
        seen[key]=[[int(v) for v in row] for row in g]
        e.run(20)
json.dump(seen,open('framemap.json','w'),indent=1)
allt=sorted({v for g in seen.values() for row in g for v in row if v>=0})
print("distinct source tiles used:",len(allt))
print("as 16x16 blocks (blockrow,blockcol):",sorted({(t//16//2, (t%16)//2) for t in allt}))
for k,g in seen.items(): print(f"  {k:12s} {g}")
