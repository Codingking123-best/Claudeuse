import sys; sys.path.insert(0,'.')
import numpy as np, json
from PIL import Image
from snesgfx import encode_4bpp

PAL10=[tuple(int(v) for v in c) for c in np.load('char_pal.npy')]
pal_arr=np.array(PAL10,float)
P=lambda i: Image.open(f'poses/p{i:02d}.png').convert('RGBA')
def crop_alpha(im):
    a=np.array(im); ys,xs=np.nonzero(a[:,:,3]>40)
    return im.crop((xs.min(),ys.min(),xs.max()+1,ys.max()+1))
def paste_fit(dst,img,x,y,w,h):
    im=crop_alpha(img).resize((w,h),Image.LANCZOS)
    dst.alpha_composite(im,(x,y))

FACE=[56,58,60,64]; LEGS_POSE=[38,14,16,18,20,40]

def make_char(w,h,face=0,legs=0,leg_frac=0.30):
    """Compose a character: cylinder+face on top, legs beneath."""
    c=Image.new('RGBA',(w,h),(0,0,0,0))
    lh=max(3,int(h*leg_frac)); hh=h-lh+1
    paste_fit(c,P(FACE[face%len(FACE)]), max(0,(w-int(w*0.92))//2), 0, int(w*0.92), hh)
    full=crop_alpha(P(LEGS_POSE[legs%len(LEGS_POSE)])); fw,fh=full.size
    legimg=full.crop((0,int(fh*0.70),fw,fh))
    paste_fit(c,legimg, max(0,(w-int(w*0.80))//2), h-lh, int(w*0.80), lh)
    return c

def quant(img):
    a=np.array(img); rgb=a[:,:,:3].astype(float); al=a[:,:,3]
    d=((rgb[:,:,None,:]-pal_arr[None,None,:,:])**2).sum(-1)
    return np.where(al>110, d.argmin(-1)+6, 0).astype(np.uint8)

canvas=np.load('new_canvas.npy').copy()          # 376x128 index array, 16 tiles wide
def put_tile(idx, tile8):
    r,c=divmod(idx,16)
    canvas[r*8:r*8+8, c*8:c*8+8]=tile8

def write_frame(grid, img):
    """grid: list of rows of source tile indices (ascending = left..right)."""
    q=quant(img)
    for ry,row in enumerate(grid):
        ids=sorted([v for v in row if v>=0])
        if not ids: continue
        for cx,tid in enumerate(ids[:2]):
            sub=q[ry*8:ry*8+8, cx*8:cx*8+8]
            if sub.shape==(8,8): put_tile(tid, sub)

fm=json.load(open('framemap.json'))
# ---- small player: 16x16 occupying the lower half of the 16x32 allocation ----
small_grid=[[227,226],[243,242]]
write_frame(small_grid, make_char(16,16,face=0,legs=0,leg_frac=0.28))
# blank the unused upper half so nothing bleeds in
for t in (160,161,176,177): put_tile(t, np.zeros((8,8),np.uint8))

# ---- big player: upper half fixed, lower half varies per animation frame ----
BIG_UP=[[224,225],[240,241]]
BIG_LOW=[[[4,5],[10,11]], [[2,3],[28,29]], [[1],[16,17]], [[4,5],[20,21]]]
for i,low in enumerate(BIG_LOW):
    img=make_char(16,32,face=0,legs=i,leg_frac=0.34)
    write_frame(BIG_UP+low, img)

np.save('new_canvas.npy',canvas)
tiles=np.zeros((744,8,8),np.uint8)
for i in range(744):
    tr,tc=divmod(i,16); tiles[i]=canvas[tr*8:tr*8+8, tc*8:tc*8+8]
open('GFX32_new.bin','wb').write(encode_4bpp(tiles))
print("overrode small + 4 big frames")
