import sys; sys.path.insert(0,'.')
import numpy as np, json, os
from PIL import Image
from sklearn.cluster import KMeans
from snesgfx import encode_4bpp, decode_4bpp

SRC='/root/.claude/uploads/00bdc7c7-9c25-594f-99b7-e509992bbd42/937bd856-liltspritesheet.png'
sheet=Image.open(SRC).convert('RGBA')
meta=json.load(open('poses/meta.json'))
poses=[Image.open(f'poses/p{m["i"]:02d}.png').convert('RGBA') for m in meta]

# ---------- 1. build 10-colour character palette (SNES BGR555 quantised) ----------
a=np.array(sheet); px=a[a[:,:,3]>200][:,:3].astype(float)
px=px[::7]
km=KMeans(n_clusters=8,n_init=6,random_state=0).fit(px)
cols=[tuple(int(v) for v in c) for c in km.cluster_centers_]
cols.sort(key=lambda c:sum(c))
# reserve 2 slots for eye white + pupil black
PAL10=[(20,10,4)]+cols[:8]+[(252,252,252)]   # idx6..15  (dark outline ... white)
PAL10=PAL10[:10]
def to555(c):
    r,g,b=[min(31,max(0,int(round(v/8)))) for v in c]
    return r|(g<<5)|(b<<10)
def from555(w): 
    return ((w&31)*255//31, ((w>>5)&31)*255//31, ((w>>10)&31)*255//31)
PAL10=[from555(to555(c)) for c in PAL10]
np.save('char_pal.npy', np.array(PAL10))
print("character palette (indices 6-15):", PAL10)

# ---------- 2. classify GFX32 blocks ----------
canvas=np.load('gfx32_canvas.npy'); H,W=canvas.shape
BR,BC=H//16, W//16
SKIN={6,14}; CAP={8,9,13}; OVER={10,11,12}
def classify(b):
    n=(b>0).sum()
    if n<20: return 'sparse'
    sk=np.isin(b,list(SKIN)).sum()/n; cp=np.isin(b,list(CAP)).sum()/n; ov=np.isin(b,list(OVER)).sum()/n
    if sk>=0.05 and ov>=0.08: return 'whole'      # complete small figure
    if sk>0.10 or (cp>0.10 and sk>0.04): return 'head'
    if ov>0.15: return 'body'
    return 'other'
cls=[[classify(canvas[r*16:(r+1)*16,c*16:(c+1)*16]) for c in range(BC)] for r in range(BR)]
import collections
print(collections.Counter(x for row in cls for x in row))
json.dump(cls,open('block_class.json','w'))
