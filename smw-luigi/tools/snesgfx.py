import numpy as np

def decode_4bpp(data, ntiles=None):
    """Decode SNES 4bpp planar tiles -> array (ntiles,8,8) of palette indices 0-15."""
    if ntiles is None:
        ntiles = len(data)//32
    out = np.zeros((ntiles,8,8), np.uint8)
    b = np.frombuffer(data[:ntiles*32], np.uint8).reshape(ntiles,32)
    for y in range(8):
        p0 = b[:, y*2]; p1 = b[:, y*2+1]
        p2 = b[:, 16+y*2]; p3 = b[:, 16+y*2+1]
        for x in range(8):
            sh = 7-x
            out[:,y,x] = (((p0>>sh)&1) | (((p1>>sh)&1)<<1)
                        | (((p2>>sh)&1)<<2) | (((p3>>sh)&1)<<3))
    return out

def encode_4bpp(tiles):
    """tiles (n,8,8) indices 0-15 -> bytes."""
    tiles = np.asarray(tiles, np.uint8)
    n = tiles.shape[0]
    b = np.zeros((n,32), np.uint8)
    for y in range(8):
        for x in range(8):
            sh = 7-x
            v = tiles[:,y,x]
            b[:, y*2]      |= ((v)&1)<<sh
            b[:, y*2+1]    |= ((v>>1)&1)<<sh
            b[:, 16+y*2]   |= ((v>>2)&1)<<sh
            b[:, 16+y*2+1] |= ((v>>3)&1)<<sh
    return b.tobytes()

def tiles_to_img(tiles, width_tiles=16, pal=None):
    from PIL import Image
    n = tiles.shape[0]
    rows = (n+width_tiles-1)//width_tiles
    canvas = np.zeros((rows*8, width_tiles*8), np.uint8)
    for i in range(n):
        r,c = divmod(i, width_tiles)
        canvas[r*8:r*8+8, c*8:c*8+8] = tiles[i]
    if pal is None:
        pal = [(i*17,i*17,i*17) for i in range(16)]
    img = Image.fromarray(canvas, 'P')
    flat = []
    for c in pal: flat += list(c)
    flat += [0]*(768-len(flat))
    img.putpalette(flat)
    return img.convert('RGB')

def snes_color(w):
    r = (w & 31); g = (w>>5)&31; b = (w>>10)&31
    return (r*255//31, g*255//31, b*255//31)

def decode_3bpp(data, ntiles=None):
    """SNES 3bpp: 16 bytes bp0/bp1 interleaved, then 8 bytes bp2."""
    if ntiles is None: ntiles = len(data)//24
    out = np.zeros((ntiles,8,8), np.uint8)
    b = np.frombuffer(data[:ntiles*24], np.uint8).reshape(ntiles,24)
    for y in range(8):
        p0=b[:,y*2]; p1=b[:,y*2+1]; p2=b[:,16+y]
        for x in range(8):
            sh=7-x
            out[:,y,x] = ((p0>>sh)&1) | (((p1>>sh)&1)<<1) | (((p2>>sh)&1)<<2)
    return out

def encode_3bpp(tiles):
    tiles=np.asarray(tiles,np.uint8); n=tiles.shape[0]
    b=np.zeros((n,24),np.uint8)
    for y in range(8):
        for x in range(8):
            sh=7-x; v=tiles[:,y,x]
            b[:,y*2]   |= (v&1)<<sh
            b[:,y*2+1] |= ((v>>1)&1)<<sh
            b[:,16+y]  |= ((v>>2)&1)<<sh
    return b.tobytes()
