import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage
import json, os
SRC='/root/.claude/uploads/00bdc7c7-9c25-594f-99b7-e509992bbd42/937bd856-liltspritesheet.png'
im=Image.open(SRC).convert('RGBA'); a=np.array(im)
mask=a[:,:,3]>40
# close small gaps so a character isn't split into pieces
m=ndimage.binary_closing(mask, np.ones((5,5)))
lab,n=ndimage.label(m, structure=np.ones((3,3)))
print("raw components:",n)
objs=ndimage.find_objects(lab)
boxes=[]
for i,sl in enumerate(objs):
    ys,xs=sl; h=ys.stop-ys.start; w=xs.stop-xs.start
    area=(lab[sl]==i+1).sum()
    if w<12 or h<12 or area<200: continue
    boxes.append((xs.start,ys.start,xs.stop,ys.stop,area))
boxes.sort(key=lambda b:(b[1]//40, b[0]))
print("kept sprites:",len(boxes))
os.makedirs('poses',exist_ok=True)
prev=Image.new('RGB',(im.width*2,im.height*2),(30,30,40))
prev.paste(im.convert('RGB').resize((im.width*2,im.height*2),Image.NEAREST),(0,0))
d=ImageDraw.Draw(prev)
meta=[]
for i,(x0,y0,x1,y1,ar) in enumerate(boxes):
    sub=im.crop((x0,y0,x1,y1))
    sub.save(f'poses/p{i:02d}.png')
    meta.append(dict(i=i,x=x0,y=y0,w=x1-x0,h=y1-y0,area=int(ar)))
    d.rectangle([x0*2,y0*2,x1*2,y1*2],outline=(0,255,0),width=2)
    d.text((x0*2+2,y0*2+2),str(i),fill=(255,255,0))
prev.save('seg_preview.png')
json.dump(meta,open('poses/meta.json','w'),indent=1)
print("sizes: w",min(m['w'] for m in meta),"-",max(m['w'] for m in meta),
      " h",min(m['h'] for m in meta),"-",max(m['h'] for m in meta))
