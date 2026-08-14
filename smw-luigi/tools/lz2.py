def decompress(data, pos, maxout=0x10000, be=True):
    out = bytearray(); n = len(data)
    while True:
        if pos >= n: return None
        b = data[pos]; pos += 1
        if b == 0xFF: return bytes(out)
        if (b & 0xE0) == 0xE0:
            if pos >= n: return None
            cmd = (b >> 2) & 7
            length = (((b & 3) << 8) | data[pos]) + 1; pos += 1
        else:
            cmd = (b >> 5) & 7
            length = (b & 0x1F) + 1
        if len(out) + length > maxout: return None
        if cmd == 0:
            if pos+length > n: return None
            out += data[pos:pos+length]; pos += length
        elif cmd == 1:
            if pos >= n: return None
            out += bytes([data[pos]])*length; pos += 1
        elif cmd == 2:
            if pos+2 > n: return None
            p = data[pos:pos+2]; pos += 2
            out += (p*((length+1)//2))[:length]
        elif cmd == 3:
            if pos >= n: return None
            v = data[pos]; pos += 1
            out += bytes([(v+i) & 0xFF for i in range(length)])
        elif cmd == 4:
            if pos+2 > n: return None
            src = (data[pos]<<8 | data[pos+1]) if be else (data[pos] | data[pos+1]<<8)
            pos += 2
            if src >= len(out): return None
            for i in range(length): out.append(out[src+i])
        else:
            return None
