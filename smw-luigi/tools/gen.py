import sys; sys.path.insert(0,'.')
import numpy as np, json
from PIL import Image
from snesgfx import encode_4bpp, snes_color

PAL10=[tuple(int(v) for v in c) for c in np.load('char_pal.npy')]   # -> indices 6..15
rom=open('../rom/Super Mario World (USA).sfc','rb').read()
old=[snes_color(rom[0x32C8+i*2]|(rom[0x32C8+i*2+1]<<8)) for i in range(10)]  # Mario idx6..15
lum=lambda c:0.299*c[0]+0.587*c[1]+0.114*c[2]
old_rank=sorted(range(10),key=lambda i:lum(old[i]))
new_rank=sorted(range(10),key=lambda i:lum(PAL10[i]))
remap={6+old_rank[k]:6+new_rank[min(9,k+3)] for k in range(10)}
for i in range(6): remap[i]=i          # keep transparent + shared colours
remap[7]=7

canvas=np.load('gfx32_canvas.npy'); H,W=canvas.shape
BR,BC=H//16,W//16
cls=json.load(open('block_class.json'))
meta=json.load(open('poses/meta.json'))
P=lambda i: Image.open(f'poses/p{i:02d}.png').convert('RGBA')

FACE=[56,57,58,60,64,66]          # cylinder + face, no limbs
STAND=38; WALK=[14,16,18,20]; RUN=[40,42]

pal_arr=np.array(PAL10,float)
def fit(img, box_w, box_h, mode):
    """Scale preserving aspect; 'h'=fit height, 'w'=fit width. Returns RGBA of box size."""
    w,h=img.size
    if mode=='h': nh=box_h; nw=max(1,int(round(w*box_h/h)))
    else:         nw=box_w; nh=max(1,int(round(h*box_w/w)))
    im=img.resize((nw,nh), Image.LANCZOS)
    out=Image.new('RGBA',(box_w,box_h),(0,0,0,0))
    ox=(box_w-nw)//2; oy=box_h-nh if mode=='h' else (box_h-nh)//2
    out.alpha_composite(im,(max(0,ox),max(0,oy)) if nw<=box_w and nh<=box_h else (0,0))
    if nw>box_w or nh>box_h:
        im=im.crop(((nw-box_w)//2 if nw>box_w else 0, (nh-box_h)//2 if nh>box_h else 0,
                    (nw-box_w)//2+box_w if nw>box_w else nw, (nh-box_h)//2+box_h if nh>box_h else nh))
        out=Image.new('RGBA',(box_w,box_h),(0,0,0,0)); out.alpha_composite(im,(0,0))
    return out

def quantize(img, box_w, box_h):
    """RGBA -> index array using only 0 (transparent) and 6..15."""
    im=img if img.size==(box_w,box_h) else img.resize((box_w,box_h), Image.LANCZOS)
    a=np.array(im); rgb=a[:,:,:3].astype(float); al=a[:,:,3]
    d=((rgb[:,:,None,:]-pal_arr[None,None,:,:])**2).sum(-1)
    idx=d.argmin(-1)+6
    out=np.where(al>110, idx, 0).astype(np.uint8)
    return out

def bbox(b):
    ys,xs=np.nonzero(b>0)
    if len(ys)==0: return None
    return xs.min(),ys.min(),xs.max()+1,ys.max()+1

def crop_alpha(im):
    a=np.array(im); ys,xs=np.nonzero(a[:,:,3]>40)
    return im.crop((xs.min(),ys.min(),xs.max()+1,ys.max()+1))

new=np.zeros_like(canvas)
stats={'head':0,'body':0,'recolor':0,'whole':0}
for r in range(BR):
    for c in range(BC):
        blk=canvas[r*16:(r+1)*16, c*16:(c+1)*16]
        kind=cls[r][c]
        bb=bbox(blk)
        if bb is None or kind in ('other','sparse'):
            new[r*16:(r+1)*16, c*16:(c+1)*16]=np.vectorize(lambda v:remap.get(int(v),int(v)))(blk) if bb else blk
            if bb: stats['recolor']+=1
            continue
        x0,y0,x1,y1=bb; bw,bh=x1-x0,y1-y0
        if kind=='whole':
            bot=blk[y0+bh//2:y1,:]>0
            spread=0
            if bot.any():
                xs=np.nonzero(bot)[1]; spread=xs.max()-xs.min()
            pose = STAND if spread<9 else WALK[(r+c)%len(WALK)]
            src=crop_alpha(P(pose))
            over=np.isin(blk,[10,11,12])
            skin=np.isin(blk,[6,14])
            if skin.any() and np.nonzero(skin)[1].mean()<7.5:
                src=src.transpose(Image.FLIP_LEFT_RIGHT)
            stats['whole']=stats.get('whole',0)+1
        elif kind=='head':
            skin=np.isin(blk,[6,14]); 
            cx=np.nonzero(skin)[1].mean() if skin.any() else 8
            src=crop_alpha(P(FACE[(r+c)%len(FACE)]))
            if cx<7.5: src=src.transpose(Image.FLIP_LEFT_RIGHT)
            stats['head']+=1
        else:
            bot=blk[max(0,bh//2+y0):y1, :]>0
            spread=0
            if bot.any():
                xs=np.nonzero(bot)[1]; spread=xs.max()-xs.min()
            pose = STAND if spread<9 else WALK[(r+c)%len(WALK)]
            full=crop_alpha(P(pose)); wfull,hfull=full.size
            src=full.crop((0,int(hfull*0.62),wfull,hfull))   # lower body / legs
            stats['body']+=1
        mode='h' if kind in ('whole','body') else 'w'
        src=fit(src,bw,bh,mode)
        q=quantize(src,bw,bh)
        tgt=np.zeros((16,16),np.uint8); tgt[y0:y1,x0:x1]=q
        new[r*16:(r+1)*16, c*16:(c+1)*16]=tgt
print(stats)
np.save('new_canvas.npy',new)
# back to tiles
tiles=np.zeros((744,8,8),np.uint8)
for i in range(744):
    tr,tc=divmod(i,16)
    tiles[i]=new[tr*8:tr*8+8, tc*8:tc*8+8]
open('GFX32_new.bin','wb').write(encode_4bpp(tiles))
print("new GFX32 bytes:",744*32)
# preview with the new palette
pal=[(255,0,255),(0,0,0),(255,255,255),(140,90,40),(90,90,90),(200,200,200)]+PAL10
img=Image.fromarray(new,'P'); flat=[]
for cc in pal: flat+=list(cc)
img.putpalette(flat+[0]*(768-len(flat)))
img.convert('RGB').resize((W*5,H*5),Image.NEAREST).save('new_sheet.png')
