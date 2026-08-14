import sys; sys.path.insert(0,'.')
from libretro import Emu,B
from PIL import Image
import numpy as np
rom=sys.argv[1]; tag=sys.argv[2]
e=Emu(rom)
e.run(250); e.run(5,{B['START']:1}); e.run(90)
e.run(5,{B['START']:1}); e.run(90); e.run(5,{B['A']:1}); e.run(400)
for k in range(3):
    for _ in range(18): e.run(2,{B['RIGHT']:1}); e.run(2)
    e.run(8,{B['A']:1}); e.run(150)
e.run(60)
e.png(f'{tag}_level.png')
# walk right a bit and grab another
for _ in range(40): e.run(2,{B['RIGHT']:1}); e.run(1)
e.png(f'{tag}_walk.png')
f=e.frame
Image.fromarray(f[120:200, 90:190]).resize((100*7,80*7),Image.NEAREST).save(f'{tag}_zoom.png')
print('ok')
